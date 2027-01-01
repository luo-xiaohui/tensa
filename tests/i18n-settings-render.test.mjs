import test from 'node:test';
import assert from 'node:assert/strict';
import React, { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setUiPreference } from '../src/i18n/ui.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createClaudeWake, createCodexReminder } from '../src/ui/native/components/claude-wake.mjs';
import { createFolderAuthorize, folderAuthorizationText } from '../src/ui/native/components/folder-authorize.mjs';
import { createGeminiSpace } from '../src/ui/native/components/gemini-space.mjs';
import { renderReleaseInfo } from '../src/ui/shared/release-info.mjs';
import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { createMiniReact, createStore } from './gemini-settings-harness.mjs';

const HAN = /\p{Script=Han}/u;

function visibleOf(tree, { skipReleaseBody = false } = {}) {
  const parts = [];
  const walk = (node) => {
    if (node == null || typeof node === 'boolean') return;
    if (typeof node === 'string' || typeof node === 'number') { parts.push(String(node)); return; }
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    const cls = String(node.props?.className || '');
    if (skipReleaseBody && (cls.includes('asub-release-entry-text') || cls.includes('asub-release-text'))) return;
    if (node.props) {
      for (const k of ['title', 'aria-label', 'placeholder']) {
        if (node.props[k]) parts.push(String(node.props[k]));
      }
      if (node.props.children !== undefined) walk(node.props.children);
    }
    if (node.children !== undefined) walk(node.children);
  };
  walk(tree);
  return parts.join(' ');
}

test('SettingsView renders health, global, backends, and advanced in English without Han characters', async (ctx) => {
  ctx.after(() => {
    settingsPage.open('health');
    setUiPreference('zh-CN');
  });

  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { store } = createStore({
    backendHealth: {
      codex: { ok: true, available: true, version: '0.1.0', quota: { windows: [{ label: '5h', usedPercent: 20, resetLabel: '明天 10:00' }] } },
      claude: { ok: true, available: true, version: '1.0.0' },
      agy: { ok: true, available: true, version: '2.0.0' },
      'gemini-desktop': {
        ok: true,
        available: true,
        version: '3.0.0',
        details: {
          connectorMode: 'builtin',
          connectorName: 'mac-agent-host',
          macAgentHost: {
            mode: 'builtin',
            name: 'mac-agent-host',
            armed: true,
            ready: true,
            port: 37777,
            bridgePath: '/opt/tensa/bridge.mjs'
          }
        }
      }
    },
    daemonStatus: {
      version: '1.4.0',
      buildId: 'abcdef1234',
      activeRuns: 1,
      maxConcurrent: 4,
      dbSizeBytes: 1024 * 1024,
      backupCount: 2,
      backupBytes: 512 * 1024,
      logPath: '/tmp/tensa.log'
    },
    settings: {
      version: 1,
      defaultBackend: 'codex',
      defaultPermission: 'workspace-exec',
      maxPermission: 'full-access',
      maxConcurrent: 4,
      allowModelOverride: true,
      showBuiltInSubagents: false,
      quotaDisplayMode: 'remaining',
      notifications: { enabled: true, mode: 'attention' },
      worktreeCopyPaths: '.env',
      platforms: {
        codex: { enabled: true, defaultModel: 'gpt-5', defaultEffort: 'high', defaultPermission: 'workspace-exec', maxPermission: 'full-access', quotaTier: 'high', historyMode: 'group', historyGroupName: 'Tensa' },
        claude: { enabled: true, defaultModel: 'claude-sonnet', defaultEffort: 'medium', defaultPermission: 'workspace-exec', maxPermission: 'full-access', quotaTier: 'medium', promptCacheTtl: '1h', autoCompactWindow: 200000, strictSandbox: true },
        agy: { enabled: true, defaultModel: 'agy-1', defaultEffort: 'low', defaultPermission: 'workspace-exec', maxPermission: 'full-access', maxConcurrent: 2 },
        'gemini-desktop': {
          enabled: true,
          defaultModel: 'gemini-2.5-pro',
          defaultPermission: 'workspace-exec',
          maxPermission: 'full-access',
          folderAccess: 'workspace',
          allowReadOnlyFolderAccess: false,
          autoLaunch: true,
          maxConcurrent: 2,
          parallelPreviewRotation: true,
          parallelPreviewIntervalSec: 30,
          autoImages: true,
          structuredDelivery: true,
          hostMode: 'auto',
          connectorName: '',
          visionFolders: ['/Users/alice/Images'],
          relayFolders: ['/Users/alice/Relay']
        }
      }
    }
  });
  store.refreshQuota = async () => ({ ok: true });
  store.supportsMethod = (m) => [
    'backend.refreshQuota',
    'claude.wake.status', 'claude.wake.set',
    'codex.remind.status', 'codex.remind.set',
    'gemini.space.status', 'gemini.space.isolate', 'gemini.space.recall',
    'gemini.authorizeFolder', 'gemini.folderAuthorization',
    'codex.history.inspect'
  ].includes(m);
  store.request = async (method) => {
    if (method === 'claude.wake.status' || method === 'codex.remind.status') return { ok: true, enabled: true };
    if (method === 'gemini.space.status') return { ok: true, state: 'shared-space', canIsolate: true, canRecall: false };
    if (method === 'gemini.folderAuthorization') return { ok: true, home: '/Users/alice', suggest: ['/Users/alice/project'], state: { phase: 'idle' } };
    if (method === 'codex.history.inspect') return { ok: true, count: 0 };
    return { ok: true };
  };

  setUiPreference('en');
  const { SettingsView } = createSettingsView({ UI, store });

  for (const page of ['health', 'global', 'backends', 'advanced']) {
    settingsPage.open(page);
    expand(R.createElement(SettingsView));
    flushEffects();
    await Promise.resolve();
    const after = expand(R.createElement(SettingsView));
    // Skip release notes body (src/shared/release.mjs is intentionally untranslated); release chrome is still checked.
    const text = visibleOf(after, { skipReleaseBody: true });
    // Exclude the intentionally exempted native language name "简体中文" in the language selector.
    if (page === 'health') assert.match(text, /Gemini comes forward for a moment/);
    const cleaned = text.replace(/简体中文/g, '');
    assert.doesNotMatch(cleaned, HAN, `Unexpected Han characters on settings page "${page}": ${cleaned.match(/\p{Script=Han}+/gu)}`);
  }

  // Verify user/custom Chinese values stay verbatim in English UI.
  store.state.modelCatalog = { codex: [{ id: 'custom-m', label: '取消' }] };
  store.state.settings = structuredClone(store.state.settings);
  store.state.settings.platforms.codex.historySectionName = '确认归档';
  store.state.settings.platforms.codex.serviceTier = '确认归档';
  settingsPage.open('backends');
  expand(R.createElement(SettingsView));
  flushEffects();
  const backendsTree = expand(R.createElement(SettingsView));
  const backendsText = visibleOf(backendsTree);
  assert.match(backendsText, /确认归档/);
  assert.match(backendsText, /取消/);
  assert.match(backendsText, /Backends/);

  settingsPage.open('advanced');
  const advTree = expand(R.createElement(SettingsView));
  const advText = visibleOf(advTree);
  assert.match(advText, /Claude prompt cache TTL/);
  assert.match(advText, /Codex service tier/);
});

