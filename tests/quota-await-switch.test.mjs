import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createAgyAccountReader, createClaudeAccountReader } from '../src/core/account-readers.mjs';
import { QuotaGuard } from '../src/core/quota-guard.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { isMutation, SUPPORTED_UI_RPC_METHODS, UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';
import { explainFailure } from '../src/shared/failure-guide.mjs';
import { quotaResumeRequest } from '../src/shared/quota-resume.mjs';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const account = (letter, mode = 'chatgpt') => ({ state: 'known', fp: letter.repeat(16), mode });
const limits = (usedPercent = 5, weekly = 10) => ({
  ok: true, mode: 'chatgpt', rateLimits: { primary: { usedPercent }, secondary: { usedPercent: weekly } }
});
const ids = id => ({ runId: 'run-' + id, sessionId: 'session-' + id });

async function fixture(t, extra) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quota-switch-')));
  const paths = getDataPaths(join(dir, 'data'));
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const f = {
    db, cwd, other: account('a'), reading: account('a'), now: Date.now(), calls: [], opened: 0, probes: 0,
    probe: () => limits(), state: () => JSON.parse(readFileSync(paths.quotaStateJson, 'utf8')),
    async start() {
      const orch = f.orch = new Orchestrator({
        db, paths, settingsStore: new SettingsStore(paths.settingsJson), eventBus: new EventBus(db),
        persistQuotaState: true,
        accountReaders: { claude: { read: () => f.other }, agy: { read: () => f.other } }, geminiAccount: { read: () => f.other },
        backends: Object.fromEntries(['codex', 'claude', 'agy', 'gemini-desktop'].map(name => [name, { async execute(ctx) {
          f.calls.push(ctx);
          return f.execute?.(ctx) ?? { status: 'completed', finalText: 'ok' };
        }, ...(f.asks?.includes(name) && { readAccountLimits: async (_, opts) => { f.asked = (f.asked ?? 0) + 1; return f.left(opts); } }) }])),
        codexAccountSync: {
          watch: false, startupDelayMs: 0, watchMs: 10, now: () => f.now,
          fingerprinter: { read: () => f.reading },
          probeLimits: async () => { f.probes++; return f.probe(); },
          open: async backend => { f.opened++; f.openedFor = backend; await f.open?.(); }
        }
      });
      f.sync = orch.codexQuotaSync;
      f.router = new UiRpcRouter({ orchestrator: orch });
      await f.settle();
    },
    async pause(id, { session = {}, run = {}, errorCode = 'quota-exceeded' } = {}) {
      const { sessionId, runId } = ids(id);
      await db.call('acceptRun', {
        session: { sessionId, backend: 'codex', ownerKey: 'codex', conversationId: 'conv-' + id, cwd,
          effectiveCwd: cwd, permission: 'read-only', backendSessionId: 'thread-' + id, ...session },
        run: { runId, promptSummary: '任务', promptFull: '原始任务内容-' + id, permission: 'read-only', ...run }
      });
      await db.call('finalizeRun', { sessionId, runId, status: 'paused_quota', errorCode });
    },
    rpc: (method, params, hostKind = 'workbench') => f.router.invoke({ method, params }, { hostKind }),
    wait: (id, options) => f.rpc('quota.awaitSwitch', { ...ids(id), ...options }),
    async arm(id, options) {
      await f.pause(id, options);
      assert.deepEqual(await f.wait(id), { ok: true });
    },
    async change(letter, mode) {
      f.now++;
      f.reading = account(letter, mode);
      f.sync.check({ force: true });
      await f.settle();
    },
    async settle() {
      while (f.sync.inflight) await f.sync.inflight;
      await setImmediate();
      await f.orch.quotaSwitch.drain;
      await Promise.all(f.orch.runPromises.values());
    },
    async status(id) {
      return (await f.rpc('status.get')).quotaSwitches[ids(id).runId];
    }
  };
  Object.assign(f, extra);
  t.after(async () => {
    await f.orch.shutdown();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await f.start();
  return f;
}

test('仅续点过的任务，探测结束才进入真实启动流程，普通切号不续', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await f.pause(1);
  await f.pause(2);
  await f.change('b');
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.wait(2), { ok: true });
  assert.equal(f.opened, 1);
  assert.equal((await f.status(2)).state, 'waiting');
  assert.doesNotMatch(JSON.stringify(f.state()), /原始任务内容/);
  const cancel = f.sync.cancelProbeForRun.bind(f.sync);
  const flights = [];
  f.sync.cancelProbeForRun = () => {
    flights.push([f.sync.inflight, f.sync.pendingReprobe]);
    return cancel();
  };
  await f.change('c');
  assert.deepEqual(flights, [[null, false]]);
  assert.deepEqual(f.calls.map(c => [c.sessionId, c.prompt]), [['session-2', '继续']]);
  assert.equal(f.state().awaitSwitch, undefined);
  await f.change('d');
  assert.equal(f.calls.length, 1);
});

