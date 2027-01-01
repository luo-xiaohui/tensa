import test from 'node:test';
import assert from 'node:assert/strict';
import React, { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TemplateStore } from '../src/core/templates.mjs';
import { setUiPreference, t } from '../src/i18n/ui.mjs';
import { classifyCommandDisplay } from '../src/shared/command-classifier.mjs';
import { resolveStepDisplay } from '../src/ui/shared/status-meta.mjs';
import * as legacy from '../src/i18n/legacy.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createLiveIdleBadge } from '../src/ui/native/components/live-idle-badge.mjs';
import { createSurfaceErrorBoundary } from '../src/ui/native/index.mjs';
import { createQuotaReminder } from '../src/ui/native/components/quota-reminder.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets, buildRunSegments, PERMISSION_OPTIONS } from '../src/ui/native/shared.mjs';
import { geminiChecks, storageDetail, stateLabels } from '../src/ui/shared/diagnostics-model.mjs';

test('overview translates status, tooltips and controls without changing rows or titles', ctx => {
  const UI = createUiKit({ React: { ...React, useSyncExternalStore: (_, read) => read() } });
  const store = createRpcStore();
  ctx.after(() => store.dispose());
  const { OverviewSubagents, AuxSubagentTab } = createHostSurfaces({
    UI, store, Widgets: createSharedWidgets(UI), adapter: { currentConversationId: () => 'chat' }, actions: {}
  });
  const row = { sessionId: 's', conversationId: 'chat', title: 'Review', backend: 'codex',
    latestRunId: 'r', latestRunStatus: 'running', latestStatusLine: '正在运行命令: npm test', updatedAt: Date.now() };
  store.state.status = { supportedMethods: ['slots.releaseIsolated', 'attention.activateTarget'] };
  store.state.sessions = [row,
    { ...row, sessionId: 'stuck', latestRunId: 'stuck', latestRunStatus: 'cancel_unconfirmed', latestStatusLine: '' },
    { ...row, sessionId: 'b', conversationId: '', latestRunId: 'g',
      backend: 'gemini-desktop', latestStatusLine: '等待 Gemini Desktop 审批：Read', latestStatusPhase: 'waiting_approval' }];
  const render = () => renderToStaticMarkup(h(React.Fragment, null,
    h(OverviewSubagents), h(AuxSubagentTab, { sessionId: 'b' })));
  setUiPreference('zh-CN');
  const zh = render();
  assert.match(zh, /正在运行命令: npm test/);
  setUiPreference('en');
  const en = render();
  assert.doesNotMatch(en, /\p{Script=Han}/u);
  assert.match(en, /Running command: npm test/);
  assert.match(en, /Remove unresponsive task/);
  assert.match(en, /Open Gemini/);
  const structure = /(?:class|data-testid|style|aria-expanded)="[^"]*"/g;
  assert.deepEqual(en.match(structure), zh.match(structure));
  row.title = '确认归档';
  assert.match(render(), /确认归档/);
  assert.equal(row.latestStatusLine, '正在运行命令: npm test');
});

test('status, storage, permissions and reminders keep data intact', () => {
  setUiPreference('en');
  const Reminder = createQuotaReminder({ UI: { R: React, h }, store: { supportsMethod: () => true } });
  const reminder = renderToStaticMarkup(h(Reminder, { backend: 'codex',
    health: { state: 'cooldown', resetAtMs: Date.now() + 60000 } }));
  const details = storageDetail({ repoName: 'demo', dirtySummary: { modified: 1, unmergedCommits: 2 }, blockedReason: '卸载还原所需' });
  const checks = geminiChecks({ checks: { accessibility: { axTrusted: false } } });
  assert.doesNotMatch(JSON.stringify([reminder, details, checks, stateLabels, PERMISSION_OPTIONS]), /\p{Script=Han}/u);
  assert.match(storageDetail({ branch: '取消' }), /取消/);
  const events = [{ type: 'text_delta', itemId: 'answer', payload: { text: '取消' } }];
  assert.equal(buildRunSegments(events)[0].text, '取消');
});

