import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { _armRunWake } from '../src/core/orchestrator-steer.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { UI_INHERIT_SOURCE } from '../src/core/request-identity.mjs';
import { externalRunParams } from '../src/core/host-scope.mjs';
import { resolveQuotaRetry } from '../src/core/quota-retry.mjs';
import { MEMORY_SOURCE } from '../src/shared/memory-isolation.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { buildFreshSessionParams } from '../src/ui/native/components/handoff-params.mjs';
import { canCleanRetry } from '../src/ui/native/components/workspace-quota.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { createSubmission } from '../src/ui/web/dispatch.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const session = {
  sessionId: 'original', hostKind: 'antigravity', conversationId: 'parent1234', backend: 'claude',
  cwd: '/repo', title: '任务', role: 'review', memoryIsolated: true, turnCount: 1,
  startFingerprint: { systemPrompt: 'rules', allowWebSearch: true, cacheTtl: '5m', mcpProfile: 'minimal' },
  latestRun: { runId: 'r', status: 'paused_quota' }
};
const input = { sourceIntent: 'inherit', retryOfSessionId: session.sessionId, notifyOnComplete: true };
function routerFor(source = session) {
  const db = { async call(method, p) {
    if (method === 'ownsTargets') return p.requireRunInSession !== true ||
      (p.sessionId === session.sessionId && p.runIds[0] === 'r');
    assert.equal(method, 'getSession');
    assert.equal(p.includeOwnerKey, true);
    return p.sessionId === session.sessionId ? source : null;
  } };
  const router = new UiRpcRouter({ orchestrator: { db, run: p => p } });
  const invoke = (params, hostKind = 'workbench', method = 'runs.start') => router.invoke({ method, params }, { hostKind });
  return { invoke, db };
}

test('普通继承保留归属和记忆来源，配额中断后仍不查回执或加锁', async () => {
  const { invoke, db } = routerFor();
  for (const notifyOnComplete of [true, false]) {
    const request = await invoke({ ...input, notifyOnComplete });
    assert.equal(request[UI_INHERIT_SOURCE], true);
    assert.equal(request.trustedUiWake === true, notifyOnComplete);
    assert.equal(request.noNativeWake, !notifyOnComplete);
    const retry = await resolveQuotaRetry({ db }, 'run', request);
    assert.equal(retry.quotaRetry, null);
    assert.equal(retry.isQuotaRetry, false);
    assert.equal(retry.params[MEMORY_SOURCE], session);
    assert.equal(retry.params.conversationId, session.conversationId);
    assert.equal(retry.params._inheritedOwner.sourceSessionId, session.sessionId);
  }
  for (const patch of [{ hostKind: 'codex' }, { conversationId: '' }]) {
    const request = await routerFor({ ...session, ...patch }).invoke(input);
    assert.equal(request.notifyOnComplete, false);
    assert.equal(request.noNativeWake, true);
  }
  assert.deepEqual(externalRunParams(input), { notifyOnComplete: true });
});

test('普通来源拒绝混用、跨宿主、伪造对话和错配的交接轮次', async () => {
  const { invoke } = routerFor();
  for (const key of ['sessionId', 'retryMode', 'retryOfRunId', 'quotaOriginRunId', 'bypassCooldown',
    'replayOriginalPrompt', 'worktreeFromSessionId']) {
    assert.equal((await invoke({ ...input, [key]: 'x' })).code, 'invalid-retry-source', key);
  }
  assert.equal((await invoke(input, 'workbench', 'runs.fork')).code, 'invalid-retry-source');
  assert.equal((await invoke(input, 'claude')).code, 'host-scope-denied');
  for (const patch of [{ hostKind: 'codex' }, { conversationId: 'other' }, { handoffSourceRunId: 'wrong' },
    { retryOfSessionId: 'missing' }]) {
    assert.equal((await invoke({ ...input, ...patch })).code, 'host-scope-denied');
  }
  assert.equal((await routerFor({ ...session, origin: 'host-native' }).invoke(input)).code, 'host-scope-denied');
});

test('干净重试只接受首轮发送前失败且文本已撤回的证据', () => {
  const latestRun = { turn: 1, status: 'failed' };
  const event = patch => [{ type: 'delivery_warning', payload: { code: 'failure-evidence', sent: 'not-sent', ...patch } }];
  const args = { session, latestRun, runs: [latestRun], latestEvents: event({}) };
  assert.ok(canCleanRetry(args));
  assert.ok(canCleanRetry({ ...args, latestEvents: event({ textWritten: true, rollbackVerified: true }) }));
  for (const patch of [{ session: { turnCount: 2 } }, { runs: [latestRun, latestRun] }, { latestEvents: [] },
    { latestEvents: event({ textWritten: true }) }, { latestEvents: event({ sent: 'unknown' }) },
    { nativeSid: 'thread' }, { isSessionQuotaFailed: true }, { isCancelUnconfirmed: true }]) {
    assert.equal(canCleanRetry({ ...args, ...patch }), false);
  }
  for (const patch of [{ turn: 2 }, { finalText: 'x' }, { outputBytes: 1 }, { toolCount: 1 }, { status: 'completed' }]) {
    assert.equal(canCleanRetry({ ...args, latestRun: { ...latestRun, ...patch } }), false);
  }
});