test('满额、API Key、探测失败和冷却都保留等待，再换到有额度的账号才续', async t => {
  const f = await fixture(t);
  await f.arm(1);
  f.probe = () => limits(5, 100);
  await f.change('b');
  assert.equal((await f.status(1)).state, 'full');
  await f.change('c', 'apikey');
  assert.match((await f.wait(1)).error, /API Key/);
  f.probe = () => ({ ok: false });
  await f.change('d');
  f.probe = () => {
    f.orch.quotaGuard.recordHit('codex', { isQuota: true, resetAtMs: f.now + 60000 }, { nowMs: f.now });
    return limits();
  };
  await f.change('e');
  assert.equal(f.calls.length, 0);
  f.probe = () => limits();
  await f.change('f');
  assert.equal(f.calls.length, 1);
});

test('过期、撤销、停止、归档、删除、已有新一轮以及手动续跑都清除等待', async t => {
  const f = await fixture(t);
  await f.arm(1);
  f.now += 2 * 60 * 60_000;
  assert.equal(await f.status(1), undefined);
  for (let i = 2; i <= 7; i++) await f.arm(i);
  await f.rpc('quota.cancelAwaitSwitch', ids(2));
  await f.orch.abort(ids(3));
  await f.orch.archiveSession({ ...ids(4), archived: true });
  await f.orch.archiveSession({ ...ids(4), archived: false });
  const call = f.db.call.bind(f.db);
  f.db.call = async (method, args) => {
    if (method === 'getSession' && args.sessionId === 'session-5') return null;
    if (method === 'getSession' && args.sessionId === 'session-6') return { ...await call(method, args), latestRunId: 'new' };
    return call(method, args);
  };
  const reply = await f.rpc('runs.start', { sessionId: 'session-7', retryOfRunId: 'run-7', prompt: '继续' });
  assert.ok(reply.runId, reply.error);
  await f.settle();
  assert.deepEqual(f.state().awaitSwitch.map(i => i.runId), ['run-5', 'run-6']);
  await f.change('b');
  assert.equal(f.state().awaitSwitch, undefined);
  assert.deepEqual(f.calls.map(c => c.sessionId), ['session-7']);
});

test('重启保留意图，重派继承原归属和原指令，重复启动由唯一回执拦截', async t => {
  const f = await fixture(t);
  await f.arm(1, { session: { backendSessionId: '', startFingerprint: { ephemeral: true, oneShot: true } } });
  await f.orch.shutdown();
  await f.start();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.status(1)).state, 'waiting');
  await f.orch.shutdown();
  f.reading = account('b');
  await f.start();
  assert.equal(f.calls.length, 1);
  const [ctx] = f.calls;
  assert.deepEqual([ctx.prompt, ctx.ephemeral, ctx.oneShot], ['原始任务内容-1', true, true]);
  const target = await f.db.call('getSession', { sessionId: ctx.sessionId });
  assert.deepEqual([target.hostKind, target.conversationId], ['codex', 'conv-1']);
  const receipt = await f.db.call('getQuotaRetryReceipt', { sourceRunId: 'run-1' });
  assert.equal(receipt.targetRunId, ctx.runId);
  await f.orch.shutdown();
  await f.start();
  await f.change('c');
  assert.equal(f.calls.length, 1);
});

test('按点击顺序等接受，单个启动失败可见且不会重试，等待中可撤销', async t => {
  const f = await fixture(t);
  for (const i of [3, 2, 1, 4]) await f.arm(i);
  const calls = [];
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.orch.run = async params => {
    calls.push(params);
    if (params.sessionId === 'session-3') { started.resolve(); await gate.promise; }
    if (params.sessionId === 'session-2') throw new Error('无法读取工作目录');
    return { runId: 'new-' + params.sessionId, sessionId: params.sessionId };
  };
  const change = f.change('b');
  await started.promise;
  assert.equal(calls.length, 1);
  await f.rpc('quota.cancelAwaitSwitch', ids(1));
  gate.resolve();
  await change;
  await f.change('c');
  assert.deepEqual(calls.map(p => p.sessionId), ['session-3', 'session-2', 'session-4']);
  assert.ok(calls.every(p => !('bypassCooldown' in p) && p.waitMs === 0));
  assert.match((await f.status(2)).error, /无法读取工作目录/);
});

