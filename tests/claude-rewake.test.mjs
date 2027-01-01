import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { runClaudeRewake } from '../src/cli/claude-hook.mjs';
import { hookStatus, mergeClaudeHooks, removeRewake, validateIntegrations } from '../src/cli/integrations.mjs';
import { createClaudeNotifications, wakeAt } from '../src/core/claude-notifications.mjs';
import { dispatchFollowUp, enqueue, _dispatchFollowUp, _scheduleFollowUp } from '../src/core/orchestrator-steer.mjs';
import { hostResult } from '../src/core/host-scope.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

const timing = { settleMs: 20, batchMs: 200, quotaMs: 120, recheckMs: 1000 };
const until = async (ready, ms = 1500) => { const end = Date.now() + ms; while (!ready() && Date.now() < end) await new Promise(r => setTimeout(r, 5)); assert.ok(ready()); };

async function fixture(t, now = Date.now) {
  const root = mkdtempSync(join(tmpdir(), 'tensa-rewake-'));
  const paths = getDataPaths(root);
  for (const dir of [paths.stateDir, paths.runtimeDir]) mkdirSync(dir, { recursive: true });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const sql = new DatabaseSync(paths.stateDb);
  t.after(async () => { sql.close(); await db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  for (const conv of ['a', 'b']) sql.prepare(`INSERT INTO sessions(session_id,owner_key,conversation_id,backend,cwd,effective_cwd,
    permission,start_fingerprint_json,created_at,updated_at) VALUES(?,'claude',?,'codex','/x','/x','read-only','{}',1,1)`).run('s' + conv, conv);
  let turn = 0;
  const run = (id, status, conv = 'a', endedAt = Date.now()) => sql.prepare(`INSERT INTO runs(run_id,session_id,turn,backend,status,permission,created_at,ended_at,final_text)
    VALUES(?,?,?,'codex',?,'read-only',1,?,'')`).run(id, 's' + conv, ++turn, status, status === 'running' || status === 'queued' ? null : endedAt);
  const manifest = join(paths.stateDir, 'install-integrations-v1.json');
  const install = since => writeFileSync(manifest, JSON.stringify({ version: 1, claudeRewake: { since } }));
  const settingsPath = join(root, 'settings.json');
  const configure = extra => writeFileSync(settingsPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'TENSA_CLAUDE_REWAKE=1 x', asyncRewake: true }] }] }, ...extra }));
  configure();
  install(now() - 1000);
  const switching = new Set();
  const open = () => createClaudeNotifications({ paths, db, timing, settingsPath, now, isAwaitingSwitch: id => switching.has(id) });
  const store = open();
  const finish = async (id, status = 'completed') => {
    sql.prepare('UPDATE runs SET status=?, ended_at=? WHERE run_id=?').run(status, now(), id);
    await store.onTerminal(id);
  };
  return { paths, db, sql, run, finish, store, open, install, manifest, configure, switching };
}
const wait = store => store.waitClaim({ conversationId: 'a' });
const ids = lease => [...lease.summary.matchAll(/^(r\d+) /gm)].map(m => m[1]);

test('a hint counts only the runs it names as told', async t => {
  const { run, store } = await fixture(t);
  for (let i = 1; i <= 5; i++) run('r' + i, 'completed', 'a', Date.now() - i);
  const told = [];
  for (const expected of [3, 2]) {
    const lease = await store.claim({ conversationId: 'a' });
    told.push(...ids(lease));
    assert.equal(ids(lease).length, expected);
    await store.ack({ conversationId: 'a', leaseId: lease.leaseId });
  }
  assert.equal(new Set(told).size, 5);
  assert.equal(await store.claim({ conversationId: 'a' }), null);
});

test('ten runs that finish together wake once with all of them', async t => {
  const { run, finish, store } = await fixture(t);
  for (let i = 1; i <= 10; i++) run('r' + i, i % 2 ? 'running' : 'queued');
  const waiting = wait(store);
  await Promise.all(Array.from({ length: 10 }, (_, i) => finish('r' + (i + 1))));
  const lease = await waiting;
  assert.equal(ids(lease).length, 10);
  assert.doesNotMatch(lease.summary, /还有/);
  assert.ok((await store.ack({ conversationId: 'a', leaseId: lease.leaseId })).acked);
  assert.equal(await wait(store), null, 'nothing is left to wait for');
});