test('RPC localizes service errors and preserves codes, replies and requests', async ctx => {
  setUiPreference('en');
  const reply = { code: 'archive-set-changed', error: '可归档会话已变化，请重新确认。' };
  const store = createRpcStore({ transport(line) {
    const { id, params } = JSON.parse(line);
    assert.deepEqual(params, { sessionId: '确认归档' });
    store.receive(id, reply);
  } });
  ctx.after(() => store.dispose());
  const send = () => store.request('sessions.archive', { sessionId: '确认归档' });
  await assert.rejects(send, e => e.code === reply.code && !/\p{Script=Han}/u.test(e.message));
  setUiPreference('zh-CN');
  await assert.rejects(send, { message: '可归档会话已变化，请重新确认。' });
  setUiPreference('en');
  reply.error = '5 分钟后重试';
  await assert.rejects(send, { message: reply.error });
});

test('display helpers preserve commands, paths, unknown text and template identity', ctx => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-i18n-template-'));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TemplateStore(dir);
  store.save({ name: '确认归档', permission: 'read-only', instructions: '取消' });
  const [tpl, custom] = store.list();
  const lines = [
    ['codex', '正在运行命令: echo $& {0} 取消', 'Running command: echo $& {0} 取消'],
    ['claude', '正在编辑 /tmp/确认归档', 'Editing /tmp/确认归档'],
    ['agy', '正在搜索 取消', 'Searching 取消'],
    ['gemini-desktop', 'Gemini 仍在运行 · 3 分钟前：取消', 'Gemini is still running · 3m ago: 取消'],
    ['gemini-desktop', '已附上 1 张图片，正在发送任务…', '1 image attached. Sending task…'],
    ['gemini-desktop', '已附上 2 张图片，正在发送任务…', '2 images attached. Sending task…'],
    ['codex', '正在整理上下文…', 'Compacting context…'],
    ['agy', '正在启动 agy…', 'Starting agy…'],
    ['gemini-desktop', '正在编辑 /tmp/确认归档', '正在编辑 /tmp/确认归档'],
    ['codex', '取消', '取消']
  ];
  setUiPreference('zh-CN');
  for (const [backend, text] of lines) assert.equal(legacy.displayStatusLine(text, t, backend), text);
  assert.deepEqual(legacy.displayTemplate(tpl, t), tpl);
  setUiPreference('en');
  for (const [backend, text, expected] of lines) assert.equal(legacy.displayStatusLine(text, t, backend), expected);
  assert.equal(legacy.displayTemplate(custom, t), custom);
  const shown = legacy.displayTemplate(tpl, t);
  assert.equal(shown.name, 'Cross-review');
  assert.doesNotMatch(shown.whenToUse, /\p{Script=Han}/u);
  assert.equal(shown.instructions, tpl.instructions);
  assert.deepEqual(store.list(), [tpl, custom]);
  assert.equal(tpl.name, '跨家审查');
  assert.equal(legacy.displayRpcError('每次请选择 1 至 12 项', t, 'E_CLEANUP_LIMIT'), 'Select 1 to 12 items at a time.');
  assert.equal(legacy.displayRpcError('确认归档', t), '确认归档');
});

test('cached Antigravity plan labels follow locale; model milestones stay verbatim', () => {
  const note = '计划进度 1/3 · 进行中：取消';
  const events = ['gdprog:1', 'plan:agy:2', 'note:agy:3'].map((itemId, i) => ({
    itemId, type: 'thinking_done', payload: { milestone: true, text: i === 1 ? '思考与规划（1.2k tok · 2s）' : note }
  }));
  setUiPreference('zh-CN');
  const [trace] = buildRunSegments(events, { backend: 'agy' });
  assert.equal(trace.latestNote, note);
  setUiPreference('en');
  assert.equal(trace.entries[0].text, note);
  assert.equal(trace.entries[1].text, 'Planning (1.2k tok · 2s)');
  assert.equal(trace.latestNote, 'Plan: 1/3 · In progress: 取消');
  assert.equal(trace.latestNote, trace.entries[2].text);
  setUiPreference('zh-CN');
  assert.equal(trace.latestNote, note);
});