test('延后探测在空闲时复用当前账号的新快照', async t => {
  const f = await fixture(t);
  await f.arm(1);
  f.sync.isBusy = () => true;
  await f.change('b');
  assert.ok(f.sync.pendingAfterIdle);
  f.orch.quotaGuard.recordRateLimits('codex', limits().rateLimits, { accountFp: f.reading.fp, nowMs: ++f.now });
  assert.equal(f.calls.length, 0);
  f.sync.isBusy = () => false;
  f.sync.onBackendIdle();
  await f.settle();
  assert.equal(f.probes, 1);
  assert.equal(f.calls.length, 1);
});

test('切号后探测失败会再试，成功后才续', async t => {
  const f = await fixture(t);
  await f.arm(1);
  const again = f.orch.quotaSwitch.probeAgain.bind(f.orch.quotaSwitch);
  const planned = [];
  f.orch.quotaSwitch.probeAgain = at => planned.push(at);
  f.probe = () => ({ ok: false, code: 'probe-timeout' });
  await f.change('b');
  assert.equal(f.calls.length, 0);
  assert.equal(planned.length, 1);
  assert.ok(planned[0] > f.now);
  f.probe = () => limits();
  const before = f.probes;
  f.now = planned[0];
  again(planned[0]);
  while (f.probes === before) await new Promise(done => setTimeout(done, 10));
  await f.settle();
  assert.equal(f.calls.length, 1);
});

test('探测中再次切号时丢弃旧结果，等补探测完成后才续', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await f.arm(1);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  f.probe = () => f.probes === 2 ? first.promise : second.promise;
  f.reading = account('b');
  f.sync.check({ force: true });
  f.reading = account('c');
  f.sync.check({ force: true });
  assert.equal(f.sync.pendingReprobe, true);
  first.resolve(limits());
  await setImmediate();
  assert.equal(f.probes, 3);
  assert.equal(f.calls.length, 0);
  second.resolve(limits());
  await f.settle();
  assert.equal(f.calls.length, 1);
});

test('已有会话的任务只发继续，不受图片和脱敏影响', async t => {
  const f = await fixture(t);
  await f.arm(1, { run: { hasImages: true, promptFull: 'sk-proj-SECRETKEY12345678901234567890' } });
  await f.change('b');
  await f.settle();
  assert.equal(f.calls.length, 1);
});

const settled = async (f, ready, ms = 1500) => { const end = Date.now() + ms; while (!ready() && Date.now() < end) await new Promise(done => setTimeout(done, 10)); await f.settle(); };

for (const backend of ['claude', 'agy']) test(`${backend} 换了账号就续点过的那个，没换和认不出账号都不续`, async t => {
  const f = await fixture(t);
  const session = { backend, model: 'm', startFingerprint: { model: 'gemini-4-neon-high', cwd: '/x' } };
  await f.pause(2, { session });
  await f.arm(1, { session });
  assert.equal(f.openedFor, backend);
  assert.equal(f.probes, 1, 'only Codex is probed');
  await new Promise(done => setTimeout(done, 60));
  assert.equal(f.calls.length, 0);
  f.other = null;
  await new Promise(done => setTimeout(done, 60));
  assert.equal(f.calls.length, 0);
  f.other = account('b');
  await settled(f, () => f.calls.length);
  // Claude had not begun: no tokens, no tools. Its task starts over, as with the button.
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].prompt, backend === 'claude' ? '原始任务内容-1' : '继续');
  f.other = null;
  assert.match((await f.wait(2)).error, /认不出.*手动继续/);
});

test('Claude 换到没额度的号先等着，换到有额度的才续，查不到就直接续', async t => {
  const f = await fixture(t, { asks: ['claude'], left: () => ({ ok: true, rateLimits: limits(100).rateLimits }) });
  const session = { backend: 'claude', model: 'm' };
  await f.arm(1, { session });
  assert.equal(f.orch.quotaGuard.getSnapshot().claude.quota.windows[0].usedPercent, 100, 'shown like the quota of Codex');
  f.other = account('b');
  await settled(f, () => f.asked === 2 && f.orch.quotaSwitch.results.size);
  assert.equal((await f.status(1)).state, 'full');
  assert.equal(f.calls.length, 0);
  await f.orch.shutdown();
  await f.start();
  f.left = () => limits(5);
  await settled(f, () => f.calls.length, 3000);
  assert.equal(f.calls.length, 1, 'the account got quota back, and the service had restarted');
  f.left = () => ({ ok: false, code: 'invalid-response' });
  await f.pause(2, { session });
  await f.wait(2);
  f.other = account('d');
  await settled(f, () => f.calls.length === 2);
  assert.equal(f.calls.length, 2);
});

