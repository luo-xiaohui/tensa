import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import React, { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setUiPreference, t } from '../src/i18n/ui.mjs';
import { cooldownLabel, storageSegments } from '../src/ui/shared/diagnostics-model.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';
import { createTurnViews, useTurnRefs, useTurnState } from '../src/ui/native/components/workspace-turn.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createMiniReact, textOf, findAll } from './gemini-settings-harness.mjs';

const EN_DIR = resolve(import.meta.dirname, '..', 'src', 'i18n', 'en');

// Third-party Gemini / macOS / external UI labels and placeholder tokens quoted in guidance strings
const EXTERNAL_QUOTED_LABELS = new Set([
  '…',
  'Allow full file access',
  'Next',
  'Connect',
  'Always allow',
  'Customize',
  'Connectors',
  '+ Custom',
  'Local',
  'Custom apps',
  '… → Delete',
  'Server ID',
  'Customize Sandbox',
  'Allow outbound network access',
  'Allow',
  'Tensa',
  'Tensa · Open Settings',
  '{0}',
  '{1}',
  '{2}',
  '{3}'
]);

function flattenStrings(val) {
  if (typeof val === 'string') return [val];
  if (val && typeof val === 'object') {
    return Object.values(val).flatMap(flattenStrings);
  }
  return [];
}

test('curved-quote UI button and setting names in English guidance match actual UI catalog translations', async () => {
  const files = readdirSync(EN_DIR)
    .filter(f => f.endsWith('.mjs') && f !== 'cli.mjs' && f !== 'release.mjs')
    .sort();

  const allValues = new Set();
  const valuePrefixes = new Set();
  const entries = [];

  for (const file of files) {
    const mod = await import(pathToFileURL(join(EN_DIR, file)).href);
    const collect = (obj, scope) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [key, raw] of Object.entries(obj)) {
        for (const text of flattenStrings(raw)) {
          allValues.add(text);
          // Also index label prefixes before ": " (e.g., "Wake main chat on completion: On")
          const colonIdx = text.indexOf(': ');
          if (colonIdx > 0) valuePrefixes.add(text.slice(0, colonIdx));
          entries.push({ file, scope, key, text });
        }
      }
    };
    collect(mod.messages, 'messages');
    if (mod.contexts) {
      for (const [ctx, map] of Object.entries(mod.contexts)) collect(map, `contexts.${ctx}`);
    }
  }

  const mismatched = [];
  for (const { file, key, text } of entries) {
    for (const match of text.matchAll(/“([^”]+)”/g)) {
      const quoted = match[1];
      if (EXTERNAL_QUOTED_LABELS.has(quoted)) continue;
      if (allValues.has(quoted) || valuePrefixes.has(quoted)) continue;
      mismatched.push(`${file} [${key}] -> “${quoted}”`);
    }
  }

  assert.deepEqual(mismatched, [], `Quoted UI labels not found in English UI catalog:\n${mismatched.join('\n')}`);
});

test('quote and apostrophe conventions: straight in cli.mjs, curly in all UI dictionaries', async () => {
  const files = readdirSync(EN_DIR).filter(f => f.endsWith('.mjs') && f !== 'release.mjs').sort();
  const violations = [];

  for (const file of files) {
    const mod = await import(pathToFileURL(join(EN_DIR, file)).href);
    const strings = [...flattenStrings(mod.messages), ...flattenStrings(mod.contexts)];
    for (const s of strings) {
      if (file === 'cli.mjs') {
        if (/[“”‘’]/.test(s)) violations.push(`${file}: curly punctuation in "${s}"`);
      } else {
        if (/["']/.test(s)) violations.push(`${file}: straight punctuation in "${s}"`);
      }
    }
  }

  assert.deepEqual(violations, [], `Punctuation convention violations:\n${violations.join('\n')}`);
});

test('cooldownLabel formats >= 60 min as hours and minutes without seconds in zh-CN and en', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const now = 1_700_000_000_000;
  const longHealth = { state: 'cooldown', resetLabel: '15:30', resetAtMs: now + (1 * 3600 + 56 * 60 + 42) * 1000 };
  const shortHealth = { state: 'cooldown', resetLabel: '15:30', resetAtMs: now + (5 * 60 + 30) * 1000 };

  setUiPreference('zh-CN');
  assert.match(cooldownLabel(longHealth, now), / · 剩余 1 小时 56 分$/);
  assert.match(cooldownLabel(shortHealth, now), / · 剩余 5 分 30 秒$/);

  setUiPreference('en');
  assert.match(cooldownLabel(longHealth, now), / · 1h 56m left$/);
  assert.match(cooldownLabel(shortHealth, now), / · 5m 30s left$/);
});

test('storage breakdown legend uses plural Worktrees in en and keeps 独立工作区 in zh-CN', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const totals = { dbBytes: 512, worktreesBytes: 1024 };

  setUiPreference('en');
  const enSegs = storageSegments(totals);
  assert.equal(enSegs[3][0], 'Worktrees');
  assert.equal(t('独立工作区'), 'Worktree');

  setUiPreference('zh-CN');
  const zhSegs = storageSegments(totals);
  assert.equal(zhSegs[3][0], '独立工作区');
});