test('a finished run waits a while for the others, a failed one does not', async t => {
  const { run, finish, store } = await fixture(t);
  run('r1', 'running'); run('r2', 'running'); run('r3', 'running');
  let start = Date.now(), waiting = wait(store);
  await finish('r1');
  let lease = await waiting;
  assert.ok(Date.now() - start >= timing.batchMs - 5);
  assert.deepEqual(ids(lease), ['r1']);
  assert.match(lease.summary, /还有 2 个在运行/);
  await store.ack({ conversationId: 'a', leaseId: lease.leaseId });
  start = Date.now(); waiting = wait(store);
  await finish('r2', 'failed');
  lease = await waiting;
  assert.ok(Date.now() - start < timing.batchMs);
  assert.deepEqual(ids(lease), ['r2']);
  const now = 1000, row = (status, endedAt) => ({ status, endedAt });
  assert.equal(wakeAt([row('paused_quota', now)], 0, timing), now + timing.quotaMs);
  assert.equal(wakeAt([row('completed', now), row('completed', now + 5)], 0, timing), now + 5 + timing.settleMs);
});

test('results taken early, retried after a quota pause, older than the hook or of another conversation wake nobody', async t => {
  const { run, finish, store, sql } = await fixture(t);
  run('old', 'completed', 'a', Date.now() - 5000);
  run('r1', 'running'); run('r9', 'completed', 'b');
  let waiting = wait(store);
  await Promise.all([finish('r1'), store.markRetrieved(['r1'])]);
  assert.equal(await waiting, null);
  run('r2', 'paused_quota', 'a', Date.now() - 500);
  run('r3', 'running');
  sql.exec(`INSERT INTO quota_retry_receipts VALUES('r2','sa','r3','sa','d',1)`);
  waiting = wait(store);
  await finish('r3');
  assert.deepEqual(ids(await waiting), ['r3']);
  // The main agent itself went on in the same session, without the button that leaves a receipt.
  run('r4', 'paused_quota', 'a', Date.now() - 500);
  run('r5', 'running');
  waiting = wait(store);
  await finish('r5');
  assert.deepEqual(ids(await waiting), ['r3', 'r5']);
});

test('a held run counts as running until it is released', async t => {
  const { run, sql, store } = await fixture(t);
  run('r1', 'completed');
  sql.exec("INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES('sa','r1',1,1)");
  let settled = false;
  const waiting = wait(store).then(lease => { settled = true; return lease; });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(settled, false);
  sql.exec('DELETE FROM session_wake_holds');
  await store.onTerminal('r1');
  assert.deepEqual(ids(await waiting), ['r1']);
});

test('a newer wait replaces the older one, a lease in delivery blocks both, and removal of the hook ends the wait', async t => {
  const { run, finish, store, manifest } = await fixture(t);
  run('r1', 'running');
  const first = wait(store), second = wait(store);
  assert.equal(await first, null);
  await finish('r1');
  const lease = await second;
  let settled = false;
  const third = wait(store).then(result => { settled = true; return result; });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(settled, false, 'the first delivery is not confirmed yet');
  await store.ack({ conversationId: 'a', leaseId: lease.leaseId });
  assert.equal(await third, null);
  run('r2', 'running');
  const last = wait(store);
  rmSync(manifest);
  await finish('r2');
  assert.equal(await last, null);
  assert.equal(await wait(store), null);
});

test('a run the conversation cancels itself stays quiet, one that had finished before does not', async t => {
  const { run, finish, store } = await fixture(t);
  run('r1', 'running'); run('r2', 'completed'); run('r3', 'running');
  await store.abort('r1', async () => ({ status: 'cancelling' }));
  await store.abort('r2', async () => ({ status: 'completed', alreadyTerminal: true }));
  await assert.rejects(store.abort('r3', async () => { throw Error('no'); }));
  const waiting = wait(store);
  await finish('r1', 'interrupted');
  await finish('r3', 'interrupted');
  assert.deepEqual(ids(await waiting).toSorted(), ['r2', 'r3']);
});