test('重启后有人看时，旧额度会自己更新，新的不重复查', async t => {
  const f = await fixture(t, { asks: ['claude'], left: () => limits(20) });
  await settled(f, () => f.asked === 1);
  await f.orch.shutdown();
  await f.start();
  f.orch.getBackendHealth();
  await f.settle();
  assert.equal(f.asked, 1, 'still fresh');
  f.now += 16 * 60_000;
  f.left = () => limits(30);
  f.orch.getBackendHealth();
  f.orch.getBackendHealth();
  await settled(f, () => f.asked === 2);
  assert.equal(f.asked, 2);
  assert.equal(f.orch.quotaGuard.rateLimits.get('claude').windows[0].usedPercent, 30);
});

test('agy 用别家模型的任务不看默认模型的额度，登录文件读不到时限额不记到旧账号', async t => {
  const f = await fixture(t, { asks: ['agy'], left: () => limits(100) });
  await f.arm(1, { session: { backend: 'agy', model: 'claude-opus-5-5-high', startFingerprint: { model: 'claude-opus-5-5-high' } } });
  f.other = account('b');
  await settled(f, () => f.calls.length);
  assert.equal(f.calls.length, 1);
  f.other = null;
  assert.equal(f.orch.checkBackendAccount('agy', { force: true }).state, 'unknown');
  f.orch.quotaGuard.recordHit('agy', { isQuota: true, resetAtMs: Date.now() + 3600000 }, { runId: 'x', accountFp: '', accountVerified: false });
  assert.ok(f.orch.quotaGuard.getActive('agy').temporary);
  f.other = account('b');
  f.orch.checkBackendAccount('agy', { force: true });
  assert.equal(f.orch.quotaGuard.getActive('agy'), null);
});

test('Gemini 新任务和续聊开始前允许打开设置，失败照常执行，结束后只被动读', async t => {
  const backend = 'gemini-desktop', order = [];
  const f = await fixture(t, {
    asks: [backend],
    left({ reason, allowOpen, fresh }) {
      order.push([reason, allowOpen, fresh]);
      if (reason === 'before-run' && fresh) throw new Error('AX unavailable');
      return limits(100);
    },
    execute(ctx) {
      order.push(ctx.isResume ? 'resume' : 'new');
      return { status: 'completed', finalText: 'ok', backendSessionId: 'chat' };
    }
  });
  const first = await f.orch.run({ backend, cwd: f.cwd, prompt: 'start', permission: 'read-only' });
  await f.settle();
  await f.orch.run({ sessionId: first.sessionId, prompt: 'continue' });
  await f.settle();
  assert.deepEqual(order, [
    ['before-run', true, false], 'new', ['after-run', false, false],
    ['before-run', true, true], 'resume', ['after-run', false, false]
  ]);
});

test('Gemini 派发前的额度读取一直没回应也会继续执行', { timeout: 30_000 }, async t => {
  const backend = 'gemini-desktop', pending = Promise.withResolvers();
  const f = await fixture(t, { asks: [backend], left: () => pending.promise });
  await f.orch.run({ backend, cwd: f.cwd, prompt: 'test timeout', permission: 'read-only' });
  await f.settle();
  assert.equal(f.asked, 1);
  assert.equal(f.calls.length, 1);
  pending.resolve({ skipped: true, code: 'settings-closed' });
  await f.orch.quotaSyncs[backend].inflight;
});

test('Gemini 换号后另开对话，没动过就重发原任务，做到一半就带摘要', async t => {
  const f = await fixture(t, { asks: ['gemini-desktop'], left: () => limits(100) });
  const session = { backend: 'gemini-desktop', model: 'neon' };
  await f.arm(1, { session });
  await f.pause(2, { session });
  await f.db.call('appendEvents', { runId: 'run-2', events: [{ itemId: 't', type: 'tool_call', status: 'ok', payload: { name: 'x' }, seq: 1, updatedSeq: 1 }] }).catch(() => {});
  const real = f.db.call.bind(f.db);
  f.db.call = async (method, args) => { const row = await real(method, args); return method === 'getRun' && args.runId === 'run-2' && row ? { ...row, toolCount: 3 } : row; };
  assert.deepEqual(await f.wait(2), { ok: true });
  f.other = account('b');
  await settled(f, () => f.calls.length === 2);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(ctx => !ctx.backendSessionId && !['session-1', 'session-2'].includes(ctx.sessionId)));
  assert.equal(f.calls[0].prompt, '原始任务内容-1');
  assert.match(f.calls[1].prompt, /继续未完成的工作[\s\S]*原始任务内容-2/);
  assert.equal((await f.status(2)).state, 'accepted');
});

