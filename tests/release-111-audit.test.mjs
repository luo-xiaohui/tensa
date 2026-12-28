// What the blind review before 1.1.1 reproduced, turned around: the same steps, and nothing goes out, gets lost or is raised.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as React from 'react';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { createDesktopNotifier } from '../src/core/notifications.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { DbClient } from '../src/db/client.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';
import { activeSlot } from '../src/backends/gemini-desktop/account.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { sessionIdleMs } from '../src/ui/native/components/live-idle-badge.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { ownedWorktreeState } from '../src/ui/native/components/worktree-inspector.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-111-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

async function mcp(t, call) {
  const server = createMcpProxyServer({ call, sendCancelWait() {} });
  const client = new Client({ name: 'slice1', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function rpc(daemon, hostKind = 'antigravity') {
  return async (method, params) => {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, {
      isAuthenticated: () => true, getRole: () => 'mcp', connectionId: 'test',
      getPeer: () => ({ hostKind, ownerKey: hostKind === 'antigravity' ? '' : hostKind }),
      socket: {}, activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: r => { reply = r; }
    });
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), reply.error);
    return reply.result;
  };
}

async function fixture(t) {
  const cwd = temp(t);
  const daemon = new SubagentsDaemon({ dataDir: join(cwd, 'data'), allowTestPeers: true });
  const paths = daemon.paths;
  const db = daemon.db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  const sent = [], aborts = [], runs = [];
  const desktopNotifier = createDesktopNotifier({ settingsStore, send: (...args) => sent.push(args) });
  const adapter = { async execute(ctx) {
    const gate = Promise.withResolvers();
    ctx.registerAbortHandler(async () => {
      aborts.push(ctx.runId);
      gate.resolve({ status: 'interrupted' });
      return { status: 'interrupted' };
    });
    await ctx.onBackendSessionId(ctx.backendSessionId || ('thread-' + ctx.runId));
    if (orch.stopping) return { status: 'interrupted' };
    runs.push({ ...ctx, finish: gate.resolve });
    return gate.promise;
  } };
  const orch = daemon.orchestrator = new Orchestrator({ db, paths, settingsStore, desktopNotifier,
    backends: { codex: adapter }, eventBus: new EventBus(db) });
  t.after(async () => {
    orch.stopping = true;
    for (const r of runs) r.finish({ status: 'completed' });
    await Promise.allSettled(orch.runPromises.values());
    await orch.shutdown();
    await db.close();
  });
  const call = rpc(daemon);
  const start = async (options = {}, host = call) => {
    const row = await host('subagent_run', { cwd, prompt: 'initial', backend: 'codex', permission: 'read-only', ...options });
    await t.waitFor(() => assert.ok(runs.some(r => r.runId === row.runId)), { timeout: 15_000 });
    return runs.find(r => r.runId === row.runId);
  };
  return { daemon, orch, call, aborts, start, sent, runs };
}

async function until(check, message = 'condition timed out') {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(5);
  }
  assert.fail(message);
}

// Keep hook state between renders, with real React elements and workspace handlers.
// No browser effects, native agent, socket listener or live daemon is needed.
function workspace(store, sessionId, active = 'parent', options = {}) {
  const hooks = [];
  let cursor;
  const UI = createUiKit({ React: {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [hooks[i], value => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value; }];
    },
    useRef: value => hooks[cursor++] ??= { current: value },
    useMemo: fn => fn(), useCallback: fn => fn, useEffect() {}, useLayoutEffect() {},
    useSyncExternalStore: (_, snapshot) => snapshot()
  } });
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, Widgets: createSharedWidgets(UI), store, adapter: { currentConversationId: () => active, ...options }
  });
  function all(predicate) {
    cursor = 0;
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      if (predicate(node)) nodes.push(node);
      visit(node.props.trigger); visit(node.props.content); visit(node.props.children);
    }
    visit(SubagentWorkspaceView({ mode: 'docked', initialSessionId: sessionId }));
    return nodes;
  }
  const find = (id, index = 0) => all(node => node.props['data-testid'] === 'agysub-' + id)[index]?.props;
  const input = () => all(node => node.type === 'textarea')[0].props;
  return {
    all, find, input,
    toggle: () => find('wake-parent-toggle'),
    async send(value, metaKey = false) {
      input().onChange({ target: { value, style: {}, scrollHeight: 30 } });
      input().onKeyDown({ key: 'Enter', metaKey, preventDefault() {} });
      await until(() => !input().readOnly, 'composer did not finish sending');
    }
  };
}