test('ClaudeWake and CodexReminder render cleanly in English and Chinese', async (ctx) => {
  ctx.after(() => setUiPreference('zh-CN'));
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const Row = ({ label, description, rightElement }) => R.createElement('div', null, label, ' ', description, ' ', rightElement);
  const store = {
    supportsMethod: () => true,
    request: async () => ({ ok: false })
  };

  setUiPreference('en');
  const ClaudeWake = createClaudeWake({ UI, store, Row });
  const CodexReminder = createCodexReminder({ UI, store, Row });
  expand(R.createElement(ClaudeWake));
  expand(R.createElement(CodexReminder));
  flushEffects();
  await Promise.resolve();
  const enClaude = visibleOf(expand(R.createElement(ClaudeWake)));
  const enCodex = visibleOf(expand(R.createElement(CodexReminder)));
  assert.match(enClaude, /Auto-wake Claude on completion/);
  assert.match(enCodex, /Notify Codex during work/);
  assert.doesNotMatch(enClaude + enCodex, HAN);

  setUiPreference('zh-CN');
  assert.match(visibleOf(expand(R.createElement(ClaudeWake))), /做完后自动叫醒 Claude/);
  assert.match(visibleOf(expand(R.createElement(CodexReminder))), /工作中提醒 Codex/);
});