test('Neon 限额时 Helium 照常能派、能接着原对话跑，后面几轮也留在 Helium', async t => {
  const f = await fixture(t);
  const guard = f.orch.quotaGuard;
  await f.pause(1, { session: { backend: 'gemini-desktop', model: 'neon' } });
  guard.recordHit('gemini-desktop', { isQuota: true, resetAtMs: Date.now() + 3600000 }, { runId: 'run-1', model: 'neon' });
  const send = (extra = {}) => f.rpc('runs.start', { sessionId: 'session-1', prompt: '继续', ...extra });
  assert.match((await send()).error, /Neon 额度用完了.*Helium.*切换账号/);
  const reply = await send({ model: 'helium', retryOfRunId: 'run-1' });
  assert.ok(reply.runId, reply.error);
  await f.settle();
  await send();
  await f.settle();
  assert.deepEqual(f.calls.map(ctx => ctx.model), ['helium', 'helium']);
  assert.equal(guard.getActive('gemini-desktop').model, 'neon', 'a success with Helium says nothing about Neon');
});

test('Gemini 这一轮还没发出就撞限额时重发原指令，做到一半才发继续', () => {
  const session = { sessionId: 's', backend: 'gemini-desktop', cwd: '/repo', backendSessionId: 'c' };
  const run = { runId: 'r', turn: 2, errorCode: 'quota-exceeded', permission: 'read-only' };
  const go = extra => quotaResumeRequest(session, { ...run, ...extra }, { model: 'helium' }).params;
  assert.deepEqual([go().replayOriginalPrompt, go().model, go().sessionId], [true, 'helium', 's']);
  assert.equal(go({ toolCount: 1 }).replayOriginalPrompt, true, 'the dispatch itself is on record');
  assert.deepEqual([go({ toolCount: 2 }).replayOriginalPrompt, go({ toolCount: 2 }).prompt], [undefined, '继续']);
  const said = explainFailure({ status: 'paused_quota', errorCode: 'quota-exceeded', backend: 'gemini-desktop' }, []);
  assert.match(said.next, /换另一个模型继续，或切换账号/);
  assert.equal(said.sentText, undefined);
});

test('按模型算的限额，两个都用完才整个停，恢复按先到的', () => {
  const guard = new QuotaGuard();
  const now = Date.now(), hit = (model, minutes) => guard.recordHit('gemini-desktop', { isQuota: true, resetAtMs: now + minutes * 60000 }, { model, nowMs: now });
  const active = model => guard.getActive('gemini-desktop', now, model);
  hit('neon', 60);
  assert.deepEqual([Boolean(active('neon')), Boolean(active('helium')), Boolean(active(''))], [true, false, true]);
  hit('neon', 90);
  assert.equal(active('neon').resetAtMs, now + 90 * 60000);
  hit('helium', 30);
  assert.deepEqual([active('neon').resetAtMs, active('helium').resetAtMs, active('').resetAtMs, active('').model], [now + 90 * 60000, now + 30 * 60000, now + 30 * 60000, undefined]);
  const later = model => guard.getActive('gemini-desktop', now + 31 * 60000, model);
  assert.deepEqual([Boolean(later('neon')), Boolean(later('helium')), later('').model], [true, false, 'neon'], 'Helium is back, Neon is not');
  assert.equal(guard.recordSuccess('gemini-desktop', { startedAtMs: now + 40 * 60000, model: 'helium' }), false);
  assert.equal(guard.getActive('gemini-desktop', now + 91 * 60000, 'neon'), null);
  guard.dispose();
});