async function setup(t, old = false) {
  const h = await fixture(t), call = rpc(h.daemon, 'codex'), client = await mcp(t, call);
  const run = await h.start({}, call), sessionId = run.sessionId;
  const panel = createPanelCall({
    getHostCapabilities: () => ({ serverResources: true, serverTools: true }), getHostContext: () => ({}),
    callServerTool: async request => old && request.arguments.pauseQueue
      ? { isError: true, content: [{ type: 'text', text: '-32602 Unrecognized key: pauseQueue' }] } : client.callTool(request)
  });
  const queue = async (prompt, extra = {}) => (await panel('runs.enqueue', { sessionId, prompt, commandId: crypto.randomUUID(), ...extra })).queued;
  const ended = async r => t.waitFor(async () => assert.notEqual((await h.orch.db.call('getRun', { runId: r.runId })).status, 'running'), { timeout: 15_000 });
  const stop = async () => { const reply = await panel('runs.abort', { runId: run.runId }); await ended(run); return reply; };
  const ran = n => t.waitFor(() => assert.ok(h.runs.length >= n), { timeout: 15_000 });
  const items = async () => (await h.orch.getQueuedFollowUp({ sessionId })).queuedFollowUps;
  return { ...h, run, sessionId, panel, queue, stop, ran, call, items, ended };
}

async function view(t, h, { loseReply = false } = {}) {
  const { sessionId, orch, panel } = h;
  const store = createRpcStore({ transport(raw) {
    const { id, method, params } = JSON.parse(raw);
    (async () => {
      if (method === 'sessions.detail') return orch.getSessionDetail(params);
      if (method === 'sessions.list') return orch.db.call('listSessions', { ownerKey: 'codex' });
      const reply = await panel(method, params);
      if (method === 'runs.enqueue' && loseReply) { loseReply = false; throw Error('lost reply'); }
      return reply;
    })().then(reply => store.receive(id, reply), err => store.receive(id, { error: err.message, code: err.code }));
  } });
  t.after(() => store.dispose());
  const refresh = async () => { await store.refreshSessions(); await store.loadSessionDetail(sessionId); };
  await refresh();
  return { ui: workspace(store, sessionId, '', { embedded: true, web: true }), refresh, store };
}

test('taking back or resuming a queued follow-up leaves a version alone that was not on the screen', async t => {
  const h = await setup(t), { sessionId, queue, stop, orch, runs, items, panel } = h;
  const item = await queue('old');
  const { ui } = await view(t, h);
  await orch.updateQueuedFollowUp({ sessionId, itemId: item.itemId, expectedRevision: item.revision, prompt: 'NEW user edit' });
  await ui.find('queue-withdraw').onClick();
  assert.deepEqual((await items()).map(q => q.text), ['NEW user edit']);
  assert.equal(ui.input().value, '', 'the old text does not come back as if it had been taken back');
  await stop();
  await assert.rejects(panel('runs.queue.retry', { sessionId, itemId: item.itemId, expectedRevision: item.revision }));
  await delay(150);
  assert.equal(runs.length, 1);
  assert.equal((await items())[0].error.code, 'stopped-by-user');
  // The version on the screen can be taken back.
  const [now] = await items();
  assert.equal((await panel('runs.queue.cancel', { sessionId, itemId: now.itemId, expectedRevision: now.revision })).cancelled, true);
});

test('a follow-up without a permission keeps the one its author saw, not the one a queued item will raise', async t => {
  const h = await setup(t), { call, sessionId, run, runs, ran } = h;
  await call('subagent_run', { sessionId, operation: 'enqueue', permission: 'workspace-exec', prompt: 'first' });
  const { ui } = await view(t, h);
  await ui.send('second');
  run.finish({ status: 'completed' });
  await ran(2);
  runs[1].finish({ status: 'completed' });
  await ran(3);
  assert.deepEqual(runs.map(r => [r.prompt, r.permission]), [['initial', 'read-only'], ['first', 'workspace-exec'], ['second', 'read-only']]);
});