test('service notices can be read again in the new locale without mutating snapshots', async ctx => {
  const reply = { quotaSwitches: { r: { state: 'failed', error: '请手动继续。' } } };
  const store = createRpcStore({ transport(line) {
    const { id, method } = JSON.parse(line);
    store.receive(id, method === 'status.get' ? reply : { ok: false, code: 'not-supported', message: '当前后台不支持授权文件夹。' });
  } });
  ctx.after(() => store.dispose());
  setUiPreference('zh-CN');
  await store.loadStatus();
  const result = await store.request('gemini.authorizeFolder');
  assert.equal(result.message, '当前后台不支持授权文件夹。');
  setUiPreference('en');
  assert.equal(store.state.status.quotaSwitches.r.error, 'Resume manually.');
  assert.doesNotMatch(result.message, /\p{Script=Han}/u);
  assert.equal(reply.quotaSwitches.r.error, '请手动继续。');
});

test('quota cooldown hints retain model IDs and reset time', () => {
  const source = 'codex 当前处于限额冷却中（预计 明天 08:30 恢复，估算）。请切换账号后点击「已切号 · 恢复并重试」，或改派其他后端。';
  const model = 'Gemini 桌面端的 Neon 额度用完了（预计 14:00 恢复）。可以换成 Helium（model: "helium"）继续，或切换账号。';
  const render = text => legacy.displayRpcError(text, t, 'backend-quota-cooldown');
  setUiPreference('zh-CN');
  assert.equal(render(source), source);
  assert.equal(render(model), model);
  setUiPreference('en');
  assert.match(render(source), /tomorrow 08:30/);
  assert.match(render(model), /Helium .*“helium”/);
  assert.doesNotMatch(render(source) + render(model), /\p{Script=Han}/u);
  assert.equal(legacy.displayRpcError(source, t, 'other'), source);
});

test('tool classification remains stable across locales, including neutral results', () => {
  const event = { type: 'tool_call_update', payload: { name: 'Bash', target: 'rg 取消', exitCode: 1,
    classification: classifyCommandDisplay({ command: 'rg 取消', exitCode: 1 }) } };
  setUiPreference('zh-CN');
  const raw = resolveStepDisplay(event);
  assert.equal(raw.badgeText, '无匹配 (exit 1)');
  setUiPreference('en');
  assert.deepEqual(resolveStepDisplay(event), raw);
  assert.equal(legacy.displayToolBadge(raw.badgeText, t), 'No matches (exit 1)');
  assert.equal(raw.target, 'rg 取消');
  const step = resolveStepDisplay({ type: 'thinking_done',
    payload: { source: 'gemini-desktop-ax', latestStep: '取消', stepCount: 2 } });
  assert.equal(step.summaryText, '取消 (2 steps)');
  setUiPreference('zh-CN');
  assert.equal(step.summaryText, '取消 (2 步)');
});

test('code copy, idle badge and retry localize independently of model and error text', () => {
  const UI = createUiKit({ React });
  const { NativeMarkdownView } = createSharedWidgets(UI);
  const Badge = createLiveIdleBadge({ UI, store: { liveIdleMs: () => 180_000 } });
  const Boundary = createSurfaceErrorBoundary(React);
  function render(text) {
    const fallback = new Boundary({ label: 'Tensa' });
    fallback.state.error = new Error(text);
    return renderToStaticMarkup(h(React.Fragment, null,
      h(NativeMarkdownView, { markdown: text + '\n\n```sh\necho ' + text + '\n```' }),
      h(Badge, { session: { latestRunId: 'r', backend: 'codex' } }),
      fallback.render()));
  }
  setUiPreference('zh-CN');
  const zh = render('Test');
  for (const label of ['重试', '静默 3m', '复制代码']) assert.ok(zh.includes(label), label);
  setUiPreference('en');
  const en = render('Test');
  assert.doesNotMatch(en, /\p{Script=Han}/u);
  for (const label of ['Retry', 'Idle 3m', 'Copy code']) assert.ok(en.includes(label), label);
  const mixed = render('取消');
  assert.match(mixed, />取消</);
  assert.match(mixed, /echo 取消/);
  assert.match(mixed, /Tensa: 取消/);
});