test('Claude 和 agy 的账号只认编号，换编号才算换号，不留原文', t => {
  const home = mkdtempSync(join(tmpdir(), 'accounts-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const claude = createClaudeAccountReader({ env: {}, home }), agy = createAgyAccountReader({ home });
  assert.equal(claude.read(), null);
  const save = (path, data) => { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), typeof data === 'string' ? data : JSON.stringify(data)); };
  save('.claude.json', { oauthAccount: { accountUuid: 'one', organizationUuid: 'org', emailAddress: 'x@y.z' } });
  const first = claude.read();
  save('.claude.json', { numStartups: 12345, oauthAccount: { accountUuid: 'one', organizationUuid: 'org' } });
  assert.equal(claude.read().fp, first.fp);
  save('.claude.json', '{"oauthAcc');
  assert.equal(claude.read(), null);
  save('.claude.json', { oauthAccount: { accountUuid: 'two', organizationUuid: 'org' } });
  assert.notEqual(claude.read().fp, first.fp);
  const token = '.gemini/antigravity-cli/antigravity-oauth-token';
  save(token, { token: { access_token: 'aaa' }, id_token_email: 'me@example.com' });
  const mine = agy.read();
  save(token, { token: { access_token: 'refreshed!' }, id_token_email: 'me@example.com' });
  assert.equal(agy.read().fp, mine.fp, 'a refreshed token is the same account');
  save(token, { token: {}, id_token_email: 'you@example.com' });
  assert.notEqual(agy.read().fp, mine.fp);
  assert.doesNotMatch(JSON.stringify([first, mine]), /example|one|x@y/);
});

test('要重放原任务时，图片、脱敏、截断、旧版任务直接拒绝，CC Switch 打开失败不记意图', async t => {
  const f = await fixture(t);
  const session = { backendSessionId: '' };
  await f.pause(1, { session, run: { hasImages: true } });
  await f.pause(2, { session, run: { promptFull: 'sk-proj-SECRETKEY12345678901234567890' } });
  await f.pause(3, { session, run: { promptFull: 'x'.repeat(100000) } });
  await f.pause(4, { session });
  const call = f.db.call.bind(f.db);
  f.db.call = (method, args) => method === 'getRunPrompt' && args.runId === 'run-4' ? { legacy: true } : call(method, args);
  for (const [id, reason] of [[1, /图片/], [2, /脱敏/], [3, /截断/], [4, /历史记录/]]) {
    assert.match((await f.wait(id)).error, reason);
  }
  assert.equal(f.opened, 0);
  await f.pause(5);
  f.open = () => { throw new Error('ENOENT'); };
  assert.equal((await f.wait(5)).error, '没能打开 CC Switch，请手动切换账号后点「已切号，继续」');
  assert.equal(f.state().awaitSwitch, undefined);
  await f.change('b');
  assert.equal(f.calls.length, 0);
});

test('仅工作台能发起或撤销，外部 MCP 和伪造参数均被拒绝', async t => {
  const f = await fixture(t);
  for (const method of ['quota.awaitSwitch', 'quota.cancelAwaitSwitch']) {
    assert.ok(SUPPORTED_UI_RPC_METHODS.includes(method) && isMutation(method));
    for (const host of ['codex', 'claude', 'antigravity', '']) {
      assert.equal((await f.rpc(method, { ...ids(1), hostKind: 'workbench' }, host)).code, 'forbidden-method');
    }
    await assert.rejects(scopeMcpRequest(f.db, { hostKind: 'codex', ownerKey: 'codex' }, 'panel.read', { method, params: ids(1) }));
  }
  assert.equal(f.opened, 0);
});

test('续聊、分叉、重派使用同一套参数，保留权限、唤醒及独立工作区配置', () => {
  const run = { ...ids(1), permission: 'read-only' };
  const session = { sessionId: run.sessionId, backend: 'codex', cwd: '/repo', backendSessionId: 'thread',
    startFingerprint: { worktreePath: '/old', worktreeBase: 'head', includeUntracked: ['config'] } };
  const options = { permission: 'workspace-exec', notifyOnComplete: true };
  const resume = quotaResumeRequest(session, run, options);
  assert.deepEqual(resume.params, { sessionId: run.sessionId, prompt: '继续', ...options, retryOfRunId: run.runId });
  session.backendSessionId = '';
  const fresh = quotaResumeRequest(session, run, options);
  assert.deepEqual([fresh.params.worktree, fresh.params.includeUntracked, fresh.params.replayOriginalPrompt], [true, ['config'], true]);
  session.startFingerprint.forkedFrom = 'parent';
  const fork = quotaResumeRequest(session, run, options);
  assert.deepEqual([fork.method, fork.params.sessionId, fork.params.retryOfSessionId, fork.params.permission],
    ['runs.fork', 'parent', run.sessionId, options.permission]);
});