const build = (backend, source = session) => buildFreshSessionParams(source, { backend, text: 'edited' }, '', 'read-only', true);
test('同后端保留安全配置，跨后端重置专属参数，过滤脱敏指令', () => {
  const same = build('claude');
  for (const [key, val] of Object.entries(session.startFingerprint)) assert.equal(same[key], val);
  const cross = build('codex');
  assert.equal(cross.allowWebSearch, false);
  assert.equal(cross.isolateMemory, true);
  for (const key of ['systemPrompt', 'mcpProfile', 'cacheTtl']) assert.equal(cross[key], undefined);
  assert.equal(build('claude', { ...session, startFingerprint: { systemPrompt: 'key=<redacted-api-key>' } }).systemPrompt, undefined);
  assert.throws(() => build('claude', { ...session, worktreePath: '/repo' }), /源目录/);
});

for (const mode of ['relink', 'detach', 'mute']) test('Web 原对话关联与回执恢复 ' + mode, async t => {
  const { R, expand, unmount } = createMiniReact();
  t.after(unmount);
  let sent;
  const store = { state: { settings: createDefaultSettings() }, async request(method, data) {
    if (method === 'workspaces.recent') return { workspaces: [] };
    sent = data;
    throw Object.assign(Error('lost'), { code: 'outcome-unknown' });
  } };
  const submission = createSubmission(store);
  const Dialog = createNewRunDialog({ React: R });
  const draft = build('codex');
  const render = () => expand(R.createElement(Dialog, { store, draft, submission, surface: 'web', returnConvId: 'other' }));
  const field = name => findAll(render(), n => n.props.name === name)[0];
  const toggle = (name, checked) => field(name).props.onChange({ target: { checked } });
  assert.match(textOf(render()), /关联原对话（#parent12）.*完成后唤醒原对话主代理/);
  assert.equal(field('notifyOnComplete').props.checked, true);
  toggle('linkConversation', false);
  assert.equal(field('notifyOnComplete'), undefined);
  if (mode !== 'detach') toggle('linkConversation', true);
  if (mode === 'mute') toggle('notifyOnComplete', false);
  findByTestId(render(), 'agysub-new-run-dialog').props.onSubmit({ preventDefault() {} });
  await tick();
  for (const payload of [sent, submission.unconfirmed()[0]]) {
    assert.equal(payload.notifyOnComplete, mode === 'relink');
    assert.equal(payload.isolateMemory, true);
    for (const key of ['sourceIntent', 'retryOfSessionId', 'conversationId']) {
      if (mode === 'detach') assert.equal(Object.hasOwn(payload, key), false);
      else assert.equal(payload[key], draft[key]);
    }
  }
  const request = await routerFor().invoke(sent);
  assert.equal(request.noNativeWake, mode !== 'relink');
});

test('切换草稿宿主保留全局偏好，改绑当前对话的回执与提交参数一致', async t => {
  const { R, expand, unmount } = createMiniReact();
  t.after(unmount);
  const writes = [];
  const storage = { setItem: (...args) => writes.push(args) };
  const store = { state: { settings: createDefaultSettings() } };
  const checks = [];
  let sent;
  const submission = async payload => {
    sent = payload;
    return { sessionId: 'new', runId: 'new-run' };
  };
  submission.hasPendingReceipt = async payload => { checks.push(payload); return false; };
  const Dialog = createNewRunDialog({ React: R });
  const draft = build('codex');
  const render = () => expand(R.createElement(Dialog, {
    store, storage, draft, submission, surface: 'web', returnConvId: 'current'
  }));
  const field = name => findAll(render(), n => n.props.name === name)[0];
  field('hostKind').props.onChange({ target: { value: 'claude' } });
  assert.equal(field('notifyOnComplete'), undefined);
  field('hostKind').props.onChange({ target: { value: 'antigravity' } });
  assert.equal(field('notifyOnComplete').props.checked, true);
  assert.deepEqual(writes, []);
  findAll(render(), n => n.type === 'button' && textOf(n) === '改为关联当前对话')[0].props.onClick();
  assert.equal(field('notifyOnComplete'), undefined);
  await new Promise(resolve => setTimeout(resolve, 220));
  findByTestId(render(), 'agysub-new-run-dialog').props.onSubmit({ preventDefault() {} });
  await tick();
  assert.deepEqual(checks, [sent]);
  assert.equal(sent.conversationId, 'current');
  assert.equal(sent.notifyOnComplete, false);
  assert.equal(sent.isolateMemory, true);
  assert.equal(sent.sourceIntent, undefined);
  assert.equal(sent.retryOfSessionId, undefined);
});

function nativeDialog(t, draft, nativePushAvailable = true) {
  const { R, expand, unmount } = createMiniReact();
  t.after(unmount);
  const store = { state: { settings: createDefaultSettings(), status: { wakeupCapability: { nativePushAvailable } } } };
  const checks = [];
  let sent;
  const submission = async payload => {
    sent = payload;
    return { sessionId: 'new', runId: 'new-run' };
  };
  submission.hasPendingReceipt = async payload => { checks.push(payload); return false; };
  const Dialog = createNewRunDialog({ React: R });
  const render = () => expand(R.createElement(Dialog, { store, draft, submission, surface: 'native', returnConvId: 'other' }));
  const field = name => findAll(render(), n => n.props.name === name)[0];
  const submit = () => {
    findByTestId(render(), 'agysub-new-run-dialog').props.onSubmit({ preventDefault() {} });
    assert.ok(sent);
    return sent;
  };
  return { render, field, submit, checks };
}

const quotaDraft = {
  backend: 'codex', cwd: '/repo', prompt: '交接摘要', permission: 'read-only', lockPermission: 'read-only',
  isolateMemory: true, hostKind: session.hostKind, conversationId: session.conversationId, notifyOnComplete: true,
  handoffSourceRunId: 'r', retryMode: 'handoff', retryOfSessionId: session.sessionId, retryOfRunId: 'r',
  quotaOriginRunId: 'r', quotaSnapshot: { backend: 'codex', fields: { bypassCooldown: true } }
};

for (const action of ['取消关联', '改绑当前对话', '更换宿主']) test('原生配额摘要交接' + action + '后只保留摘要来源和安全约束', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { render, field, submit, checks } = nativeDialog(t, quotaDraft);
  if (action === '取消关联') field('linkConversation').props.onChange({ target: { checked: false } });
  if (action === '改绑当前对话') findAll(render(), n => n.type === 'button' && textOf(n) === '改为关联当前对话')[0].props.onClick();
  if (action === '更换宿主') field('hostKind').props.onChange({ target: { value: 'claude' } });
  t.mock.timers.tick(200);
  const sent = submit();
  assert.deepEqual(checks, [sent]);
  for (const key of ['conversationId', 'retryMode', 'retryOfSessionId', 'retryOfRunId', 'quotaOriginRunId', 'quotaSnapshot', 'bypassCooldown'])
    assert.equal(Object.hasOwn(sent, key), false, key);
  assert.equal(sent.notifyOnComplete, false);
  assert.equal(sent.isolateMemory, true);
  assert.equal(sent.permission, 'read-only');
  assert.equal(sent.handoffSourceRunId, 'r');

  const db = { call: async (method, p) => method === 'getSession' && p.sessionId === session.sessionId ? session : null };
  const router = new UiRpcRouter({ orchestrator: {
    db, buildQuotaHandoffSummary: async ({ runId }) => runId === 'r' && { sessionId: session.sessionId },
    run: params => params
  } });
  const request = await router.invoke({ method: 'runs.start', params: sent }, { hostKind: 'workbench' });
  const retry = await resolveQuotaRetry({ db }, 'run', request);
  assert.equal(retry.isQuotaRetry, false);
  assert.equal(retry.params[MEMORY_SOURCE], session);
  assert.equal(retry.params.conversationId, '');
  assert.equal(retry.params.trustedUiWake, undefined);
  assert.equal(retry.params.noNativeWake, true);
  const armBatch = t.mock.fn();
  await _armRunWake({ wakeupManager: { armBatch } }, 'new-run', retry.params, retry.params.ownerKey);
  assert.equal(armBatch.mock.callCount(), 0);
});

test('原生推送不可用时隐藏唤醒选项并关闭普通继承和配额交接的唤醒', t => {
  for (const draft of [build('codex'), quotaDraft]) {
    const { field, submit } = nativeDialog(t, draft, false);
    assert.equal(field('notifyOnComplete'), undefined);
    const sent = submit();
    assert.equal(sent.notifyOnComplete, false);
    assert.equal(sent.conversationId, session.conversationId);
    assert.equal(sent.retryOfSessionId, session.sessionId);
    if (draft === quotaDraft) assert.equal(sent.bypassCooldown, true);
  }
});
