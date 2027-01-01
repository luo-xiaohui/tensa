import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createProcessPatrol, patrolSeconds } from '../src/backends/gemini-desktop/process-patrol.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { GeminiThinkingPoller } from '../src/backends/gemini-desktop/thinking-stream.mjs';
import { createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';

function setup(t, { sec = 30, visit, selected = 'start', busy = () => false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const state = { sec, visits: [], looks: [] };
  const patrol = createProcessPatrol({
    interval: () => state.sec, isBusy: busy, selected: async () => typeof selected === 'function' ? selected() : selected,
    async visit(target, look) {
      state.visits.push([(Date.now() - 1_000_000) / 1000, target.convId]);
      if (target.from) state.from = target.from;
      const res = await visit?.(target) ?? { ok: true, navigated: true };
      if (res.ok) await look?.();
      return res;
    }
  });
  const task = (id, over = {}) => patrol.add(id, { busy: () => false, target: () => ({ convId: id }), look: async () => { state.looks.push(id); }, ...over });
  const advance = async sec => {
    for (let i = 0; i < sec; i++) {
      t.mock.timers.tick(1000);
      for (let k = 0; k < 12; k++) await flush();
    }
  };
  // The way back to what was open is not one of the visits.
  return { ...state, state, patrol, task, advance, ids: () => state.visits.map(v => v[1]).filter(id => id !== 'start') };
}

test('every running conversation is read once per interval, only when there are several', async t => {
  const fx = setup(t);
  fx.task('a');
  await fx.advance(90);
  assert.deepEqual(fx.visits, [], 'a single task is on screen anyway');
  fx.task('b');
  fx.task('c');
  await fx.advance(4);
  assert.deepEqual(fx.ids(), ['a', 'b', 'c']);
  assert.deepEqual(fx.looks, ['a', 'b', 'c']);
  await fx.advance(25);
  assert.equal(fx.ids().length, 3);
  await fx.advance(8);
  assert.equal(fx.ids().length, 6);
  fx.patrol.remove('b');
  fx.patrol.remove('c');
  await fx.advance(90);
  assert.equal(fx.ids().length, 6);
});

test('a task being dispatched holds the round back, which follows as soon as that is done', async t => {
  const fx = setup(t);
  let dispatching = false;
  fx.task('a');
  fx.task('b');
  await fx.advance(28);
  assert.equal(fx.visits.length, 0);
  dispatching = true;
  fx.task('new', { busy: () => dispatching });
  await fx.advance(40);
  assert.equal(fx.visits.length, 0, 'due long ago, still waiting');
  dispatching = false;
  await fx.advance(3);
  assert.deepEqual(fx.ids(), ['a', 'b', 'new']);
});

test('a dispatch that starts in the middle stops the round, and the rest is read afterwards', async t => {
  let dispatching = false;
  const fx = setup(t, { visit: () => { dispatching = true; return { ok: true, navigated: true }; }, busy: () => dispatching });
  for (const id of ['a', 'b', 'c']) fx.task(id);
  await fx.advance(32);
  assert.deepEqual(fx.ids(), ['a']);
  await fx.advance(6);
  assert.deepEqual(fx.ids(), ['a']);
  dispatching = false;
  await fx.advance(10);
  assert.deepEqual(fx.ids(), ['a', 'b'], 'goes on where it stopped');
});

test('a taken lock, a waiting question or the user in Gemini ends the round, one missing conversation does not', async t => {
  for (const answer of [{ ok: false, skipped: true }, { ok: false, code: 'approval-pending' }, { ok: false, code: 'gemini-active-no-focus' }, { ok: false, code: 'draft-present' }]) {
    await t.test(answer.code || 'lock', async t => {
      const fx = setup(t, { visit: () => answer });
      fx.task('a');
      fx.task('b');
      await fx.advance(31);
      assert.deepEqual(fx.ids(), ['a']);
      assert.deepEqual(fx.looks, []);
    });
  }
  const fx = setup(t, { visit: ({ convId }) => convId === 'a' ? { ok: false, code: 'conversation-not-visible' } : { ok: true } });
  fx.task('a');
  fx.task('b');
  await fx.advance(31);
  assert.deepEqual(fx.ids(), ['a', 'b']);
});

test('what was open comes back, checked against the last conversation shown', async t => {
  for (const open of ['mine', 'a']) await t.test(open, async t => {
    const fx = setup(t, { selected: open });
    fx.task('a');
    fx.task('b');
    await fx.advance(31);
    assert.deepEqual(fx.ids(), ['a', 'b', open]);
    assert.equal(fx.state.from, 'b');
  });
  await t.test('unknown', async t => {
    const fx = setup(t, { selected: null });
    fx.task('a');
    fx.task('b');
    await fx.advance(60);
    assert.deepEqual(fx.visits, [], 'nothing is touched when it could not be put back');
  });
});

test('a question found on arrival is handed to its task', async t => {
  const fx = setup(t, { visit: () => ({ ok: false, code: 'approval-pending', own: true, navigated: true }) });
  const asked = [];
  fx.task('a', { attention: () => asked.push('a') });
  fx.task('b');
  await fx.advance(31);
  assert.deepEqual([asked, fx.ids(), fx.looks], [['a'], ['a'], []]);
});

test('a new task ends the visit in progress at once', async t => {
  let ended = 0;
  const fx = setup(t, { visit: ({ signal }) => new Promise(done => signal.addEventListener('abort', () => { ended++; done({ ok: false, skipped: true }); })) });
  fx.task('a');
  fx.task('b');
  await fx.advance(31);
  assert.equal(ended, 0);
  let dispatching = true;
  fx.task('new', { busy: () => dispatching });
  await flush();
  assert.equal(ended, 1);
  await fx.advance(20);
  assert.deepEqual(fx.ids(), ['a'], 'stays away until the new task is under way');
  dispatching = false;
  await fx.advance(3);
  assert.equal(fx.ids().length, 2);
  // Nobody interrupts this one, its own limit does.
  await fx.advance(7);
  assert.equal(ended, 2);
});

test('a conversation that never opens costs its own turn only', async t => {
  const fx = setup(t, { visit: ({ convId, signal }) => convId === 'a' ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) : undefined });
  fx.task('a');
  fx.task('b');
  await fx.advance(40);
  assert.deepEqual(fx.ids(), ['a', 'b']);
  assert.deepEqual(fx.looks, ['b']);
});

test('an unreadable window for one conversation does not keep the next from its turn', async t => {
  const fx = setup(t, { visit: ({ convId }) => convId === 'a' ? { ok: false, code: 'tree-incomplete' } : undefined });
  fx.task('a');
  fx.task('b');
  await fx.advance(31);
  assert.deepEqual(fx.looks, ['b']);
});

test('an interrupted reading is made up for, and what was open before still comes back', async t => {
  let cut = true;
  const fx = setup(t, { visit: ({ convId }) => {
    if (cut && convId === 'b') { cut = false; fx.patrol.interrupt(); }
    fx.state.open = convId;
    return { ok: true, navigated: true };
  }, selected: () => fx.state.open ?? 'mine' });
  fx.task('a');
  fx.task('b');
  await fx.advance(31);
  assert.deepEqual(fx.ids(), ['a', 'b']);
  await fx.advance(4);
  assert.deepEqual(fx.ids(), ['a', 'b', 'b', 'mine']);
});

test('delivered tasks are neither visited nor counted', async t => {
  const fx = setup(t);
  let done = false;
  fx.task('a');
  fx.task('b', { absent: () => done });
  done = true;
  await fx.advance(60);
  assert.deepEqual(fx.visits, []);
  fx.task('c');
  await fx.advance(4);
  assert.deepEqual(fx.ids(), ['a', 'c']);
});

test('switching it on or changing the interval applies to tasks already running', async t => {
  const fx = setup(t, { sec: 0 });
  fx.task('a');
  fx.task('b');
  await fx.advance(60);
  assert.equal(fx.ids().length, 0);
  fx.state.sec = 10;
  fx.patrol.refresh();
  await fx.advance(3);
  assert.equal(fx.ids().length, 2);
  await fx.advance(12);
  assert.equal(fx.ids().length, 4);
  fx.state.sec = 0;
  fx.patrol.refresh();
  await fx.advance(60);
  assert.equal(fx.ids().length, 4);
});

test('the setting is off by default and accepts 10 to 600 seconds', () => {
  const settings = createDefaultSettings(), gemini = settings.platforms['gemini-desktop'];
  assert.equal(patrolSeconds(settings), 0);
  gemini.processPatrol = true;
  assert.equal(patrolSeconds(settings), 30);
  for (const [sec, ok] of [[10, true], [600, true], [9, false], [601, false], [30.5, false], ['30', false]]) {
    gemini.processPatrolSec = sec;
    assert.equal(validateSettings(settings).ok, ok, String(sec));
  }
});

const APPROVAL = ['- [1] AXHeading (Mac Agent Host)', '- [2] AXButton (Allow once) [id=tab_stop_Allow_once]', '- [3] AXButton (Deny) [id=tab_stop_Deny]'].join('\n');
function realDriver(answer = () => ({})) {
  const runtime = new DesktopRuntime({ checkPreflight: async () => ({ ok: true }) });
  runtime.cachedWindow = { pid: 7, windowId: 9, title: 'Gemini' };
  const calls = [];
  const driver = createNativeDriver(runtime, { runHelper: async (command, args, options) => {
    calls.push([command, args]);
    return { ok: true, complete: true, md: '', navigated: true, selectedConvId: 'c1', ...await answer(command, args, options) };
  } });
  return { runtime, driver, calls, names: () => calls.map(c => c[0]) };
}

test('peeking never waits for the interface lock and keeps it while the steps are read', async () => {
  const { runtime, driver, calls, names } = realDriver();
  const release = Promise.withResolvers();
  const other = runtime.withGuiLock(() => release.promise);
  assert.deepEqual(await driver.peekConversation({ convId: 'c' }, () => assert.fail('must not read')), { ok: false, skipped: true });
  assert.equal(await driver.selectedConversation(), null);
  assert.deepEqual(names(), []);
  release.resolve();
  await other;
  let looked = 0;
  const seen = await driver.peekConversation({ convId: 'c' }, async () => {
    looked++;
    assert.equal((await runtime.tryWithGuiLock(() => {})).acquired, false);
  });
  assert.deepEqual([seen.ok, looked, names()], [true, 1, ['inspect']]);
  // The user may be reading the very conversation that is due.
  assert.deepEqual([calls[0][1].refuseWhenActive, calls[0][1].onlyWhenBackground], [true, true]);
  assert.equal(await driver.selectedConversation(), 'c1');
});

test('someone who needs the lock waits for the switch that has begun, not for the reading', async () => {
  const switched = Promise.withResolvers();
  const { runtime, driver, calls } = realDriver(async command => { if (command === 'inspect') await switched.promise; });
  const control = new AbortController();
  runtime.onGuiWaiter = () => control.abort();
  const peek = driver.peekConversation({ convId: 'c', signal: control.signal }, () => assert.fail('must not read'));
  await flush();
  let sent = false;
  const dispatch = runtime.withGuiLock(() => { sent = true; });
  await flush();
  assert.deepEqual([control.signal.aborted, sent], [true, false], 'the helper is never cut off in the middle of a switch');
  switched.resolve();
  assert.equal((await peek).ok, true);
  await dispatch;
  assert.deepEqual([sent, calls.length], [true, 1]);
});

test('someone waiting while the window is still being looked up is not kept for the switch as well', async () => {
  const { runtime, driver, names } = realDriver(command => command === 'discover' && { ok: true, discoveryComplete: true, apps: [{ pid: 7, windowCount: 1, windowsReadOk: true }],
    candidates: [{ pid: 7, windowId: 9, startUs: 5, title: 'Gemini', main: true, focused: true, hasSidebar: true, hasComposer: true, subrole: 'AXStandardWindow', width: 900, height: 800 }] });
  runtime.cachedWindow = null;
  const control = new AbortController();
  runtime.onGuiWaiter = () => control.abort();
  const peek = driver.peekConversation({ convId: 'c', signal: control.signal }, () => assert.fail('must not read')).catch(err => ({ ok: false, code: err.code }));
  await runtime.withGuiLock(() => {});
  assert.equal((await peek).ok, false);
  assert.ok(!names().includes('inspect'));
});

test('a reading in progress ends at once for someone who needs the lock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const regular = Promise.withResolvers();
  const poller = new GeminiThinkingPoller({
    shortTag: 'x-1', turn: 1, getPid: () => 1, getWindowId: () => 2, getConvId: () => 'c', canRead: () => true,
    reader: ({ runKey }) => runKey.endsWith(':look') ? { ok: true, matched: true, steps: [], autoExpanded: true } : regular.promise,
    onSnapshot: () => assert.fail('nothing was unfolded')
  });
  poller.start();
  await flush();
  // First while the regular read still waits for its turn, then in the pause after unfolding.
  // With mocked timers, look() can only settle without ticking if abort cancels it immediately.
  for (const settle of [() => {}, () => regular.resolve(null)]) {
    settle();
    await flush();
    const control = new AbortController(), looking = poller.look(control.signal);
    await flush();
    let settled = false;
    looking.then(() => { settled = true; });
    control.abort();
    await looking;
    assert.equal(settled, true);
  }
  poller.stop();
});