test('工作台横幅随意图变化，最多四个按钮，其他后端保留解除冷却', async t => {
  const { R, expand, unmount } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => { unmount(); store.dispose(); });
  const session = { ...ids(1), latestRunId: 'run-1', backend: 'codex', status: 'paused_quota',
    conversationId: 'conv', backendSessionId: 'thread', cwd: '/repo', permission: 'read-only' };
  const health = { state: 'cooldown', resetAtMs: Date.now() + 60000 };
  Object.assign(store.state, {
    settings: createDefaultSettings(), sessions: [session],
    status: { supportedMethods: SUPPORTED_UI_RPC_METHODS, backendHealth: { codex: health, claude: health } }
  });
  store.state.details.set(session.sessionId, { session, runs: [{ ...ids(1), status: 'paused_quota', errorCode: 'quota-exceeded', toolCount: 2 }] });
  store.state.runEvents.set(session.runId, []);
  const calls = [];
  store.loadStatus = async () => {};
  store.request = async (method, params) => { calls.push([method, params]); return { ok: true }; };
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, store, Widgets: createSharedWidgets(UI), adapter: { currentConversationId: () => 'conv' }
  });
  const banner = state => {
    store.state.status.quotaSwitches = { [session.runId]: { state } };
    return findByTestId(expand(R.createElement(SubagentWorkspaceView, { initialSessionId: session.sessionId })), 'agysub-quota-banner');
  };
  const buttons = tree => findAll(tree, n => n.type === 'button').map(textOf);
  const idle = banner('idle');
  assert.deepEqual(buttons(idle), ['去切号', '到点提醒我', '带摘要另开', '已切号，继续']);
  await findByTestId(idle, 'agysub-quota-switch').props.onClick();
  assert.equal(calls[0][0], 'quota.awaitSwitch');
  assert.equal(calls[0][1].notifyOnComplete, true);
  const waiting = banner('waiting');
  assert.match(textOf(waiting), /等你切号.*切好后自动继续/);
  assert.deepEqual(buttons(waiting), ['撤销', '已切号，继续']);
  const full = banner('full');
  assert.match(textOf(full), /换到的账号也没有额度.*再换一个/);
  assert.deepEqual(buttons(full), ['再去切号', '撤销', '带摘要另开']);
  await findByTestId(full, 'agysub-quota-cancel-switch').props.onClick();
  assert.equal(calls[1][0], 'quota.cancelAwaitSwitch');
  session.backend = 'claude';
  assert.deepEqual(buttons(banner('idle')), ['去切号', '到点提醒我', '带摘要另开', '已切号，继续']);
  assert.match(textOf(banner('waiting')), /等你切号.*切好后自动继续/);
  session.backend = 'gemini-desktop'; session.model = 'neon';
  store.state.status.backendHealth['gemini-desktop'] = { ...health, model: 'neon', resetLabel: '20:00' };
  const limited = banner('idle');
  assert.match(textOf(limited), /Neon 额度用完.*20:00 恢复，Helium 还能用/);
  assert.deepEqual(buttons(limited), ['换 Helium 继续', '去切号', '到点提醒我', '带摘要另开']);
  calls.length = 0;
  await findByTestId(limited, 'agysub-quota-model').props.onClick();
  assert.equal(calls[0][0], 'runs.start');
  assert.deepEqual([calls[0][1].sessionId, calls[0][1].model, calls[0][1].retryOfRunId, calls[0][1].bypassCooldown], [session.sessionId, 'helium', 'run-1', undefined]);
  session.model = 'helium';
  assert.deepEqual(buttons(banner('idle')), ['去切号', '带摘要另开', '继续'], 'the limit of Neon does not concern Helium');
  store.state.status.backendHealth['gemini-desktop'] = { state: 'ok' };
  assert.deepEqual(buttons(banner('idle')), ['去切号', '带摘要另开', '继续']);
});

test('C1 panel scopes switch waits, repeated clicks, cancellation and one-shot quota recovery to the owning host', async t => {
  const { panelAction, panelStatus } = await import('../src/core/panel-actions.mjs');
  const f = await fixture(t);
  const execute = async (method,id,extra={}) => panelAction(f.orch,await scopeMcpRequest(f.db,
    {ownerKey:'codex',hostKind:'codex'},'panel.write',{action:{method,...ids(id),...extra}}));
  await f.pause(1);
  await f.pause(2,{session:{ownerKey:'claude'}});
  await assert.rejects(execute('quota.awaitSwitch',2),{code:'host-scope-denied'});
  await Promise.all([execute('quota.awaitSwitch',1),execute('quota.awaitSwitch',1)]);
  assert.equal(f.opened,1);
  assert.equal((await panelStatus(f.orch,'codex')).quotaSwitches['run-1'].state,'waiting');
  assert.deepEqual((await panelStatus(f.orch,'claude')).quotaSwitches,{});
  await execute('quota.cancelAwaitSwitch',1);
  await execute('quota.cancelAwaitSwitch',1);
  assert.deepEqual((await panelStatus(f.orch,'codex')).quotaSwitches,{});
  const resume=()=>execute('quota.resume',1,{idempotencyKey:'continue'});
  const accepted=await resume();
  await f.settle();
  assert.equal((await resume()).runId,accepted.runId);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].prompt,'继续');
  await assert.rejects(execute('quota.awaitSwitch',1));
});