test('FolderAuthorize translates all phases in English and preserves Chinese folder names', async (ctx) => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');

  const states = [
    { phase: 'checking', path: '/Users/alice/project' },
    { phase: 'requesting', path: '/Users/alice/project' },
    { phase: 'waiting', path: '/Users/alice/project', shownAs: 'project' },
    { phase: 'waiting', path: '/Users/alice/project', shownAs: '' },
    { phase: 'waiting', path: '/Users/alice/project' },
    { phase: 'opening', path: '/Users/alice/project' },
    { phase: 'choosing', path: '/Users/alice/project', preselected: true },
    { phase: 'choosing', path: '/Users/alice', preselected: false },
    { phase: 'choosing', path: '/Users/alice/project', preselected: false },
    { phase: 'verifying', path: '/Users/alice/project' },
    { phase: 'done', path: '/Users/alice/project', result: 'authorized' },
    { phase: 'done', path: '/Users/alice/project', result: 'already-authorized' },
    { phase: 'done', path: '/Users/alice/project' }
  ];
  for (const state of states) {
    const line = folderAuthorizationText(state);
    assert.ok(line.length > 0);
    assert.doesNotMatch(line, HAN, `Han found in phase ${state.phase}: ${line}`);
  }

  // Chinese folder name must remain verbatim in English UI.
  const mixed = folderAuthorizationText({ phase: 'done', path: '/Users/alice/确认归档', result: 'authorized' });
  assert.match(mixed, /确认归档/);
  assert.match(mixed, /Granted access to/);

  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = {
    supportsMethod: () => true,
    request: async () => ({ ok: true, home: '/Users/alice', suggest: ['/Users/alice/project'], state: { phase: 'idle' } })
  };
  const FolderAuthorize = createFolderAuthorize({ UI, store, pickDirectory: async () => null });
  expand(R.createElement(FolderAuthorize, { suggest: true }));
  flushEffects();
  await Promise.resolve();
  const en = visibleOf(expand(R.createElement(FolderAuthorize, { suggest: true })));
  assert.match(en, /Choose another folder/);
  assert.doesNotMatch(en, HAN);
});

test('GeminiSpace renders all states in English without Han characters', async (ctx) => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');

  for (const stateName of [
    'shared-space', 'isolated-fullscreen', 'isolated-space',
    'minimized', 'not-running', 'needs-activation', 'ax-not-trusted',
    'transitioning', 'unknown'
  ]) {
    const { R, expand, flushEffects } = createMiniReact();
    const UI = createUiKit({ React: R });
    const store = {
      supportsMethod: () => true,
      request: async () => ({
        ok: true,
        state: stateName,
        canIsolate: stateName === 'shared-space',
        canRecall: stateName.startsWith('isolated'),
        busy: stateName === 'transitioning',
        autoSwoosh: false
      })
    };
    const GeminiSpace = createGeminiSpace({ UI, store });
    expand(R.createElement(GeminiSpace));
    flushEffects();
    await Promise.resolve();
    const en = visibleOf(expand(R.createElement(GeminiSpace)));
    assert.match(en, /Gemini Space/);
    assert.match(en, /Applies immediately/);
    assert.doesNotMatch(en, HAN, `Han found in GeminiSpace state ${stateName}: ${en}`);
  }
});

test('renderReleaseInfo translates UI chrome in English while keeping release notes body verbatim', (ctx) => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');

  const sampleReleases = [
    { version: '1.4.0', date: '2026-12-30', channel: 'stable', items: [{ type: 'feat', text: 'English release entry' }, { type: 'fix', text: 'Fixed timeout' }] },
    { version: '1.3.9-beta.1', date: '2026-12-20', channel: 'beta', items: [{ type: 'improve', text: 'Faster startup' }] }
  ];
  const html = renderToStaticMarkup(renderReleaseInfo(
    h,
    { version: '1.3.0', buildId: 'oldbuild', cliCommand: '~/.local/bin/tensa' },
    sampleReleases,
    {
      updateInfo: {
        hasUpdate: true,
        currentVersion: '1.4.0',
        latest: { version: '1.5.0' },
        activeRuns: 1
      },
      onCheckUpdate: () => {},
      onCopyUpgrade: () => {},
      onDismissUpdate: () => {}
    }
  ));
  assert.match(html, /Changelog/);
  assert.match(html, /Check for updates/);
  assert.match(html, /Copy upgrade command/);
  assert.match(html, /2 releases/);
  assert.doesNotMatch(html, HAN);

  // Release notes body with Chinese text stays verbatim (not translated).
  const mixedHtml = renderToStaticMarkup(renderReleaseInfo(
    h,
    { version: '1.4.0', buildId: 'abcdef12' },
    [{ version: '1.4.0', date: '2026-12-30', channel: 'stable', items: [{ type: 'feat', text: '确认归档' }] }]
  ));
  assert.match(mixedHtml, /确认归档/);
  assert.match(mixedHtml, /1 release/);
});

import { setHostLocale } from '../src/i18n/ui.mjs';
import { RELEASES } from '../src/shared/release.mjs';

test('regional English host locales use the same release notes as English', ctx => {
  ctx.after(() => { setHostLocale(null); setUiPreference('zh-CN'); });
  const render = () => renderToStaticMarkup(renderReleaseInfo(h, {}, RELEASES, {}));
  setUiPreference('en');
  const english = render();
  assert.ok(english.includes('agysub-release-archive-note'));
  setUiPreference('auto');
  for (const locale of ['en-US', 'en-GB']) {
    setHostLocale(locale);
    assert.equal(HAN.test(render()), false);
  }
});