test('a quota pause keeps its grace period while others are told', async t => {
  // Keep SQLite and scheduler delays out of the gap between the two deadlines.
  const ended = Date.now();
  let clock = ended;
  const { run, finish, store } = await fixture(t, () => clock);
  run('r1', 'running'); run('r2', 'running');
  await finish('r2', 'paused_quota');
  const waiting = wait(store);
  await finish('r1');
  clock = ended + timing.quotaMs - 1;
  store.lookAgain();
  const lease = await waiting;
  assert.deepEqual(ids(lease), ['r1']);
  await store.ack({ conversationId: 'a', leaseId: lease.leaseId });
  clock++;
  assert.deepEqual(ids(await wait(store)), ['r2']);
});

test('a task that waits for another account wakes nobody until the wait is over', async t => {
  const { run, store, switching } = await fixture(t);
  run('r1', 'paused_quota', 'a', Date.now() - 500);
  switching.add('r1');
  let settled = false;
  const waiting = wait(store).then(lease => { settled = true; return lease; });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(settled, false);
  switching.clear();
  store.lookAgain();
  assert.deepEqual(ids(await waiting), ['r1']);
});

test('a dropped connection ends the wait without a lease', async t => {
  const { run, finish, store } = await fixture(t);
  run('r1', 'running');
  let gone = false;
  const waiting = store.waitClaim({ conversationId: 'a' }, () => gone);
  await new Promise(r => setTimeout(r, 20));
  gone = true;
  store.lookAgain();
  assert.equal(await waiting, null);
  await finish('r1');
  assert.deepEqual(ids(await wait(store)), ['r1']);
});

test('only a session that stays open and has the hook is told to end its turn', async t => {
  const { store, open, install, run, configure } = await fixture(t);
  install(1000);
  const context = { conversationId: 'a', entrypoint: 'claude-desktop', startedAt: 2000 };
  assert.equal(await store.canWake(context), true);
  assert.equal(await store.canWake({ ...context, entrypoint: 'sdk-cli' }), false);
  assert.equal(await store.canWake({ ...context, startedAt: 500 }), false);
  run('r1', 'running'); run('r2', 'running', 'b');
  assert.equal(await store.canWake(context, { runIds: ['r1'] }), true);
  assert.equal(await store.canWake(context, { runIds: ['r1', 'r2'] }), false, 'r2 reports to its own conversation');
  assert.deepEqual([await store.canWake(context, { sessionId: 'sa' }), await store.canWake(context, { sessionId: 'sb' })], [true, false]);
  configure({ hooks: {} });
  assert.equal(await store.canWake(context, { runIds: ['r1'] }), false, 'somebody took the hook out by hand');
  configure({ disableAllHooks: true });
  assert.equal(await store.canWake(context, { runIds: ['r1'] }), false);
  configure();
  let gone = false;
  const waiting = store.waitClaim({ conversationId: 'a' }, () => gone);
  gone = true; store.lookAgain(); await waiting;
  assert.equal(await store.canWake({ ...context, startedAt: 500 }), true, 'it has waited before');
  assert.equal(await open().canWake({ ...context, startedAt: 500 }), true, 'also after the service restarted');
  const peer = { hostKind: 'claude', ownerKey: 'claude' };
  const armed = (method, result, can = true) => hostResult(peer, method, result, {}, can).wakeArmed;
  assert.equal(armed('subagent_run', { status: 'queued' }), true);
  assert.equal(armed('subagent_run', { status: 'queued' }, false), false);
  assert.equal(armed('subagent_run', { status: 'completed', waitResult: { stillRunning: [] } }), false);
  assert.equal(armed('subagent_wait', { stillRunning: ['r'] }), true);
  assert.equal(armed('subagent_wait', { stillRunning: [] }), false);
});