test('C1 handoff inherits the verified source, model and idempotent receipt across a backend switch',async t=>{
  const { panelAction }=await import('../src/core/panel-actions.mjs');
  const f=await fixture(t);
  await f.pause(3);
  const send=async()=>panelAction(f.orch,await scopeMcpRequest(f.db,{hostKind:'codex',ownerKey:'codex'},'panel.write',{
    action:{method:'handoff.start',...ids(3),backend:'claude',prompt:'review this task',permission:'read-only',idempotencyKey:'switch'}
  }));
  const result=await send();
  await f.settle();
  assert.equal((await send()).runId,result.runId);
  const next=await f.db.call('getSession',{sessionId:result.sessionId});
  assert.equal(next.hostKind,'codex');
  assert.equal(next.conversationId,'conv-3');
  assert.equal(next.backend,'claude');
  assert.equal(f.calls.length,1);
});

test('C1 embedded banner clicks use the scoped recovery actions and never clear global cooldowns', async t => {
  const { panelWrites, panelReads } = await import('../src/shared/panel-contract.mjs');
  const { R, expand, unmount } = createMiniReact();
  const UI = createUiKit({React:R});
  const store = createRpcStore();
  store.hostScoped = true;
  t.after(()=>{unmount();store.dispose();});
  const session={...ids(1),latestRunId:'run-1',hostKind:'codex',backend:'gemini-desktop',model:'neon',status:'paused_quota',
    backendSessionId:'thread',cwd:'/repo',permission:'read-only'};
  Object.assign(store.state,{settings:createDefaultSettings(),sessions:[session],status:{
    supportedMethods:['runs.start',...panelWrites,...panelReads],
    backendHealth:{'gemini-desktop':{state:'cooldown',model:'neon',resetAtMs:Date.now()+60000}}
  }});
  store.state.details.set(session.sessionId,{session,runs:[{...ids(1),status:'paused_quota',errorCode:'quota-exceeded'}]});
  const calls=[];
  store.loadStatus=store.loadSessionDetail=store.refreshSessions=async()=>{};
  store.request=async(method,p)=>{calls.push([method,p]);return {ok:true,runId:'r2',sessionId:session.sessionId};};
  const {SubagentWorkspaceView}=createWorkspaceView({UI,store,Widgets:createSharedWidgets(UI),adapter:{embedded:true,web:true}});
  const render=()=>expand(R.createElement(SubagentWorkspaceView,{initialSessionId:session.sessionId}));
  const click=async id=>findByTestId(render(),'agysub-quota-'+id).props.onClick();
  assert.ok(!findByTestId(render(),'agysub-quota-clear'));
  await click('switch');
  store.state.status.quotaSwitches={'run-1':{state:'waiting'}};
  await click('cancel-switch');
  store.state.status.quotaSwitches={};
  await click('model');
  assert.deepEqual(calls.map(([name])=>name),['quota.awaitSwitch','quota.cancelAwaitSwitch','quota.resumeOtherModel']);
  assert.equal(calls[2][1].runId,'run-1');
  assert.ok(calls[2][1].idempotencyKey);
});

test('C1 a lost Helium receipt still refers to the model of the paused turn',async t=>{
  const { panelAction }=await import('../src/core/panel-actions.mjs');
  const f=await fixture(t);
  await f.pause(4,{session:{backend:'gemini-desktop',model:'neon'}});
  const request=await scopeMcpRequest(f.db,{hostKind:'codex',ownerKey:'codex'},'panel.write',{
    action:{method:'quota.resumeOtherModel',...ids(4),idempotencyKey:'model'}
  });
  const first=await panelAction(f.orch,request);
  await f.settle();
  assert.equal(f.calls[0].model,'helium');
  assert.equal((await panelAction(f.orch,request)).runId,first.runId);
  assert.equal(f.calls.length,1);
});