test('an open question stops the peek before anything is unfolded', async () => {
  for (const found of [{ approvalPending: true }, { md: APPROVAL }]) {
    const { driver } = realDriver(() => found);
    const seen = await driver.peekConversation({ convId: 'c' }, () => assert.fail('must not read'));
    assert.deepEqual([seen.ok, seen.code, seen.own], [false, 'approval-pending', true]);
    assert.equal(await driver.selectedConversation(), null);
  }
});

test('the way back is not taken when the user has opened something else', async () => {
  const { driver, names } = realDriver();
  assert.equal((await driver.peekConversation({ convId: 'mine', from: 'c9' })).code, 'conversation-changed');
  assert.deepEqual(names(), ['snapshot']);
  assert.equal((await driver.peekConversation({ convId: 'mine', from: 'c1' })).ok, true);
});

test('steps folded on arrival are unfolded and read a moment later', async () => {
  const asked = [], got = [];
  const poller = new GeminiThinkingPoller({
    shortTag: 'x-1', turn: 1, getPid: () => 1, getWindowId: () => 2, getConvId: () => 'c', canRead: () => true,
    async reader({ runKey, autoExpand, isFinal, backgroundOnly }) {
      if (!runKey.endsWith(':look')) return null;
      assert.deepEqual([isFinal, backgroundOnly], [undefined, true], 'a last read of another task goes first');
      asked.push(autoExpand);
      return { ok: true, matched: true, steps: asked.length < 3 ? [] : ['读完入口', '核对边界'], autoExpanded: asked.length === 1 };
    },
    onSnapshot: s => got.push(s.steps)
  });
  await poller.look();
  assert.deepEqual(asked, [], 'nothing before the task is being watched');
  poller.start();
  const looking = poller.look();
  await flush();
  assert.equal(poller.read(100, new AbortController().signal), undefined, 'no other read runs beside it');
  await looking;
  poller.stop();
  assert.deepEqual(asked, [true, false, false]);
  assert.deepEqual(got, [['读完入口', '核对边界']]);
});

