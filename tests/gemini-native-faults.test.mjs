// Offline fault-injection tests for the native Gemini driver adapter (no real app, no AX).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createNativeDriver, execHelper, spawnObserver, isZeroMutationFailure } from '../src/backends/gemini-desktop/native-driver.mjs';

const SIDEBAR = '- [0] AXButton (Old task) [id=sidebar.conversation.old selected]\n- [1] AXTextArea (Assign a task)';
const AFTER = '- [0] AXButton (New [GD:t1], In progress) [id=sidebar.conversation.new1]\n- [1] AXButton (Old task) [id=sidebar.conversation.old]';
const snap = (md, extra = {}) => ({ ok: true, md, selectedConvId: (/id=sidebar\.conversation\.(\S+) selected/.exec(md) || [])[1] || '', hasStop: false, draftLength: 0, attachments: 0, ...extra });

function fakeRuntime(withGuiLock) {
  const calls = [];
  const fb = {
    autoLaunch: true, cachedWindow: { pid: 42, windowId: 7 }, calls, lockSignals: [],
    async withGuiLock(fn, signal) { fb.lockSignals.push(signal); return withGuiLock ? withGuiLock(fn, signal) : fn(); },
    async ensureIpPreflight() { return { ok: true }; },
    async findMainWindow() { return { pid: 42, windowId: 7 }; },
    async dispatchNewTask() { calls.push('fb.dispatchNewTask'); return { ok: true, backend: 'unexpected' }; },
    async replyToConversation() { calls.push('fb.replyToConversation'); return { ok: true, backend: 'unexpected' }; },
    async inspectConversation() { calls.push('fb.inspectConversation'); return { ok: true, backend: 'unexpected' }; },
    async stopConversation() { calls.push('fb.stopConversation'); return { ok: true, backend: 'unexpected' }; },
    async getSidebar() { calls.push('fb.getSidebar'); return []; }
  };
  return fb;
}
function helper(script) {
  const log = [];
  return { log, runHelper: async (cmd, args) => {
    log.push(cmd);
    const q = script[cmd];
    const next = Array.isArray(q) ? (q.length > 1 ? q.shift() : q[0]) : q;
    if (typeof next === 'function') return next(args);
    if (next instanceof Error) throw next;
    return structuredClone(next);
  } };
}
const opts = (h, extra = {}) => ({ runHelper: h.runHelper, identityTimeoutMs: 50, identityIntervalMs: 1, sleep: async () => {}, ...extra });
const OK_SEND = { ok: true, submitted: true, sendState: 'confirmed', started: true };

test('AbortSignal is forwarded as withGuiLock second argument for every locked op', async () => {
  const fb = fakeRuntime();
  const h = helper({ snapshot: snap(SIDEBAR), send: OK_SEND, stop: { ok: true, stopped: true } });
  const d = createNativeDriver(fb, opts(h));
  const signal = new AbortController().signal;
  await d.replyToConversation({ convId: 'old', text: 'x', signal });
  await d.inspectConversation({ convId: 'old', signal });
  await d.stopConversation({ convId: 'old', signal });
  await d.getSidebar({ signal });
  assert.equal(fb.lockSignals.length, 4);
  assert.ok(fb.lockSignals.every(s => s === signal));
});

test('lock aborts while helper send is in flight -> send-unknown, never retried, no delegation', async () => {
  for (const op of ['dispatchNewTask', 'replyToConversation']) {
    const ac = new AbortController();
    // Lock implementation that rejects on abort even though fn is still running (deadlock recovery / cancel).
    const fb = fakeRuntime((fn, signal) => new Promise((res, rej) => {
      signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      fn().then(res, rej);
    }));
    let releaseSend;
    const h = helper({ snapshot: snap(SIDEBAR), send: () => { ac.abort(); return new Promise(r => { releaseSend = r; }); } });
    const d = createNativeDriver(fb, opts(h));
    await assert.rejects(d[op]({ convId: 'old', text: 'x', signal: ac.signal }),
      e => e.code === 'send-unknown' && e.submissionUnconfirmed === true);
    releaseSend(OK_SEND);
    assert.equal(h.log.filter(c => c === 'send').length, 1);
    assert.deepEqual(fb.calls, []);
  }
});

test('lock failure after confirmed send still reports the submission', async () => {
  const fb = fakeRuntime(async fn => { await fn(); throw new Error('lock release failed'); });
  const h = helper({ snapshot: [snap(SIDEBAR), snap(AFTER)], send: OK_SEND });
  const res = await createNativeDriver(fb, opts(h)).dispatchNewTask({ text: 'x', shortTag: 't1' });
  assert.equal(res.submitted, true);
  assert.equal(res.convId, 'new1');
  assert.deepEqual(fb.calls, []);
});