test('the hook wakes with exit code 2, survives a restart and otherwise stays silent', async () => {
  const event = { session_id: 'a', hook_event_name: 'Stop', stop_hook_active: true };
  const lost = Object.assign(Error(), { code: 'daemon-stopping' });
  const play = async (steps, input = event, env = {}) => {
    const calls = [], out = [];
    let clock = 0;
    const code = await runClaudeRewake(input, { env, paths: {}, now: () => clock, output: text => out.push(text),
      pause: async ms => { if (ms === 1000) clock += 1000; else await new Promise(() => {}); },
      createClient: () => ({ close() {}, async connect() {
        const step = steps[Math.min(calls.length, steps.length - 1)];
        calls.push(step);
        if (step === 'denied') throw Object.assign(Error(), { code: 'peer-denied' });
        if (step === 'down') throw Object.assign(Error(), { code: 'daemon-unavailable' });
        return { capabilities: { claudeRewakeV1: step !== 'old' } };
      }, async request(method) {
        if (method === 'notifications.ack') return {};
        const step = calls.at(-1);
        if (step === 'stop') throw lost;
        return step === 'lease' ? { leaseId: 'l', summary: 'done' } : null;
      } }) });
    return { code, out, calls };
  };
  assert.deepEqual(await play(['lease']), { code: 2, out: ['done\n'], calls: ['lease'] });
  assert.equal((await play(['stop', 'down', 'down', 'lease'])).code, 2);
  assert.equal((await play(['down', 'lease'])).code, 2);
  assert.deepEqual(await play(['down']), { code: 0, out: [], calls: Array(10).fill('down') });
  for (const steps of [['old'], ['nothing'], ['denied']]) assert.deepEqual(await play(steps), { code: 0, out: [], calls: steps });
  for (const steps of [['stop', 'down'], ['stop']]) {
    const offline = await play(steps);
    assert.equal(offline.code, 0);
    assert.ok(offline.calls.length > 100 && offline.calls.length < 130, 'long enough for an upgrade, but not forever');
  }
  assert.equal((await play(['lease'], { ...event, agent_id: 'x' })).calls.length, 0);
  assert.equal((await play(['lease'], { ...event, hook_event_name: 'UserPromptSubmit' })).calls.length, 0);
  assert.equal((await play(['lease'], event, { TENSA_SUBAGENT_DEPTH: '1' })).calls.length, 0);
});

test('the hook that wakes is recorded apart, so older versions neither reject nor misread it', () => {
  const command = "TENSA_MANAGED_HOOK=1 '/n/node' '/h/current/dist/claude-hook.mjs'";
  const mine = { type: 'command', command: 'mine' };
  const doc = { hooks: { Stop: [{ hooks: [mine] }] } };
  const first = mergeClaudeHooks(doc, { command, wakes: true, now: () => 5 });
  assert.equal(first.settings.hooks.Stop.length, 2);
  assert.deepEqual(first.settings.hooks.Stop[1].hooks[0], { type: 'command', command: 'TENSA_CLAUDE_REWAKE=1 ' + command, asyncRewake: true, timeout: 604800 });
  assert.equal(Object.hasOwn(first.state.instances, 'Stop'), false);
  validateIntegrations({ version: 1, claudeHook: first.state, claudeRewake: first.rewake });
  const again = mergeClaudeHooks(first.settings, { prior: first.state, priorRewake: first.rewake, command, wakes: true, now: () => 9 });
  assert.deepEqual(again.settings, first.settings);
  assert.equal(again.rewake.since, 5);
  assert.deepEqual(removeRewake(structuredClone(first.settings), first.rewake).hooks.Stop, [{ hooks: [mine] }]);
  const manifest = first.state, wakes = settings => hookStatus(settings, manifest, first.rewake).wakes;
  assert.deepEqual([wakes(first.settings), wakes({ ...first.settings, disableAllHooks: true })], [true, false]);
  const edited = structuredClone(first.settings);
  edited.hooks.Stop[1].hooks[0].timeout = 60;
  edited.hooks.Stop.push({ hooks: [{ type: 'command', command: 'later' }] });
  const kept = mergeClaudeHooks(edited, { prior: first.state, priorRewake: first.rewake, command, wakes: true }).settings.hooks.Stop;
  assert.deepEqual(kept.map(g => g.hooks.length), [1, 1, 1]);
  assert.equal(kept[1].hooks[0].timeout, 604800, 'renewed in its place, not added twice');
  assert.deepEqual(removeRewake(edited, first.rewake).hooks.Stop.map(g => g.hooks[0].command), ['mine', 'later']);
  const alone = mergeClaudeHooks({}, { command, wakes: true });
  delete alone.settings.hooks.UserPromptSubmit;
  assert.deepEqual(removeRewake(alone.settings, alone.rewake, alone.state), {});
  const removed = mergeClaudeHooks(first.settings, { prior: first.state, priorRewake: first.rewake, command, remove: true });
  assert.deepEqual(removed.settings, doc);
  assert.equal(removed.rewake, null);
});