test('real tasks: nothing is switched while one is being sent, afterwards each gets its own steps', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const advance = async sec => {
    for (let i = 0; i < sec; i++) {
      t.mock.timers.tick(1000);
      for (let k = 0; k < 12; k++) await flush();
    }
  };
  const root = mkdtempSync(join(tmpdir(), 'gemini-patrol-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sending = Promise.withResolvers(), arrived = Promise.withResolvers();
  const log = [], outboxes = new Map(), events = { a: [], b: [] };
  let onScreen = 'conv-b';
  const settings = createDefaultSettings();
  Object.assign(settings.platforms['gemini-desktop'], { processPatrol: true, processPatrolSec: 10, maxConcurrent: 4 });
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), isScreenLocked: async () => false, notify() {},
    async thinkingReader({ convId, runKey }) {
      return runKey.endsWith(':look') && convId === onScreen ? { ok: true, matched: true, expanded: true, steps: ['步骤 ' + convId] } : null;
    },
    driver: {
      async dispatchNewTask({ text }) {
        const id = text.includes('/a/') ? 'a' : 'b';
        log.push('send ' + id);
        if (id === 'b') { arrived.resolve(); await sending.promise; }
        log.push('sent ' + id);
        return { ok: true, submitted: true, convId: 'conv-' + id, started: true };
      },
      async getSidebar() { return ['a', 'b'].map(id => ({ convId: 'conv-' + id, status: 'In progress', title: '' })); },
      async selectedConversation() { return onScreen; },
      async peekConversation({ convId, shortTag, taskRoot }, look) {
        assert.ok(shortTag && taskRoot.endsWith('/' + convId.at(-1)), 'identified like every other switch');
        log.push('peek ' + convId.at(-1));
        onScreen = convId;
        await look?.();
        return { ok: true, navigated: true };
      }
    },
    adminClient: { paths: { eventsJsonl: join(root, 'log') }, async issueRun(spec) { outboxes.set(spec.runId, spec.outboxDir); return { run_token: 'tok', run_secret: 'sec' }; },
      async renewRun() {}, async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; } },
    watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
  });
  backend.onSettingsUpdated(settings);
  const run = id => backend.execute({
    sessionId: id, runId: 'run-' + id, turn: 1, prompt: 'x', permission: 'read-only', model: 'neon', effectiveCwd: root, settings,
    signal: new AbortController().signal, registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent: e => events[id].push(e), onStatusLine() {}
  });
  const runs = [run('a'), run('b')];
  await arrived.promise;
  await advance(12);
  assert.deepEqual(log.filter(x => x.startsWith('peek')), [], 'the second task is still being sent');
  sending.resolve();
  await advance(5);
  assert.deepEqual(log.filter(x => x.startsWith('peek')).slice(0, 2).sort(), ['peek a', 'peek b']);
  for (const id of ['a', 'b']) {
    assert.deepEqual(events[id].filter(e => e.type === 'thinking_delta').at(-1)?.payload.steps, ['步骤 conv-' + id]);
    const out = outboxes.get('run-' + id), brief = readFileSync(join(out, '..', 'TASK.md'), 'utf8');
    writeFileSync(join(out, 'RESULT.md'), 'ok');
    writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: id, turn: 1, handoff_nonce: brief.match(/Handoff Nonce\*\*: `([^`]+)`/)[1], status: 'completed' }));
  }
  await advance(3);
  assert.deepEqual((await Promise.all(runs)).map(r => r.status), ['completed', 'completed']);
});

test('the interval counts from the start of a round, with a rest after a long one', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const starts = [];
  const patrol = createProcessPatrol({
    interval: () => 30, selected: async () => { starts.push((Date.now() - 1_000_000) / 1000); return 'a'; },
    visit: async () => { await new Promise(done => setTimeout(done, 5000)); return { ok: true, navigated: true }; }
  });
  const add = id => patrol.add(id, { busy: () => false, target: () => ({ convId: id }), look: async () => {} });
  const advance = async sec => { for (let i = 0; i < sec; i++) { t.mock.timers.tick(1000); for (let k = 0; k < 12; k++) await flush(); } };
  add('a'); add('b');
  await advance(66);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] <= 32, String(starts));
  for (const id of ['c', 'd', 'e', 'f', 'g']) add(id);
  await advance(120);
  const last = starts.at(-1) - starts.at(-2);
  assert.ok(last >= 45 && last <= 54, `seven tasks and the way back take 40 s, then a rest: ${starts}`);
});

test('a round waits for a reading that holds the lock instead of giving up', async () => {
  const runtime = new DesktopRuntime({});
  let release, order = [];
  const holding = runtime.tryWithGuiLock(() => new Promise(done => { release = done; }));
  const waiting = runtime.whenGuiFree().then(() => order.push('free'));
  for (let i = 0; i < 6; i++) await flush();
  assert.deepEqual(order, []);
  release();
  await holding;
  await waiting;
  assert.deepEqual(order, ['free']);
  const stop = new AbortController();
  const stuck = runtime.tryWithGuiLock(() => new Promise(done => { release = done; }));
  setImmediate(() => stop.abort());
  await runtime.whenGuiFree(stop.signal);
  release();
  await stuck;
});

test('while a round is under way the regular readings of all tasks stay out of the queue', async () => {
  let visiting = true, reads = 0;
  const poller = new GeminiThinkingPoller({ reader: async () => { reads++; return null; }, shortTag: 'x', turn: 1, canRead: () => true,
    paused: () => visiting, onSnapshot() {} });
  await poller.read(100, poller.signal);
  assert.equal(reads, 0);
  assert.equal(poller.isGuiLocked(), true, 'one that is queued already is dropped when its turn comes');
  visiting = false;
  await poller.read(100, poller.signal);
  assert.equal(reads, 1);
});

test('a conversation that is not on screen is read less often until it shows up', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let reads = 0, shown = false, busy = true;
  const poller = new GeminiThinkingPoller({ reader: async ({ onOffScreen }) => {
    reads++;
    if (!shown && !busy) onOffScreen();
    return shown ? { ok: true, matched: true, steps: ['s'] } : null;
  },
    shortTag: 'x', turn: 1, canRead: () => true, onSnapshot() {} });
  poller.start();
  const beats = async n => { for (let i = 0; i < n; i++) { t.mock.timers.tick(1600); for (let k = 0; k < 6; k++) await flush(); } };
  await beats(10);
  assert.equal(reads, 10, 'a reading that fails says nothing about what is on screen');
  busy = false;
  await beats(8);
  const before = reads;
  await beats(16);
  assert.equal(reads - before, 4);
  shown = true;
  await beats(4);
  const found = reads;
  await beats(8);
  assert.equal(reads - found, 8);
  poller.stop();
});

test('a routine check waits its turn, anyone else makes the visit give way', async () => {
  const runtime = new DesktopRuntime({});
  let calls = 0, release;
  runtime.onGuiWaiter = () => { calls++; };
  const visit = runtime.tryWithGuiLock(() => new Promise(done => { release = done; }));
  const routine = runtime.withGuiLock(async () => 'routine', null, null, null, { routine: true });
  assert.equal(calls, 0);
  const dispatch = runtime.withGuiLock(async () => 'dispatch');
  assert.equal(calls, 1);
  release();
  await visit;
  assert.deepEqual(await Promise.all([routine, dispatch]), ['routine', 'dispatch']);
});

test('a dispatch or a stop goes before a routine check that queued up earlier', async () => {
  const runtime = new DesktopRuntime({});
  const order = [];
  let release;
  const visit = runtime.tryWithGuiLock(() => new Promise(done => { release = done; }));
  const waiting = [['r1', true], ['r2', true], ['dispatch', false], ['stop', false]]
    .map(([name, routine]) => runtime.withGuiLock(async () => { order.push(name); }, null, null, null, { routine }));
  release();
  await Promise.all([visit, ...waiting]);
  assert.deepEqual(order, ['dispatch', 'stop', 'r1', 'r2']);
});

test('a stop that begins while the round waits for the lock keeps it from switching', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  let stopping = false, waits = 0;
  const visits = [];
  const patrol = createProcessPatrol({ interval: () => 30, selected: async () => 'a', free: async () => { if (++waits === 2) stopping = true; },
    visit: async target => { visits.push(target.convId); return { ok: true, navigated: true }; } });
  for (const id of ['a', 'b']) patrol.add(id, { busy: () => stopping, target: () => ({ convId: id }), look: async () => {} });
  for (let i = 0; i < 33; i++) { t.mock.timers.tick(1000); for (let k = 0; k < 12; k++) await flush(); }
  assert.equal(waits, 2);
  assert.deepEqual(visits, []);
});

test('what was open during an earlier batch of tasks is not brought back in the next one', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  let open = 'mine', cut = true;
  const visits = [];
  const patrol = createProcessPatrol({ interval: () => 30, selected: async () => open,
    visit: async target => { visits.push(target.convId); open = target.convId; if (cut) patrol.interrupt(); return { ok: true, navigated: true }; } });
  const add = id => patrol.add(id, { busy: () => false, target: () => ({ convId: id }), look: async () => {} });
  const advance = async sec => { for (let i = 0; i < sec; i++) { t.mock.timers.tick(1000); for (let k = 0; k < 12; k++) await flush(); } };
  add('a'); add('b');
  await advance(31);
  assert.deepEqual(visits, ['a']);
  patrol.remove('a'); patrol.remove('b');
  cut = false;
  add('c'); add('d');
  await advance(33);
  assert.deepEqual(visits, ['a', 'c', 'd', 'a']);
});