test('sending the same text again after a lost reply never sends it twice', async t => {
  const h = await setup(t), { run, runs, ran, ended } = h;
  const { ui, refresh } = await view(t, h, { loseReply: true });
  await ui.send('once');
  assert.equal(ui.input().value, 'once', 'an unconfirmed message stays in the box');
  run.finish({ status: 'completed' });
  await ran(2);
  runs[1].finish({ status: 'completed' });
  await ended(runs[1]);
  await refresh();
  ui.input().onKeyDown({ key: 'Enter', preventDefault() {} });
  await until(() => ui.input().value === '', 'the receipt clears the box');
  await delay(150);
  assert.deepEqual(runs.map(r => r.prompt), ['initial', 'once']);
});

test('a message that is still queued when its reply is asked for again is not sent twice either', async t => {
  const h = await setup(t), { run, runs, ran, items, queue, orch } = h;
  await queue('ahead');
  const { ui, refresh } = await view(t, h, { loseReply: true });
  await ui.send('once');
  run.finish({ status: 'completed' });
  await ran(2);
  await orch.runPromises.get(run.runId);
  await refresh();
  ui.input().onKeyDown({ key: 'Enter', preventDefault() {} });
  await until(() => ui.input().value === '', 'the receipt clears the box');
  assert.deepEqual((await items()).map(item => item.text), ['once']);
  runs[1].finish({ status: 'completed' });
  await ran(3);
  assert.deepEqual(runs.map(r => r.prompt), ['initial', 'ahead', 'once']);
});

test('taking back a message that was edited elsewhere after a lost reply returns the edited text', async t => {
  const h = await setup(t), { orch, sessionId, items } = h;
  const { ui, refresh } = await view(t, h, { loseReply: true });
  await ui.send('old');
  const [item] = await items();
  await orch.updateQueuedFollowUp({ sessionId, itemId: item.itemId, expectedRevision: item.revision, prompt: 'new edit' });
  await ui.send('old');
  await refresh();
  await ui.find('queue-withdraw').onClick();
  assert.equal(ui.input().value, 'new edit');
});

test('a follow-up from the panel keeps the permission shown there, whatever another run did meanwhile', async t => {
  const h = await setup(t), { call, sessionId, runs, ran, stop, items, panel } = h;
  const { ui } = await view(t, h);
  await ui.send('read task');
  await stop();
  const [item] = await items();
  await call('subagent_run', { sessionId, prompt: 'other', permission: 'workspace-exec' });
  await ran(2);
  runs[1].finish({ status: 'completed' });
  await h.ended(runs[1]);
  await panel('runs.queue.retry', { sessionId, itemId: item.itemId, expectedRevision: item.revision });
  await ran(3);
  assert.deepEqual([runs[2].prompt, runs[2].permission], ['read task', 'read-only']);
});

test('and that is the permission of the run going on, also while the page still shows the one before it', async t => {
  const h = await fixture(t), call = rpc(h.daemon, 'codex');
  const run = await h.start({ permission: 'workspace-exec' }, call), { sessionId } = run;
  const sent = [];
  const panel = async (method, params) => { sent.push([method, params]); return { queued: { itemId: 'i', revision: 'r' } }; };
  const { ui, store } = await view(t, { ...h, sessionId, panel });
  run.finish({ status: 'completed' });
  await h.orch.runPromises.get(run.runId);
  await call('subagent_run', { sessionId, prompt: 'restricted', permission: 'read-only' });
  await until(() => h.runs.length === 2);
  await store.refreshSessions();
  assert.equal(ui.find('perm-trigger').children[1].props.children, '只读');
  await ui.send('follow');
  assert.equal(sent.find(([method]) => method === 'runs.enqueue')[1].permission, 'read-only');
});

test('an agent that lowered the permission of its queue does not get it back by leaving it out', async t => {
  const { call, start, runs } = await fixture(t);
  const run = await start({ permission: 'workspace-exec' });
  for (const more of [{ prompt: 'lower', permission: 'read-only' }, { prompt: 'inherit' }]) {
    await call('subagent_run', { sessionId: run.sessionId, operation: 'enqueue', ...more });
  }
  for (const n of [1, 2]) {
    runs[n - 1].finish({ status: 'completed' });
    await until(() => runs.length > n);
  }
  assert.deepEqual(runs.map(r => r.permission), ['workspace-exec', 'read-only', 'read-only']);
});