test('a long last answer does not silence the hook', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tensa-rewake-long-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await build({ entryPoints: ['src/cli/claude-hook.mjs'], outfile: join(root, 'claude-hook.mjs'), format: 'esm', platform: 'node', bundle: true, target: 'node24' });
  const preload = "import net from 'node:net'; net.createConnection = path => { console.log('connecting'); throw Error(); };";
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), join(root, 'claude-hook.mjs')], {
    env: { TENSA_DATA_DIR: root, TENSA_CLAUDE_REWAKE: '1' }, encoding: 'utf8', timeout: 5000,
    input: JSON.stringify({ session_id: 'a', hook_event_name: 'Stop', last_assistant_message: '长'.repeat(60000) })
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /connecting/);
});

test('a queued receipt promises a wake-up only while the item can still start', async t => {
  const { db } = await fixture(t);
  const orch = queueOrchestrator(db);
  const request = { operation: 'enqueue', sessionId: 'sa', idempotencyKey: 'key', prompt: 'private' };
  const send = async () => hostResult({ hostKind: 'claude' }, 'subagent_run', await dispatchFollowUp(orch, request), request, true);
  const first = await send();
  assert.equal(first.wakeArmed, true, 'the hook follows a queued item');
  await _dispatchFollowUp(orch, 'sa');
  const paused = await send();
  assert.ok(paused.queued.deduplicated);
  assert.equal(paused.wakeArmed, false);
  assert.equal(paused.wakeFallbackReason, 'backend-quota-cooldown');
  assert.doesNotMatch(JSON.stringify(paused), /private/);
});

function queueOrchestrator(db, store) {
  const orch = {
    db, enqueue: args => enqueue(orch, args), _reserve: async () => () => {}, reserveCodexThread: async () => () => {},
    _scheduleFollowUp() {}, _releaseWakeTransfer() {}, eventBus: { notifyFollowUpChange: () => store?.lookAgain() },
    async _runRequest() { throw Object.assign(Error('private'), { code: 'backend-quota-cooldown' }); }
  };
  return orch;
}

test('replaying a queued request after archive no longer promises a wake-up', async t => {
  const { db, store } = await fixture(t);
  const orch = queueOrchestrator(db);
  const request = { operation: 'enqueue', sessionId: 'sa', idempotencyKey: 'key', prompt: 'follow' };
  const caller = { conversationId: 'a', entrypoint: 'claude-desktop', startedAt: Date.now() };
  const send = async () => {
    const result = await dispatchFollowUp(orch, request);
    return hostResult({ hostKind: 'claude' }, 'subagent_run', result, request, await store.canWake(caller, result));
  };
  assert.equal((await send()).wakeArmed, true);
  await db.call('setSessionArchived', { sessionId: 'sa', archived: true });
  const replay = await send();
  assert.equal(replay.queued.deduplicated, true);
  assert.equal(replay.wakeArmed, false);
  assert.equal(await wait(store), null);
});