test('post-send identity faults (sleep throws, snapshots fail, abort) never turn into an error', async () => {
  let h = helper({ snapshot: [snap(SIDEBAR), new Error('ax hung')], send: OK_SEND });
  let res = await createNativeDriver(fakeRuntime(), opts(h, { sleep: async () => { throw new Error('timer'); } })).dispatchNewTask({ text: 'x' });
  assert.equal(res.submitted, true);
  assert.equal(res.identityPending, true);
  // Caller cancels right after Send: take at most one bounded post-abort snapshot (never keep polling), keep the confirmed result.
  const ac = new AbortController();
  h = helper({ snapshot: [snap(SIDEBAR), snap(SIDEBAR)], send: () => { ac.abort(); return OK_SEND; } });
  res = await createNativeDriver(fakeRuntime(), opts(h, { identityTimeoutMs: 5000 })).dispatchNewTask({ text: 'x', signal: ac.signal });
  assert.equal(res.submitted, true);
  assert.equal(res.identityPending, true);
  assert.equal(h.log.filter(c => c === 'snapshot').length, 2);
  // If that single post-abort snapshot sees the new row with our exact tag, convId binds so cancellation can target it.
  const ac2 = new AbortController();
  h = helper({ snapshot: [snap(SIDEBAR), snap(AFTER)], send: () => { ac2.abort(); return OK_SEND; } });
  res = await createNativeDriver(fakeRuntime(), opts(h, { identityTimeoutMs: 5000 })).dispatchNewTask({ text: 'x', shortTag: 't1', signal: ac2.signal });
  assert.equal(res.submitted, true);
  assert.equal(res.identityPending, false);
  assert.equal(res.convId, 'new1');
  assert.equal(h.log.filter(c => c === 'snapshot').length, 2);
  // An unrelated unmarked new row during post-abort probe must NEVER bind (exact tag only).
  const ac3 = new AbortController();
  const UNRELATED = '- [0] AXButton (Unrelated chat) [id=sidebar.conversation.unrelated]\n- [1] AXButton (Old task) [id=sidebar.conversation.old]\n';
  h = helper({ snapshot: [snap(SIDEBAR), snap(UNRELATED)], send: () => { ac3.abort(); return OK_SEND; } });
  res = await createNativeDriver(fakeRuntime(), opts(h, { identityTimeoutMs: 5000 })).dispatchNewTask({ text: 'x', shortTag: 't1', signal: ac3.signal });
  assert.equal(res.submitted, true);
  assert.equal(res.identityPending, true);
  assert.equal(res.convId, '');
  assert.equal(h.log.filter(c => c === 'snapshot').length, 2);
});

test('clean helper refusal + later lock error is not misreported as send-unknown', async () => {
  const fb = fakeRuntime(async fn => { await fn(); throw new Error('lock broke'); });
  const h = helper({ snapshot: snap(SIDEBAR), send: { ok: false, phase: 'before-send', code: 'draft-present' } });
  await assert.rejects(createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x' }),
    e => e.message === 'lock broke' && !e.submissionUnconfirmed);
});