test('stopping holds what is queued although the first write of the pause fails, also over a restart', async t => {
  const h = await setup(t), { orch, queue, stop, runs, items, ran, panel, sessionId } = h;
  const { itemId } = await queue('held');
  const db = orch.db, call = db.call.bind(db);
  db.call = async (method, params) => { if (method === 'pauseFollowUpsOnStop') throw Error('temporary write failure'); return call(method, params); };
  await stop();
  db.call = call;
  // On disk already, so nothing that is only in memory has to survive.
  const [held] = await items();
  assert.equal(held.error?.code, 'stopped-by-user', 'written together with the end of the run');
  await orch.reconcileOrphans();
  await delay(200);
  assert.equal(runs.length, 1);
  // Continuing it is enough, and what comes later is not held by the old stop.
  await panel('runs.queue.retry', { sessionId, itemId, expectedRevision: held.revision });
  await ran(2);
  await queue('later');
  runs[1].finish({ status: 'completed' });
  await ran(3);
  assert.deepEqual(runs.map(r => r.prompt), ['initial', 'held', 'later']);
});

test('a queue continued while the stopped run is still ending goes on', async t => {
  const h = await setup(t), { orch, queue, run, runs, items, ran, panel, sessionId } = h;
  const { itemId } = await queue('held');
  const ending = Promise.withResolvers(), release = Promise.withResolvers();
  const execute = orch._requestCancellation.bind(orch);
  orch._requestCancellation = async (...args) => { ending.resolve(); await release.promise; return execute(...args); };
  const stopping = panel('runs.abort', { runId: run.runId });
  await ending.promise;
  const [held] = await items();
  assert.equal(held.error.code, 'stopped-by-user');
  await panel('runs.queue.retry', { sessionId, itemId, expectedRevision: held.revision });
  release.resolve();
  await stopping;
  await ran(2);
  assert.equal(runs[1].prompt, 'held');
});

test('nor does it get paused again when the run ends in the middle of continuing', async t => {
  const { orch, queue, run, runs, ran, panel, sessionId } = await setup(t);
  const { itemId, revision } = await queue('held');
  run.registerAbortHandler(async () => ({ status: 'interrupted' }));
  await panel('runs.abort', { runId: run.runId });
  await orch.eventBus.flush(); // so that the end is written right behind the click
  const continued = orch.retryQueuedFollowUp({ sessionId, itemId, expectedRevision: revision });
  run.finish({ status: 'interrupted' });
  await continued;
  await ran(2);
  assert.equal(runs[1].prompt, 'held');
});

test('a follow-up still on its way when the user stops does not start afterwards', async t => {
  const h = await setup(t), { orch, stop, runs, items } = h;
  const { ui } = await view(t, h);
  const db = orch.db, call = db.call.bind(db), arrived = Promise.withResolvers(), release = Promise.withResolvers();
  db.call = async (method, params) => { if (method === 'getQueuedCommand') { arrived.resolve(); await release.promise; } return call(method, params); };
  const sending = ui.send('delayed');
  await arrived.promise;
  await stop();
  release.resolve();
  await sending;
  await delay(200);
  assert.equal(runs.length, 1);
  assert.deepEqual(await items(), []);
  assert.equal(ui.input().value, 'delayed', 'the text is not lost');
  // Sending it again is a decision of its own.
  await ui.send('delayed');
  await h.ran(2);
  assert.equal(runs[1].prompt, 'delayed');
});

test('behind an older tool server a stop says that the queue could not be paused', async t => {
  const { queue, stop } = await setup(t, true);
  await queue('goes on');
  assert.equal((await stop()).queueNotPaused, true);
});

test('and it says so too when the page has not heard of the queued one yet', async t => {
  const h = await setup(t, true), { ui } = await view(t, h);
  await h.queue('not on screen');
  ui.find('composer-stop').onClick();
  ui.find('composer-stop').onClick();
  await until(() => ui.all(node => node.props.role === 'alert').some(node => JSON.stringify(node.props.children).includes('旧版 Tensa')));
});