test('usage chart heading uses sentence case in en and stays unchanged in zh-CN', async ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const { R, expand, flushEffects } = createMiniReact();
  const cells = [{
    day: '2027-01-01', backend: 'codex', model: 'Test', runs: 1, completed: 1,
    unfinished: 0, stopped: 0, durationMs: 60_000, totalTokens: 50,
    inputTokens: 10, cacheReadTokens: 10, cacheCreateTokens: 0, costUsd: 0.001
  }];
  const Panel = createUsageInsightsPanel({
    R, h: R.createElement, store: { request: async () => ({ cells, range: { untilDay: '2027-01-01' } }) }
  });
  const render = () => expand(R.createElement(Panel));

  setUiPreference('en');
  render();
  flushEffects();
  await Promise.resolve();
  const enTree = render();
  const enText = textOf(enTree);
  assert.match(enText, /Daily tokens/);
  assert.doesNotMatch(enText, /Daily Tokens/);

  setUiPreference('zh-CN');
  const zhText = textOf(render());
  assert.match(zhText, /每天的 Token/);
});

test('the copy button keeps its name when a narrow panel hides the label', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const UI = createUiKit({ React });
  const store = { state: { runEvents: new Map() }, getRunEventsGeneration: () => 1 };
  const Widgets = { NativeMarkdownView: ({ markdown }) => h('pre', null, markdown) };
  const { prepareTurns } = createTurnViews({ UI, Widgets, store });
  const runs = [{ runId: 'r1', turn: 1, backend: 'codex', status: 'completed', permission: 'read-only', finalText: 'Done' }];
  function Turns() {
    return prepareTurns({ view: { latestRun: runs[0] }, runs, latestEvents: [], state: useTurnState(React), refs: useTurnRefs(React) })();
  }

  setUiPreference('en');
  const html = renderToStaticMarkup(h(Turns));
  assert.match(html, /class="[^"]*\basub-turn-copy\b[^"]*"[^>]*aria-label="Copy reply"/);
  assert.match(html, /<span class="asub-turn-copy-label">Copy reply<\/span>/);
});

test('English plural forms resolve singular and plural cleanly', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');
  assert.equal(t`跳过 ${1} 项`, 'Skipped 1 item');
  assert.equal(t`跳过 ${3} 项`, 'Skipped 3 items');
  assert.equal(t`失败 ${1} 项`, '1 item failed');
  assert.equal(t`失败 ${2} 项`, '2 items failed');
  assert.equal(t`${1} 个文件改动`, '1 file changed');
  assert.equal(t`${4} 个文件改动`, '4 files changed');
  assert.equal(t`另有 ${1} 个 ${'Codex'} 会话也停着。`, '1 other Codex session is also paused.');
  assert.equal(t`另有 ${2} 个 ${'Codex'} 会话也停着。`, '2 other Codex sessions are also paused.');
  assert.equal(t`查看 ${1} 条新动态并回到底部`, 'View 1 new update and jump to bottom');
  assert.equal(t`查看 ${5} 条新动态并回到底部`, 'View 5 new updates and jump to bottom');
  assert.equal(t`已整理 ${1} 次`, 'Compacted 1 time');
  assert.equal(t`已整理 ${3} 次`, 'Compacted 3 times');
});