for (const code of ['cwd-write-conflict', 'backend-quota-cooldown']) test(`${code} pauses the queue in order, wakes Claude once and never leaves it waiting`, { timeout: 30_000 }, async t => {
  const { db, store, run } = await fixture(t);
  const orch = queueOrchestrator(db, store);
  const { queued } = await orch.enqueue({ sessionId: 'sa', prompt: 'first', permission: 'workspace-exec' });
  await orch.enqueue({ sessionId: 'sa', prompt: 'second', permission: 'read-only' });
  const context = { conversationId: 'a', entrypoint: 'cli', startedAt: Date.now() };
  assert.equal(await store.canWake(context, { sessionId: 'sa' }), true);
  const attempts = [];
  Object.assign(orch, {
    activeSessionRuns: new Map(), startingSessionRuns: new Set(), worktreeOpsInFlight: new Set(), followUpDrains: new Map(),
    _scheduleFollowUp: id => _scheduleFollowUp(orch, id),
    _dispatchFollowUp: id => _dispatchFollowUp(orch, id),
    async _runRequest({ prompt }) { attempts.push(prompt); throw Object.assign(Error('busy'), { code }); }
  });
  orch._scheduleFollowUp('sa');
  await until(() => !orch.followUpDrains.size);
  assert.deepEqual(attempts, ['first'], 'the second may build on the first');
  const failure = await wait(store);
  assert.ok(failure.summary.includes(`queueItemId=${queued.item.itemId}`));
  await store.ack({ conversationId: 'a', leaseId: failure.leaseId });
  assert.equal(await wait(store), null, 'the item behind the paused one is not on its way');
  assert.equal(await store.canWake(context, { sessionId: 'sa' }), false);
  run('r9', 'running');
  assert.equal(await store.canWake(context, { sessionId: 'sa' }), true, 'an active run still reports');
});

test('Stop between enqueue and dispatch gets the launch failure once and never hangs on a paused queue', { timeout: 3000 }, async t => {
  const { db, store } = await fixture(t);
  const orch = queueOrchestrator(db, store);
  const { queued } = await orch.enqueue({ sessionId: 'sa', prompt: 'private' });
  const pending = wait(store);
  // The worker processes the first wait snapshot before this read.
  await db.call('getQueuedFollowUp', { sessionId: 'sa' });
  await _dispatchFollowUp(orch, 'sa');
  const lease = await pending;
  assert.match(lease.summary, /backend-quota-cooldown/);
  assert.ok(lease.summary.includes(queued.item.itemId));
  assert.match(lease.summary, /enqueue_resume/);
  assert.doesNotMatch(lease.summary, /private/);
  assert.equal(await store.waitClaim({ conversationId: 'b' }), null);
  await store.ack({ conversationId: 'a', leaseId: lease.leaseId });
  assert.equal(await wait(store), null);
});

test('an ordinary hint after a successful continuation skips the previous pause', async t => {
  const { run, store } = await fixture(t);
  run('r1', 'paused_quota', 'a', Date.now() - 500);
  run('r2', 'completed');
  const lease = await wait(store);
  assert.deepEqual(ids(lease), ['r2']);
  await store.ack({ conversationId: 'a', leaseId: lease.leaseId });
  assert.equal(await store.claim({ conversationId: 'a' }), null);
});

test('a waiting hook follows the item into a real run, and replay after retrieval stays quiet', { timeout: 3000 }, async t => {
  const { db, store, finish } = await fixture(t);
  const orch = queueOrchestrator(db, store);
  const request = { sessionId: 'sa', prompt: 'follow', commandId: 'key' };
  await orch.enqueue(request);
  const pending = wait(store);
  orch._runRequest = async (params, key, digest, queuedFollowUpRevision, queuedFollowUpItemId) => db.call('acceptRun', {
    session: { sessionId: params.sessionId, backend: 'codex', permission: 'read-only' },
    run: { runId: 'r1', promptFull: params.prompt, permission: 'read-only' },
    isResume: true, queuedFollowUpRevision, queuedFollowUpItemId
  });
  await _dispatchFollowUp(orch, 'sa');
  await finish('r1');
  const lease = await pending;
  assert.deepEqual(ids(lease), ['r1']);
  await store.ack({ conversationId: 'a', leaseId: lease.leaseId });
  const replay = await orch.enqueue(request);
  const context = { conversationId: 'a', entrypoint: 'cli', startedAt: Date.now() };
  assert.equal(await store.canWake(context, { runIds: [replay.runId] }), false);
  assert.equal(await wait(store), null);
});

test('a stopped queue does not keep Stop waiting or suggest resuming it', { timeout: 3000 }, async t => {
  const { db, store } = await fixture(t);
  await queueOrchestrator(db, store).enqueue({ sessionId: 'sa', prompt: 'do not send' });
  await db.call('pauseFollowUpsOnStop', { sessionId: 'sa' });
  assert.equal(await wait(store), null);
});