test('taking a follow-up back returns what was typed, not the redacted copy', async t => {
  const h = await setup(t), { items } = h;
  const { ui, refresh } = await view(t, h);
  const text = 'fixture Bearer abcdefghijklmnopqrstuvwxyz';
  await ui.send(text);
  await refresh();
  assert.match((await items())[0].text, /<redacted>/);
  await ui.find('queue-withdraw').onClick();
  assert.equal(ui.input().value, text);
});

test('after a switch of account the default backend is used again at once', async t => {
  const { orch, start } = await fixture(t);
  const name = 'gemini-desktop', settings = orch.settingsStore;
  settings.update({ global: { defaultBackend: name } }, settings.get().version);
  orch.backends[name] = orch.backends.codex;
  let slot = 'a'.repeat(16);
  orch.geminiAccount = { read: () => ({ state: 'known', fp: slot }) };
  orch.checkBackendAccount(name);
  orch.quotaGuard.recordHit(name, { isQuota: true, resetAtMs: Date.now() + 3_600_000 }, { accountFp: slot });
  orch.probeCache = { ts: Date.now(), value: { codex: { available: true }, [name]: { available: true } } };
  slot = 'b'.repeat(16);
  const run = await start({ backend: undefined });
  assert.equal((await orch.db.call('getSession', { sessionId: run.sessionId })).backend, name);
  // And back: the paused account must not cost a failed dispatch first.
  slot = 'a'.repeat(16);
  const other = await start({ backend: undefined });
  assert.equal((await orch.db.call('getSession', { sessionId: other.sessionId })).backend, 'codex');
});

test('new models of Antigravity CLI show up also when they come with the very first list', async t => {
  let read = 0;
  const store = createRpcStore({ transport(raw) {
    const { id, method } = JSON.parse(raw);
    const models = name => ({ agy: [{ id: name, efforts: [] }] });
    const reply = method === 'settings.get' ? { settings: {}, modelCatalog: models(++read === 1 ? 'old' : 'new') } : { sessions: [], modelCatalog: models('new') };
    queueMicrotask(() => store.receive(id, reply));
  } });
  t.after(() => store.dispose());
  await store.loadSettings();
  await store.refreshSessions();
  await until(() => store.state.modelCatalog.agy[0].id === 'new');
  await store.refreshSessions();
  assert.equal(read, 2, 'and then it is left alone');
});

test('the account file may hold numbers of any size', () => {
  const slot = Buffer.from('user2');
  const tagged = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), body]);
  const negative = Buffer.from([0x08, ...Array(9).fill(0xff), 0x01]); // field 1, a negative int64 of ten bytes
  const plain = [...Array(16).keys()].map(field => tagged((field + 1) << 3 | 2, slot)).find(bytes => activeSlot(bytes) === 'user2');
  assert.ok(plain, 'one top-level text field names the slot');
  assert.equal(activeSlot(Buffer.concat([negative, plain])), 'user2');
});

test('an open session that stopped doing anything gets quiet although the page keeps asking', async t => {
  const at = Date.now() - 6 * 60_000;
  const events = [{ itemId: 'tool', seq: 1, updatedSeq: 1, type: 'tool_call', status: 'running', payload: {}, createdAt: at, updatedAt: at }];
  let asked = 0;
  const store = createRpcStore({ transport(raw) {
    const { id, method, params } = JSON.parse(raw);
    if (method === 'runs.events') asked += 1;
    queueMicrotask(() => store.receive(id, { events: method === 'runs.events' && !params.sinceSeq ? events : [] }));
  } });
  t.after(() => store.dispose());
  await store.loadRunEvents('r');
  await store.syncRunEvents('r');
  await store.syncRunEvents('r');
  assert.equal(asked, 3);
  assert.ok(store.liveIdleMs('r') >= 6 * 60_000);
  assert.ok(sessionIdleMs({ latestRunId: 'r', latestEventAt: at }, store) >= 6 * 60_000);
});

test('changes that overlap with the user\'s own unsaved ones do not pretend that the agent will merge them', () => {
  const state = extra => ownedWorktreeState({ owner: 'Claude', status: 'active', files: 2, ...extra });
  assert.equal(state({}).label, '等 Claude 合并');
  assert.equal(state({ overlap: true }).kind, 'overlap');
  assert.equal(state({ overlap: true, conflict: true }).kind, 'conflict');
});