test('aborted caller receives ABORT_ERR on a concurrent zero-mutation refusal', async () => {
  const ac = new AbortController();
  const h = helper({ send: () => { ac.abort(); return { ok: false, phase: 'before-send', code: 'ax-not-trusted', uiMutated: false, fallbackSafe: true }; } });
  const fb = fakeRuntime();
  await assert.rejects(createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x', signal: ac.signal }), { code: 'ABORT_ERR' });
  assert.deepEqual(fb.calls, []);
});

test('execHelper: missing binary and early-exit helper (EPIPE) reject cleanly', async () => {
  await assert.rejects(execHelper('/nonexistent/gnd', 'snapshot', {}), { code: 'native-helper-failed' });
  // /usr/bin/true exits without reading a large stdin -> EPIPE must not crash the process.
  await assert.rejects(execHelper('/usr/bin/true', 'snapshot', { text: 'x'.repeat(4 << 20) }), { code: 'native-helper-failed' });
  const ac = new AbortController(); ac.abort();
  await assert.rejects(execHelper('/usr/bin/true', 'snapshot', {}, { signal: ac.signal }), { code: 'ABORT_ERR' });
});

test('observer child is killed when the consumer stops early (no process leak)', async () => {
  let child;
  const spawnImpl = (_p, _a, o) => (child = spawn('/bin/sh', ['-c', 'printf \'{"type":"state","md":"","selectedConvId":"","complete":true,"at":1}\\n\'; exec sleep 30'], o));
  const it = spawnObserver('/ignored', {}, { spawnImpl });
  const exited = new Promise(r => child.once('exit', (code, sig) => r(sig)));
  for await (const ev of it) { assert.equal(ev.type, 'state'); break; }
  assert.equal(await exited, 'SIGTERM');
});

test('observer child is killed when the abort signal fires', async () => {
  let child;
  const ac = new AbortController();
  const spawnImpl = (_p, _a, o) => (child = spawn('/bin/sh', ['-c', 'exec sleep 30'], o));
  const it = spawnObserver('/ignored', {}, { signal: ac.signal, spawnImpl });
  const exited = new Promise(r => child.once('exit', (code, sig) => r(sig)));
  setTimeout(() => ac.abort(), 20);
  const evs = []; for await (const ev of it) evs.push(ev);
  assert.deepEqual(evs, []);
  assert.ok(await exited);
});

test('observer spawn failure surfaces as error instead of crashing', async () => {
  const it = spawnObserver('/nonexistent/gnd', {});
  await assert.rejects((async () => { for await (const _ of it); })(), { code: 'native-helper-failed' });
});

test('observeConversation surfaces helper refusal and clears stale window', async () => {
  const fb = fakeRuntime();
  const d = createNativeDriver(fb, {
    runHelper: async () => ({ ok: true }),
    spawnObserver: async function* () { yield { ok: false, code: 'gemini-window-not-found', phase: 'before-send' }; }
  });
  await assert.rejects((async () => { for await (const _ of d.observeConversation({ convId: 'old' })); })(), { code: 'gemini-window-not-found' });
  assert.equal(fb.cachedWindow, null);
});

test('round 1: cancel concurrent with a successful snapshot/discover never starts the send helper', async () => {
  // dispatchNewTask aborts during pre-send snapshot
  {
    const ac = new AbortController();
    const h = helper({ snapshot: () => { ac.abort(); return snap(SIDEBAR); }, send: OK_SEND });
    const fb = fakeRuntime();
    await assert.rejects(createNativeDriver(fb, opts(h)).dispatchNewTask({ convId: 'old', text: 'x', signal: ac.signal }), { code: 'ABORT_ERR' });
    assert.deepEqual(h.log, ['snapshot']);
    assert.deepEqual(fb.calls, []);
  }
  // replyToConversation skips pre-snapshot and aborts during discover before send starts
  {
    const ac = new AbortController();
    const h = helper({
      discover: () => { ac.abort(); return { ok: true, candidates: [{ pid: 1, windowId: 2, width: 800, height: 600, hasComposer: true }] }; },
      send: OK_SEND
    });
    const fb = fakeRuntime();
    fb.cachedWindow = null;
    await assert.rejects(createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x', signal: ac.signal }), { code: 'ABORT_ERR' });
    assert.deepEqual(h.log, ['discover']);
    assert.deepEqual(fb.calls, []);
  }
});

test('round 1: unexpected connected folder blocks native text submit (no send, no delegation)', async () => {
  const folderMd = SIDEBAR + '\n- [2] AXButton (Remove) [help="Remove this selection"]\n- [3] AXButton (photos)';
  for (const s of [snap(folderMd), snap(SIDEBAR, { folders: 1 })]) {
    const h = helper({ snapshot: s, send: OK_SEND });
    const fb = fakeRuntime();
    const run = createNativeDriver(fb, opts(h)).dispatchNewTask({ convId: 'old', text: 'x' });
    const res = await run.catch(e => e);
    assert.equal(res.code, 'folder-present', 'dispatchNewTask');
    assert.ok(!h.log.includes('send'));
    assert.deepEqual(fb.calls, []);
  }
  // replyToConversation delegates atomic folder guard to Swift send(mode: reply)
  const h = helper({ send: { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code: 'folder-present' } });
  const fb = fakeRuntime();
  const res = await createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x' });
  assert.equal(res.code, 'folder-present', 'replyToConversation');
  assert.deepEqual(fb.calls, []);
});

test('round 1: inconsistent helper receipts are never retried or handed to another driver', async () => {
  const before = { ok: false, phase: 'before-send', code: 'x', uiMutated: false, fallbackSafe: true };
  const unknown = [
    { ...before, submitted: true }, { ...before, sendState: 'unknown' }, { ...before, submissionUnconfirmed: true },
    { ...before, pressReported: false }, { ...before, sendState: 'confirmed' }, { ok: true }, { ok: true, submitted: true, sendState: 'unknown' },
    { ok: false, fallbackSafe: true }, null, 'garbage'
  ];
  for (const r of unknown) {
    const h = helper({ snapshot: snap(SIDEBAR), send: () => r });
    const fb = fakeRuntime();
    await assert.rejects(createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x' }),
      e => e.code === 'send-unknown' && e.submissionUnconfirmed === true, JSON.stringify(r));
    assert.equal(h.log.filter(c => c === 'send').length, 1);
    assert.deepEqual(fb.calls, []);
  }
  // Text written but not pressed: an error for the caller, never another driver (which would see our text as a draft).
  const h = helper({ snapshot: snap(SIDEBAR), send: { ...before, code: 'send-not-ready', textWritten: true } });
  const fb = fakeRuntime();
  const res = await createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x' });
  assert.equal(res.code, 'send-not-ready');
  assert.equal(res.fallbackSafe, false);
  assert.deepEqual(fb.calls, []);
  assert.equal(isZeroMutationFailure(before), true);
  assert.equal(isZeroMutationFailure({ ...before, clickedStop: true }), false);
});

test('round 1: stop receipt claiming fallbackSafe after clicking is not re-run via another driver', async () => {
  const h = helper({ stop: { ok: false, phase: 'before-send', fallbackSafe: true, clickedStop: true, code: 'x' } });
  const fb = fakeRuntime();
  const res = await createNativeDriver(fb, opts(h)).stopConversation({ convId: 'old' });
  assert.equal(res.clickedStop, true);
  assert.deepEqual(fb.calls, []);
});

test('stop re-checks cancellation after resolveWindow (no helper, no delegation)', async () => {
  const ac = new AbortController();
  const fb = fakeRuntime();
  fb.cachedWindow = null;
  const h = helper({
    discover: () => {
      ac.abort();
      return { ok: true, windowCount: 1, candidates: [{ pid: 42, windowId: 7, title: 'Gemini — Old task', width: 1200, height: 800, minimized: false, hasComposer: true, authSeen: false, connectorPageSeen: false, hasSidebar: true }] };
    },
    stop: { ok: true, stopped: true, clickedStop: true }
  });
  await assert.rejects(createNativeDriver(fb, opts(h)).stopConversation({ convId: 'old', signal: ac.signal }),
    { code: 'ABORT_ERR' });
  assert.deepEqual(h.log, ['discover']);
  assert.ok(!h.log.includes('stop'));
  assert.deepEqual(fb.calls, []);
});

test('requireVisionFolder without visionFolder -> vision-unconfirmed, never sent (native or another driver)', async () => {
  for (const extra of [{}, { images: ['/a.png'] }, { visionFolder: '' }]) {
    const h = helper({ snapshot: snap(SIDEBAR), send: OK_SEND });
    const fb = fakeRuntime();
    const d = createNativeDriver(fb, opts(h));
    await assert.rejects(d.dispatchNewTask({ text: 'x', requireVisionFolder: true, ...extra }), { code: 'vision-unconfirmed' });
    const r = await d.replyToConversation({ convId: 'old', text: 'x', requireVisionFolder: true, ...extra });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'vision-unconfirmed');
    assert.deepEqual(h.log, []);
    assert.deepEqual(fb.calls, []);
  }
  // B2c: with a folder the request runs native-first via prepare -> send(skipPrep), stopping at the first refusal.
  const fb = fakeRuntime();
  const h = helper({
    prepare: { ok: false, phase: 'before-send', code: 'ax-not-trusted', uiMutated: false, fallbackSafe: true }
  });
  await assert.rejects(createNativeDriver(fb, opts(h)).dispatchNewTask({
    text: 'x', requireVisionFolder: true, visionFolder: '/tmp/v'
  }), {code:'ax-not-trusted', uiMutated:false});
  assert.deepEqual(fb.calls, []);
  assert.deepEqual(h.log, ['prepare']);
});

test('model, title and protection refusals never dispatch through runtime', async () => {
  for (const code of ['new-chat-failed', 'task-mode-missing', 'no-textarea', 'model-mismatch', 'model-selector-missing', 'not-new-task', 'title-changed']) {
    const h = helper({ snapshot: snap(SIDEBAR), send: { ok: false, phase: 'before-send', code, uiMutated: false, fallbackSafe: true } });
    const fb = fakeRuntime();
    await assert.rejects(createNativeDriver(fb, opts(h)).dispatchNewTask({ text: 'x', modelLabel: 'Neon High' }), {code});
    assert.deepEqual(fb.calls, []);
    assert.equal(h.log.filter(c => c === 'send').length, 1);
  }
  for (const code of ['draft-present', 'folder-present', 'attachment-present', 'composer-unverified']) {
    const h = helper({ snapshot: snap(SIDEBAR), send: { ok: false, phase: 'before-send', code, uiMutated: false, fallbackSafe: true } });
    const fb = fakeRuntime();
    await assert.rejects(createNativeDriver(fb, opts(h)).dispatchNewTask({ text: 'x' }), { code });
    assert.deepEqual(fb.calls, []);
  }
});
