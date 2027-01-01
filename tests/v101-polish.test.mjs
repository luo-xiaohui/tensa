import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeStreamParser } from '../src/backends/claude/index.mjs';
import { WorktreeManager, removeWorktreeRefs } from '../src/core/worktree-manager.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { ModelWindowRegistry } from '../src/shared/context-window.mjs';
import { MODEL_CATALOG, effortLabel, effortOptionLabel } from '../src/shared/model-catalog.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';

const src = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');

test('new worktrees use the Tensa name, and legacy agysub branches and refs stay cleanable', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'v101p-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'); mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.com', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a.txt'), 'a\n'); git('add', '-A'); git('commit', '-qm', 'init');
  writeFileSync(join(repo, 'a.txt'), 'b\n');
  const manager = new WorktreeManager(getDataPaths(join(root, 'data')));
  const wt = await manager.createWorktree({ sessionId: 'claude_brand00001', backend: 'claude', sourceCwd: repo, worktreeBase: 'snapshot' });
  assert.match(wt.branchName, /^tensa\//);
  assert.match(git('for-each-ref', '--format=%(refname)'), /refs\/tensa-init\//);
  git('worktree', 'remove', '--force', wt.worktreePath);
  await removeWorktreeRefs(repo, wt.branchName, true);
  git('branch', 'agysub/legacy01');
  for (const kind of ['init', 'sealed']) git('update-ref', `refs/agysub-${kind}/legacy01`, 'HEAD');
  await removeWorktreeRefs(repo, 'agysub/legacy01', true);
  assert.equal(git('for-each-ref', '--format=%(refname)'), 'refs/heads/main');
});

test('old and new guardrail wording both count as denials', () => {
  for (const brand of ['Tensa', 'agy-subagents']) {
    const parser = createClaudeStreamParser();
    parser.processMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: `x is blocked by ${brand} guardrail.` }] } });
    assert.equal(parser.state.guardrailDeniedCalls, 1, brand);
  }
});

test('Haiku 5.5 is listed with its documented efforts and context window', () => {
  const haiku = MODEL_CATALOG.claude.find(m => m.id === 'claude-haiku-5-5');
  assert.deepEqual(haiku.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  const windows = new ModelWindowRegistry(join(tmpdir(), 'v101-no-such-dir', 'windows.json'));
  const size = model => windows.resolve('claude', model).contextWindow;
  assert.equal(size('claude-haiku-5-5'), 1_000_000);
  assert.equal(size('claude-haiku-4-5'), 200_000);
});

test('wording and effort labels are consistent', () => {
  assert.equal(effortLabel('xhigh'), '超高');
  assert.equal(effortLabel('ultra'), 'ultra');
  assert.equal(effortOptionLabel('high'), '高 (high)');
  for (const file of ['ui/native/components/workspace.mjs', 'ui/native/components/workspace-composer.mjs', 'ui/native/components/workspace-header.mjs',
    'ui/native/components/blocker-question-card.mjs', 'ui/native/components/overview-and-aux.mjs', 'core/host-native-transcript.mjs']) {
    assert.doesNotMatch(src(file), /子智能体|挡位|需要认证/, file);
  }
});

test('text is at least 11px and settings rows name their switch', () => {
  assert.doesNotMatch(NATIVE_STYLES, /font-size:(?:[0-9]|10)(?:\.\d+)?px/);
  assert.match(src('ui/native/components/settings-view.mjs'), /'aria-label': label/);
  assert.match(src('ui/web/styles.css'), /#app \.asub-alert \[role=alert\]\{color:inherit;padding:0\}/);
});

test('settings confirmations leave by themselves while warnings and errors stay', () => {
  const view = src('ui/native/components/settings-view.mjs');
  assert.match(view, /if \(feedback\?\.tone !== 'ok'\) return undefined;\s+const timer = setTimeout\(/);
  assert.match(view, /feedback && feedback\.tone !== 'ok' && h\('div', \{ className: 'asub-alert'/);
});

test('status cards take the colour of their backend under the pointer', () => {
  assert.match(src('ui/native/settings-styles.mjs'), /\.asub-health-card\[data-clickable=true\]:hover\{border-color:color-mix\(in srgb,var\(--asub-brand,[^}]+background:color-mix\(in srgb,var\(--asub-brand,/);
});

test('native scrollbars are never styled next to the ones Antigravity draws', () => {
  const css = ['ui/native/styles.mjs', 'ui/native/home-styles.mjs', 'ui/native/settings-styles.mjs', 'ui/shared/release-info.mjs'].map(src).join('\n');
  for (const line of css.split('\n').filter(l => /scrollbar-(width:thin|color)/.test(l))) assert.match(line, /^:root:not\(\.overlay-scrollbars\) /);
});

test('usage charts take their backend colors from the shared palette', () => {
  const css = src('ui/native/settings-styles.mjs');
  for (const [id, brand] of [['gemini-desktop', 'gemini'], ['codex', 'codex'], ['claude', 'claude'], ['agy', 'agy']]) {
    assert.ok(css.includes(`[data-series="${id}"]{--asub-brand:var(--asub-brand-${brand});background:var(--asub-brand)}`), id);
  }
});
