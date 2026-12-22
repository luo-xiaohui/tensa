import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { ACTIVE_BACKENDS } from '../src/shared/constants.mjs';
import {
  BACKEND_DISPLAY_LABELS,
  FALLBACK_BACKEND_ORDER,
  backendFallbackNote,
  pickBackend
} from '../src/shared/backend-fallback.mjs';

test('FALLBACK_BACKEND_ORDER matches ACTIVE_BACKENDS and module stays browser-safe', () => {
  assert.deepEqual([...FALLBACK_BACKEND_ORDER], [...ACTIVE_BACKENDS]);
  const src = readFileSync(new URL('../src/shared/backend-fallback.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]node:/);
});

test('pickBackend preserves explicit requested backend and explicit model', () => {
  const probes = { codex: { available: false }, claude: { available: true } };
  assert.deepEqual(
    pickBackend({ requested: 'codex', saved: 'codex', probes }),
    { backend: 'codex', fallback: false, from: null, reason: null }
  );
  assert.deepEqual(
    pickBackend({ saved: 'codex', probes, hasExplicitModel: true }),
    { backend: 'codex', fallback: false, from: null, reason: null }
  );
});

test('pickBackend keeps saved backend when probe is null/unknown or ready', () => {
  const platforms = { claude: { enabled: true }, codex: { enabled: true } };
  assert.deepEqual(
    pickBackend({ saved: 'codex', platforms, probes: null }),
    { backend: 'codex', fallback: false, from: null, reason: null }
  );
  assert.deepEqual(
    pickBackend({ saved: 'codex', platforms, probes: { codex: { available: true }, claude: { available: true } } }),
    { backend: 'codex', fallback: false, from: null, reason: null }
  );
});

test('pickBackend falls back to first ready enabled non-cooldown backend in ACTIVE_BACKENDS order', () => {
  const platforms = {
    claude: { enabled: true },
    codex: { enabled: true },
    'gemini-desktop': { enabled: true },
    agy: { enabled: true }
  };
  const probes = {
    codex: { available: false },
    claude: { available: true },
    'gemini-desktop': { available: true },
    agy: { available: true }
  };
  assert.deepEqual(
    pickBackend({ saved: 'codex', platforms, probes }),
    { backend: 'claude', fallback: true, from: 'codex', reason: 'default-backend-unavailable' }
  );
  // Skip quota-limited candidate
  assert.deepEqual(
    pickBackend({
      saved: 'codex',
      platforms,
      probes,
      isQuotaLimited: b => b === 'claude'
    }),
    { backend: 'gemini-desktop', fallback: true, from: 'codex', reason: 'default-backend-unavailable' }
  );
});

test('pickBackend distinguishes UI fallbackToFirstEnabled from orchestrator strict error preservation', () => {
  const platforms = {
    claude: { enabled: false },
    codex: { enabled: false },
    'gemini-desktop': { enabled: true },
    agy: { enabled: false }
  };
  const probes = { codex: { available: false }, 'gemini-desktop': { available: false } };
  // UI mode falls back to first enabled when nothing is probed ready
  assert.equal(
    pickBackend({ saved: 'codex', platforms, probes, requireKnownEnabled: true, fallbackToFirstEnabled: true }).backend,
    'gemini-desktop'
  );
  // All disabled in UI mode -> ''
  assert.equal(
    pickBackend({
      saved: 'codex',
      platforms: { claude: { enabled: false }, codex: { enabled: false }, 'gemini-desktop': { enabled: false }, agy: { enabled: false } },
      probes,
      requireKnownEnabled: true,
      fallbackToFirstEnabled: true
    }).backend,
    ''
  );
  // Orchestrator mode keeps saved default so backend-disabled error still fires
  assert.deepEqual(
    pickBackend({ saved: 'codex', platforms, probes, fallbackToFirstEnabled: false }),
    { backend: 'codex', fallback: false, from: null, reason: null }
  );
});

test('backendFallbackNote formats friendly single-turn fallback message', () => {
  assert.equal(backendFallbackNote('codex', 'claude'), '已临时改用 Claude（Codex 未检测到）· 仅本次');
  assert.equal(backendFallbackNote('codex', 'codex'), '');
  assert.equal(backendFallbackNote('', 'claude'), '');
  assert.equal(BACKEND_DISPLAY_LABELS['gemini-desktop'], 'Gemini Desktop');
});
