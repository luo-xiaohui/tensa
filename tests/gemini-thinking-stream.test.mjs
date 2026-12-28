import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, appendFileSync, existsSync, realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { GuardedCuaDriver, createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { CuaGeminiDriver, parseSidebar, stripSidebarStatusSuffix } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { canonicalPayloadForHmac } from '../src/backends/gemini-desktop/mac-agent-client.mjs';
import { createGeminiSelectedConversationReader, createGeminiThinkingReader, GeminiThinkingPoller, GeminiThinkingStream } from '../src/backends/gemini-desktop/thinking-stream.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { resolveStepDisplay } from '../src/ui/shared/status-meta.mjs';
import React from 'react';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { buildRunSegments } from '../src/ui/native/shared.mjs';

const snapshot = (...steps) => ({ ok: true, matched: true, expanded: true, steps });
const collapsed = thinkingTitle => ({ ...snapshot(), expanded: false, thinkingTitle });
const flush = () => new Promise(resolve => setImmediate(resolve));

function createStream(onEvent = () => {}) {
  const events = [];
  const progress = [];
  const stream = new GeminiThinkingStream({
    turn: 2,
    onEvent(ev) { events.push(ev); onEvent(ev); },
    onProgress(step) { progress.push({ step, at: Date.now() }); }
  });
  return { stream, events, progress };
}

test('AX thinking bursts keep their timeline position around tool calls', async () => {
  const bus = new EventBus();
  const runId = 'run';
  const { stream, events } = createStream(ev => bus.emit(runId, ev));
  stream.update(snapshot('A', 'B'));
  stream.finish();
  bus.emit(runId, { type: 'tool_call', itemId: 'tool', status: 'running', payload: { name: 'fs_read' } });
  bus.emit(runId, { type: 'tool_call_update', itemId: 'tool', status: 'ok', payload: { name: 'fs_read' } });
  stream.update(snapshot('A', 'B', 'C'));
  const getSegments = () => buildRunSegments([...bus.runItems.get(runId).values()], true);
  let segments = getSegments();
  assert.deepEqual(segments.map(s => s.type), ['activity_trace']);
  assert.deepEqual(
    segments[0].entries.map(e => (e.kind === 'tool' ? `tool:${e.event?.payload?.name}` : `note:${e.text}`)),
    ['note:A', 'note:B', 'tool:fs_read', 'note:C']
  );
  stream.update(snapshot('A', 'B', 'C', 'D'));
  segments = getSegments();
  assert.deepEqual(segments.map(s => s.type), ['activity_trace']);
  assert.deepEqual(
    segments[0].entries.map(e => (e.kind === 'tool' ? `tool:${e.event?.payload?.name}` : `note:${e.text}`)),
    ['note:A', 'note:B', 'tool:fs_read', 'note:C', 'note:D']
  );
  assert.equal(segments[0].isRunning, true);
  assert.equal(segments[0].latestNote, 'D');
  stream.finish();
  stream.finish();
  assert.equal(buildRunSegments([...bus.runItems.get(runId).values()], false)[0].isRunning, false);
  assert.deepEqual(events.map(e => [e.type, e.itemId, e.payload.steps]), [
    ['thinking_delta', 'gdthink:2:1', ['A', 'B']],
    ['thinking_done', 'gdthink:2:1', ['A', 'B']],
    ['thinking_delta', 'gdthink:2:2', ['C']],
    ['thinking_delta', 'gdthink:2:2', ['C', 'D']],
    ['thinking_done', 'gdthink:2:2', ['C', 'D']]
  ]);
  assert.equal(resolveStepDisplay({ type: 'thinking_delta', payload: { text: 'first\nsecond' } }).summaryText, 'first');
  await bus.flush();
});

test('unchanged, incomplete and unmatched snapshots leave progress untouched; tail refinements replace in place', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { stream, events, progress } = createStream();
  stream.update(snapshot('A', 'Draft'));
  t.mock.timers.tick(1600);
  stream.update(snapshot('A', 'Draft'));
  stream.update(snapshot('A'));
  stream.update({ ...snapshot('A', 'Draft', 'foreign'), matched: false });
  stream.update({ ...snapshot('A', 'Draft', 'partial'), ok: false });
  stream.update({ ...snapshot('A', 'Draft', 'partial'), timedOut: true });
  assert.equal(events.length, 1);
  assert.deepEqual(progress, [{ step: 'Draft', at: 1000 }]);
  stream.update(snapshot('A', 'Refined draft'));
  assert.equal(events[1].itemId, events[0].itemId);
  assert.deepEqual(events[1].payload.steps, ['A', 'Refined draft']);
  assert.deepEqual(progress[1], { step: 'Refined draft', at: 2600 });
  stream.finish();
  stream.update(snapshot('A', 'Final wording'));
  assert.equal(events.length, 3, 'refining a sealed line cannot reopen the burst');
  stream.update(snapshot('A', 'Final wording', 'C', 'D'));
  assert.deepEqual(events[3].payload.steps, ['C', 'D']);
});

test('collapsed disclosure mirrors useful titles once and expanded steps retain intentional repeats', () => {
  const { stream, events } = createStream();
  for (const title of ['Thinking it through…', 'Show thinking', '思考过程', '已完成', '']) stream.update(collapsed(title));
  assert.equal(events.length, 0);
  stream.update(collapsed('Mapping local files'));
  stream.update(collapsed('Mapping local files'));
  stream.update(snapshot('Reading task', 'Mapping local files', 'Running MCP tool', ' Complete '));
  stream.update(collapsed('Running MCP tool'));
  stream.update(snapshot('Reading task', 'Mapping local files', 'Running MCP tool', 'Running MCP tool', '已完成'));
  assert.deepEqual(events.map(e => e.payload.steps), [
    ['Mapping local files'], ['Reading task', 'Mapping local files', 'Running MCP tool'],
    ['Reading task', 'Mapping local files', 'Running MCP tool', 'Running MCP tool']
  ]);
  stream.update(collapsed('Tool call complete'));
  stream.update(snapshot('Reading task', 'Mapping local files', 'Running MCP tool', 'Tool call complete'));
  assert.deepEqual(events.at(-1).payload.steps, ['Reading task', 'Mapping local files', 'Running MCP tool', 'Tool call complete']);
});

function mockChildExecution() {
  const calls = [];
  const execute = (path, args, options, callback) => {
    const child = new EventEmitter();
    options.signal?.addEventListener('abort', () => {
      const error = Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });
      callback(error);
      child.emit('error', error);
    }, { once: true });
    calls.push({ path, args, options, child, respond(err, out) { callback(err, out); child.emit('close'); } });
    return child;
  };
  return { calls, execute };
}

test('native reader discovers binaries at read time and settles spawn errors without waiting for close', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-reader-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'reader');
  const { calls, execute } = mockChildExecution();
  const reader = createGeminiThinkingReader({ platform: 'darwin', binary, execute });
  const args = { shortTag: 'tag1', turn: 2, pid: 123 };
  assert.equal(await reader(args), null);
  writeFileSync(binary, 'mock reader');
  assert.equal(await createGeminiThinkingReader({ platform: 'linux', binary, execute })(args), null);
  assert.equal(calls.length, 0);
  const read = reader(args);
  assert.deepEqual(calls[0].args, ['--tag', 'tag1', '--turn', '2', '--timeout-ms', '2000', '--pid', '123']);
  assert.equal(calls[0].options.timeout, 2500);
  calls[0].child.emit('error', Object.assign(new Error('spawn denied'), { code: 'EACCES' }));
  assert.equal(await read, null);
  for (const [error, out, expected] of [
    [new Error('exec failed'), '', null], [null, 'bad JSON', null],
    [null, JSON.stringify({ ok: false }), null], [null, JSON.stringify({ ok: true, matched: false }), null],
    [null, JSON.stringify(snapshot('A')), snapshot('A')]
  ]) {
    const next = reader({ ...args, pid: undefined, timeoutMs: 600 });
    const call = calls.at(-1);
    assert.equal(call.options.timeout, 600);
    assert.equal(call.args.at(-1), '500');
    call.respond(error, out);
    assert.deepEqual(await next, expected);
  }
});

test('concurrent runs can share the native reader for both polling and final capture', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 5000 });
  const { calls, execute } = mockChildExecution();
  const reader = createGeminiThinkingReader({ platform: 'darwin', binary: fileURLToPath(import.meta.url), execute });
  const observed = [[], []];
  const pollers = observed.map((snapshots, index) => new GeminiThinkingPoller({
    reader, shortTag: `tag${index}`, turn: 1, canRead: () => true, onSnapshot: result => snapshots.push(result.steps)
  }));
  t.after(() => pollers.forEach(poller => poller.stop()));
  pollers.forEach(poller => poller.start());
  await flush();
  assert.deepEqual(calls.map(call => call.args[1]), ['tag0', 'tag1']);
  calls.forEach((call, index) => call.respond(null, JSON.stringify(snapshot(`initial ${index}`))));
  await flush();
  t.mock.timers.tick(1600);
  await flush();
  const finals = pollers.map(poller => poller.captureFinal());
  await flush();
  assert.equal(calls.length, 4, 'each final capture must wait for its own aborted child to close');
  assert.ok(calls.slice(2).every(call => call.options.signal.aborted));
  calls.slice(2).forEach(call => call.child.emit('close'));
  await flush();
  assert.deepEqual(calls.slice(4).map(call => call.args[1]), ['tag0', 'tag1']);
  calls.slice(4).forEach((call, index) => call.respond(null, JSON.stringify(snapshot(`final ${index}`))));
  await Promise.all(finals);
  assert.deepEqual(observed, [[['initial 0'], ['final 0']], [['initial 1'], ['final 1']]]);
});

test('cursor survives historical wording changes and trimmed top rows without replaying steps', () => {
  const { stream, events, progress } = createStream();
  stream.update(snapshot('A', 'B', 'Repeated', 'Repeated'));
  stream.finish();
  stream.update(snapshot('A revised', 'B', 'Repeated', 'Repeated', 'C'));
  stream.update(snapshot('Repeated', 'Repeated', 'C', 'D'));
  stream.update(snapshot('Repeated', 'Repeated', 'C', 'D'));
  stream.update(snapshot('C edited', 'D', 'E'));
  assert.deepEqual(events.slice(2).map(e => e.payload.steps), [['C'], ['C', 'D'], ['C', 'D', 'E']]);
  assert.deepEqual(progress.map(row => row.step), ['Repeated', 'C', 'D', 'E']);
});

test('expansion after a tool boundary skips all steps up to the sealed collapsed title', () => {
  const { stream, events } = createStream();
  stream.update(snapshot('Start'));
  stream.update(collapsed('About to call the tool'));
  stream.finish();
  assert.equal(stream.pendingCollapsed.size, 0);
  stream.update(snapshot('Start', 'Hidden preparation', 'About to call the tool'));
  assert.equal(events.length, 3);
  stream.update(snapshot('Start', 'Hidden preparation', 'About to call the tool', 'Read the result'));
  assert.equal(events[3].itemId, 'gdthink:2:2');
  assert.deepEqual(events[3].payload.steps, ['Read the result']);
});

async function backendFixture(t, thinkingReader, { isScreenLocked = async () => false, driver = {}, turn = 1, onRevoke, bound = false, image = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const root = mkdtempSync(join(tmpdir(), 'agy-gemini-thinking-'));
  if (image) writeFileSync(join(root,'shot.png'),Buffer.from('89504e470d0a1a0a00000000','hex'));
  const sessionId = 'session-123456';
  const runId = 'run-fixture';
  const secret = 'fixture-secret';
  const eventsPath = join(root, 'mac-events.jsonl');
  const controller = new AbortController();
  const events = [];
  const statuses = [];
  const watcher = new EventEmitter();
  const drained = { runId, generation: 'fixture-gen', hostMode: 'external', state: 'drained', still_alive: 0, in_flight_calls: 0 };
  const watchStarted = Promise.withResolvers();
  let outbox;
  let emit;
  let dispatched;
  watcher.close = t.mock.fn();
  const backend = createGeminiDesktopBackend({
    budgetClock: { nowMono: () => Date.now() },
    paths: getDataPaths(root), thinkingReader, isScreenLocked,
    driver: {
      async dispatchNewTask(args) {
        dispatched = args;
        return { ok: true, submitted: true, convId: 'fixture', started: true };
      },
      async stopConversation() { return { ok: true, stopped: true }; },
      ...driver
    },
    adminClient: {
      paths: { eventsJsonl: eventsPath },
      async issueRun({delivery}) {
        if (bound) {
          assert.equal(delivery.task_id, sessionId);
          assert.equal(delivery.turn, turn);
          assert.match(delivery.handoff_nonce, /^[a-f0-9]{32}$/);
        }
        return {generation:'fixture-gen',run_token:'fixture-token', run_secret:secret, receipt_bound:bound};
      },
      getDrainProof() { return drained; },
      async revokeRun() { onRevoke?.(); return drained; }
    },
    watchOutbox(dir, callback) {
      outbox = dir;
      emit = name => callback('change', name);
      watchStarted.resolve();
      return watcher;
    }
  });
  const result = backend.execute({
    sessionId, runId, turn, ...(image && {images:['shot.png']}), isResume: turn > 1, backendSessionId: turn > 1 ? 'fixture' : undefined,
    prompt: 'review', permission: 'read-only', model: 'neon', effectiveCwd: root,
    signal: controller.signal, registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent: ev => events.push(ev), onStatusLine: (...line) => statuses.push(line)
  });
  t.after(async () => {
    controller.abort();
    await result.catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  await watchStarted.promise;
  await flush();
  return {
    result, events, statuses, dispatched, watcher,
    abort: () => controller.abort(),
    async advance(ms) { t.mock.timers.tick(ms); await flush(); },
    tool(phase, file, fields = {}) {
      const event = { run_id: runId, call_id: file || 'call-1', tool: file ? 'fs_write' : 'fs_read', phase, status: 'ok' };
      if (file) event.target_hint = join(realpathSync(outbox), file);
      Object.assign(event, fields);
      const mac = createHmac('sha256', secret).update(canonicalPayloadForHmac(event)).digest('hex');
      appendFileSync(eventsPath, JSON.stringify({ ...event, mac }) + '\n');
    },
    milestone() {
      appendFileSync(join(outbox, 'events.jsonl'), '{"step":"outbox milestone","status":"done"}\n');
      emit('events.jsonl');
    },
    outbox, emit,
    receipt(extra = {}) {
      const brief = readFileSync(join(outbox, '..', 'TASK.md'), 'utf8');
      const handoff_nonce = /\*\*Handoff Nonce\*\*: \x60([a-f0-9]+)\x60/.exec(brief)[1];
      writeFileSync(join(outbox, 'DONE.json'), JSON.stringify({ task_id: sessionId, turn, handoff_nonce, status: 'completed', ...extra }));
    },
    done(status = 'completed') {
      writeFileSync(join(outbox, 'RESULT.md'), 'final result');
      this.receipt({ status });
      emit('DONE.json');
    }
  };
}

for (const complete of [true, false]) {
  test('Gemini verifies signed delivery for both expected paths, complete=' + complete, async t => {
    const fixture = await backendFixture(t, async () => snapshot('A'));
    fixture.tool('end', 'RESULT.md');
    fixture.tool('end', complete ? 'DONE.json' : 'other.json');
    fixture.done();
    await flush();
    assert.equal((await fixture.result).status, 'completed');
    assert.equal(fixture.events.some(e => e.type === 'delivery_warning'), !complete);
  });
}

test('backend interleaves AX thinking with verified tool events and wakes immediately on DONE.json', async t => {
  const reader = t.mock.fn(async ({ timeoutMs }) => timeoutMs <= 600 ? snapshot('A', 'B', 'C', 'D', 'E') : snapshot('A', 'B'));
  const fixture = await backendFixture(t, reader);
  const { shortTag, turn, timeoutMs, convId } = reader.mock.calls[0].arguments[0];
  assert.equal(convId, 'fixture');
  assert.deepEqual({ shortTag, turn, timeoutMs }, { shortTag: fixture.dispatched.shortTag, turn: 1, timeoutMs: 2500 });
  fixture.tool('start');
  fixture.tool('end');
  await fixture.advance(1600);
  assert.equal(reader.mock.callCount(), 2);
  assert.deepEqual(fixture.statuses.filter(([line]) => line === 'B'), [['B', 'running']]);
  fixture.done();
  await flush();
  assert.deepEqual(await fixture.result, { status: 'completed', finalText: 'final result' });
  const timeline = fixture.events.filter(e => !e.itemId.startsWith('dispatch:'));
  assert.deepEqual(timeline.map(e => e.type), [
    'thinking_delta', 'thinking_done', 'tool_call', 'tool_call_update', 'thinking_delta', 'thinking_done', 'delivery_warning'
  ]);
  assert.deepEqual(timeline[4].payload.steps, ['C', 'D', 'E']);
  assert.equal(timeline[5].itemId, timeline[4].itemId);
  assert.deepEqual(fixture.statuses.at(-1), ['已完成', 'done']);
  assert.equal(reader.mock.callCount(), 3);
  assert.equal(fixture.watcher.close.mock.callCount(), 1);
  await fixture.advance(10_000);
  assert.equal(reader.mock.callCount(), 3);
});

test('locked and unmatched AX reads stay silent, errors preserve milestones, and abort seals the pending burst', async t => {
  let locked = false;
  const outstanding = Promise.withResolvers();
  const replies = [{ ...snapshot('foreign'), matched: false }, new Error('AX failed'), snapshot('A'), snapshot('A', 'B'), outstanding.promise];
  const reader = t.mock.fn(async () => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const fixture = await backendFixture(t, reader, {
    isScreenLocked: async () => locked,
    driver: {
      async dispatchNewTask() {
        // Screen locks immediately after dispatch succeeds; pre-dispatch lock is now refused by A2 sentinel.
        locked = true;
        return { ok: true, submitted: true, convId: 'fixture', started: true };
      }
    }
  });
  assert.equal(reader.mock.callCount(), 0);
  locked = false;
  await fixture.advance(2500); // delivery loop observes unlock
  await fixture.advance(1999);
  assert.equal(reader.mock.callCount(), 0, 'AX must remain silent during wake grace');
  await fixture.advance(501); // next delivery loop starts the poller
  assert.equal(reader.mock.callCount(), 1);
  await fixture.advance(1600);
  assert.equal(fixture.events.some(e => e.type === 'thinking_delta'), false);
  await fixture.advance(1600);
  fixture.milestone();
  await fixture.advance(50);
  await fixture.advance(1550);
  await fixture.advance(1600);
  assert.equal(reader.mock.callCount(), 5);
  const { signal } = reader.mock.calls.at(-1).arguments[0];
  fixture.abort();
  assert.equal(signal.aborted, true);
  assert.equal((await fixture.result).status, 'interrupted');
  outstanding.resolve(snapshot('A', 'B', 'late'));
  await fixture.advance(10_000);
  assert.equal(reader.mock.callCount(), 5);
  assert.deepEqual(fixture.events.filter(e => e.type.startsWith('thinking')).map(e => [e.type, e.payload.text]), [
    ['thinking_delta', 'A'], ['thinking_done', 'A'], ['thinking_done', 'outbox milestone'],
    ['thinking_delta', 'B'], ['thinking_done', 'B']
  ]);
});

test('completion cancels a periodic read and bounds a stalled final read to 600ms', async t => {
  const reader = t.mock.fn(({ signal, timeoutMs }) => timeoutMs <= 600 ? new Promise(() => {})
    : new Promise(resolve => signal.addEventListener('abort', () => resolve(snapshot('discarded')), { once: true })));
  const fixture = await backendFixture(t, reader);
  await fixture.advance(1600);
  assert.equal(reader.mock.callCount(), 1, 'a periodic read cannot overlap an earlier one');
  fixture.done();
  await flush();
  assert.equal(reader.mock.calls[0].arguments[0].signal.aborted, true);
  assert.equal(reader.mock.callCount(), 2);
  let completed = false;
  fixture.result.then(() => { completed = true; });
  await fixture.advance(599);
  assert.equal(completed, false);
  await fixture.advance(1);
  assert.equal(completed, true);
  assert.equal(reader.mock.calls[1].arguments[0].signal.aborted, true);
  assert.equal(fixture.events.some(e => e.type.startsWith('thinking')), false);
});

test('final capture skips an aborted run and avoids spawning a child with only 120ms remaining', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const reader = t.mock.fn(() => pending.promise);
  const options = { reader, shortTag: 'tag', turn: 1, canRead: () => true, onSnapshot() {} };
  const poller = new GeminiThinkingPoller(options);
  poller.start();
  await flush();
  const final = poller.captureFinal();
  t.mock.timers.tick(480);
  pending.resolve(null);
  await final;
  assert.equal(reader.mock.callCount(), 1);

  controller.abort();
  await new GeminiThinkingPoller({ ...options, signal: controller.signal }).captureFinal();
  assert.equal(reader.mock.callCount(), 1);
});

for (const status of ['input_required', 'failed']) {
  test(`backend performs bounded final AX capture before returning ${status}`, async t => {
    const reader = t.mock.fn(async ({ timeoutMs }) => timeoutMs > 600 ? snapshot('initial') : snapshot('initial', 'final'));
    const fixture = await backendFixture(t, reader);
    fixture.done(status);
    assert.equal((await fixture.result).status, status);
    assert.equal(reader.mock.callCount(), 2);
    const doneEv = fixture.events.findLast(e => e.type === 'thinking_done');
    assert.ok(doneEv);
    assert.deepEqual(doneEv.payload.steps, ['initial', 'final']);
    if (status === 'failed') assert.equal(fixture.events.findLast(e => e.type !== 'delivery_warning').type, 'thinking_done');
  });
}

test('first AX poll runs while post-dispatch identity confirmation is pending', async t => {
  const sidebar = Promise.withResolvers();
  const reader = t.mock.fn(async () => snapshot('Early thought'));
  const fixture = await backendFixture(t, reader, { driver: {
    cachedWindow: { pid: 654 },
    async dispatchNewTask() { return { ok: true, submitted: true, identityPending: true, beforeIds: [] }; },
    getSidebar: () => sidebar.promise
  } });
  try {
    assert.equal(reader.mock.callCount(), 1);
    assert.equal(reader.mock.calls[0].arguments[0].pid, 654);
    assert.equal(fixture.events.at(-1).payload.latestStep, 'Early thought');
  } finally {
    sidebar.resolve([]);
  }
});

test('auto-continue and idle-nudge messages share the resumed turn tag', async t => {
  const texts = [];
  const reader = async () => snapshot(...['Initial', 'Continued', 'Nudged'].slice(0, texts.length));
  const fixture = await backendFixture(t, reader, { turn: 2, driver: {
    async replyToConversation({ text }) { texts.push(text); return { ok: true, submitted: true }; },
    async getSidebar() { return [{ convId: 'fixture', status: 'Ready' }]; },
    async inspectConversation() { return { ok: true, parsed: { stepLimitPaused: texts.length === 1 } }; }
  } });
  assert.match(texts[0], /^\[GD:[a-f0-9]{10}-[a-f0-9]{10}:T2\] /);
  await fixture.advance(45_000);
  assert.match(texts[1], /^\[GD:[a-f0-9]{10}-[a-f0-9]{10}:T2:C1\] /);
  await fixture.advance(1600);
  await fixture.advance(45_000);
  await fixture.advance(45_000);
  assert.match(texts[2], /^\[GD:[a-f0-9]{10}-[a-f0-9]{10}:T2:N1\] /);
  assert.equal(new Set(texts.map(text => text.split(':T2')[0])).size, 1);
  await fixture.advance(1600);
  assert.deepEqual(fixture.events.at(-1).payload.steps, ['Initial', 'Continued', 'Nudged']);
});

test('Shared v7 web and native process cards respect single-line, multiline and user collapse state', () => {
  const {renderThinkingSeg} = createWorkspaceView({
    UI: {R:React, h:React.createElement, Icon:() => null}, Widgets:{}, store:{state:{}}, adapter:{web:true}
  });
  const expandedThinking = {};
  const ctx = {
    openedThinkingKeys:new Set(),
    toggleExpandedThinking(runId,key,open) {
      assert.equal(runId,'run');
      expandedThinking[key]=open;
    }
  };
  const render = ev => renderThinkingSeg({key:ev.itemId || 'step',ev,disp:resolveStepDisplay(ev)},
    {run:{runId:'run'},ctx,expandedThinking});
  const { stream, events } = createStream();
  stream.update(snapshot('One line'));
  const staticRow = render(events.at(-1));
  assert.equal(staticRow.type,'div');
  assert.equal(staticRow.props.className,'asub-think-static');
  assert.match(staticRow.props.children.props.children,/One line/);
  stream.update(snapshot('First line\nSecond line'));
  const multiLine=render(events.at(-1));
  assert.equal(multiLine.type,'details');
  assert.equal(multiLine.props.open,true);
  assert.equal(multiLine.props['data-kind'],'process');
  const [summary,body]=multiLine.props.children;
  assert.match(summary.props.children[0].props.children,/过程/);
  assert.deepEqual(body.props.children.map(row=>row.props.children),['First line','Second line']);
  summary.props.onClick({preventDefault(){}});
  assert.equal(render(events.at(-1)).props.open,undefined);
  render(events.at(-1)).props.children[0].props.onClick({preventDefault(){}});
  assert.equal(render(events.at(-1)).props.open,true);
  stream.update(snapshot('First line\nSecond line', 'Latest'));
  assert.equal(resolveStepDisplay(events.at(-1)).summaryText, 'Latest (2 步)');

  // Claude/Codex true reasoning stays labeled "思考" and defaults to collapsed
  const claudeThinking = { itemId: 'th:1', type: 'thinking_done', status: 'done', payload: { text: 'Deep analysis\nMore details' } };
  const claudeDisp = resolveStepDisplay(claudeThinking);
  assert.equal(claudeDisp.pillLabel, '思考');
  assert.equal(claudeDisp.defaultOpen, false);
  const claudeCard=render(claudeThinking);
  assert.equal(claudeCard.type,'details');
  assert.equal(claudeCard.props['data-kind'],'thinking');
  assert.equal(claudeCard.props.open,undefined);
});

const cli = fileURLToPath(new URL('../dist/gemini-ax-reader', import.meta.url));
test('compiled Swift CLI handles help, invalid arguments, an unmatched tag and a closed stdout pipe', {
  skip: process.platform !== 'darwin' || !existsSync(cli)
}, async () => {
  const run = args => {
    const res = spawnSync(cli, args, { timeout: 3000, encoding: 'utf8' });
    assert.ifError(res.error);
    assert.equal(res.stderr, '');
    return res;
  };
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: gemini-ax-reader --tag/);
  for (const invalid of [[], ['--tag'], ['--tag', '--turn'], ['--tag', 'tag', '--turn', '0'], ['--tag', 'tag', '--timeout-ms', '-1']]) {
    const res = run(invalid);
    assert.equal(res.status, 64);
    assert.equal(JSON.parse(res.stdout).ok, false);
  }
  const unmatched = run(['--tag', `NONEXISTENT-${randomUUID()}`]);
  assert.equal(unmatched.status, 0);
  assert.equal(JSON.parse(unmatched.stdout).matched, false);
  const byPid = run(['--tag', `NONEXISTENT-${randomUUID()}`, '--pid', String(process.pid)]);
  assert.equal(byPid.status, 0);
  assert.equal(byPid.signal, null);
  assert.equal(JSON.parse(byPid.stdout).matched, false);
  const selectedByPid = run(['--selected-conversation', '--pid', String(process.pid)]);
  assert.equal(selectedByPid.status, 0);
  assert.equal(selectedByPid.signal, null);
  const selectedJson = JSON.parse(selectedByPid.stdout);
  assert.equal(typeof selectedJson.ok, 'boolean');
  assert.equal(selectedJson.convId, '');
  assert.equal(selectedJson.tagMatched, false);
  assert.equal(selectedJson.timedOut, false);
  const closed = spawn(cli, ['--help'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000 });
  closed.stdout.destroy();
  assert.deepEqual(await once(closed, 'close'), [0, null]);
});

test('Swift scanner covers collapsed and multiple disclosures, continued turns and long narrow windows with mock AX nodes', {
  skip: process.platform !== 'darwin', timeout: 330_000
}, t => {
  const swiftc = existsSync('/usr/bin/swiftc') ? '/usr/bin/swiftc' : 'swiftc';
  if (spawnSync(swiftc, ['--version'], { timeout: 10_000 }).status !== 0) return t.skip('swiftc unavailable');
  const dir = mkdtempSync(join(tmpdir(), 'agy-ax-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'fixture');
  const source = fileURLToPath(new URL('../src/backends/gemini-desktop/ax-thinking-reader.swift', import.meta.url));
  const fixture = fileURLToPath(new URL('./fixtures/gemini-ax-thinking.swift', import.meta.url));
  const compile = spawnSync(swiftc, ['-Onone', '-parse-as-library', '-D', 'AX_THINKING_FIXTURE', '-module-cache-path',
    join(dir, 'swift-cache'), source, fixture, '-o', binary], { timeout: 300_000, encoding: 'utf8' });
  assert.ifError(compile.error);
  assert.equal(compile.status, 0, compile.stderr);
  const res = spawnSync(binary, [], { timeout: 3000, encoding: 'utf8' });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Gemini AX fixture checks passed/);
});

test('selected reader accepts a missing driver signal and ignores late successful output after abort', async () => {
  const { calls, execute } = mockChildExecution();
  const read = createGeminiSelectedConversationReader({ platform: 'darwin', binary: process.execPath, execute });
  const ok = JSON.stringify({ ok: true, convId: 'c_real', found: true });
  const withoutSignal = read({ pid: 321, signal: null });
  assert.equal(calls[0].options.signal, undefined);
  calls[0].respond(null, ok);
  assert.equal((await withoutSignal)?.convId, 'c_real');

  const controller = new AbortController();
  const pending = read({ pid: 321, signal: controller.signal, bypassCache: true });
  controller.abort();
  calls[1].respond(null, ok);
  assert.equal(await pending, null);
  assert.equal(await read({ pid: 321, signal: controller.signal, bypassCache: true }), null);
  assert.equal(calls.length, 2);
});

test('selected conversation reader passes flags safely and settles errors without throwing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-selected-reader-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'reader');
  const { calls, execute } = mockChildExecution();
  const reader = createGeminiSelectedConversationReader({ platform: 'darwin', binary, execute, gate: null });
  assert.equal(await reader({ pid: 321, shortTag: 'abc123' }), null);
  writeFileSync(binary, 'mock reader');
  assert.equal(await createGeminiSelectedConversationReader({ platform: 'linux', binary, execute })({ pid: 321 }), null);
  assert.equal(calls.length, 0);

  const p1 = reader({ pid: 321, shortTag: 'abc123', timeoutMs: 1200 });
  assert.deepEqual(calls[0].args, ['--selected-conversation', '--timeout-ms', '1100', '--pid', '321', '--tag', 'abc123']);
  calls[0].respond(null, JSON.stringify({ ok: true, convId: 'c_target', title: '任务书执行与交付', windowTitle: 'Gemini — 任务书执行与交付', tagMatched: false, timedOut: false }));
  assert.equal((await p1)?.convId, 'c_target');

  const p2 = reader({ pid: 321, timeoutMs: 900 });
  assert.deepEqual(calls[1].args, ['--selected-conversation', '--timeout-ms', '800', '--pid', '321']);
  calls[1].respond(null, JSON.stringify({ ok: true, convId: '', timedOut: true }));
  assert.equal(await p2, null);

  const p3 = reader({ pid: 321 });
  calls[2].child.emit('error', Object.assign(new Error('spawn denied'), { code: 'EACCES' }));
  assert.equal(await p3, null);
});

test('GeminiDesktopBackend settles dispatch tool card to error when dispatchNewTask or replyToConversation fails', async t => {
  for (const scenario of [
    { turn: 1, isResume: false, expectedName: 'gemini_desktop_dispatch', expectedTarget: '(failed)', expectedErr: 'dispatch boom' },
    { turn: 2, isResume: true, expectedName: 'gemini_desktop_resume', expectedTarget: 'conv_dup_1', expectedErr: 'Could not confirm target conversation' }
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'agy-gemini-dispatch-err-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const events = [];
    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root),
      thinkingReader: null, isScreenLocked: async () => false,
      driver: {
        async dispatchNewTask() { throw new Error('dispatch boom'); },
        async replyToConversation() { return { ok: false, code: 'conversation-not-found', error: 'Could not confirm target conversation' }; },
        async stopConversation() { return { ok: true, stopped: true }; }
      },
      adminClient: {
        paths: { eventsJsonl: join(root, 'mac-events.jsonl') },
        async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
        async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
      }
    });
    await assert.rejects(
      backend.execute({
        sessionId: 'session-err123',
        runId: `run-err-${scenario.turn}`,
        turn: scenario.turn,
        isResume: scenario.isResume,
        backendSessionId: scenario.isResume ? 'conv_dup_1' : undefined,
        prompt: 'follow up',
        permission: 'read-only',
        model: 'neon',
        effectiveCwd: root,
        signal: new AbortController().signal,
        registerAbortHandler() {},
        async onBackendSessionId() {},
        async onUsage() {},
        onEvent: ev => events.push(ev),
        onStatusLine() {}
      }),
      err => err.message.includes(scenario.expectedErr)
    );
    const dispatchEvents = events.filter(ev => ev.itemId === `dispatch:${scenario.turn}`);
    assert.deepEqual(dispatchEvents.map(ev => [ev.type, ev.status]), [
      ['tool_call', 'running'],
      ['tool_call_update', 'error']
    ]);
    assert.equal(dispatchEvents[1].payload.name, scenario.expectedName);
    assert.equal(dispatchEvents[1].payload.target, scenario.expectedTarget);
    assert.equal(dispatchEvents[1].payload.isError, true);
    assert.match(dispatchEvents[1].payload.error, new RegExp(scenario.expectedErr));
  }
});

test('GeminiThinkingPoller auto-expands at most once per turn, schedules a quick follow-up read, and stays read-only on captureFinal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const readerCalls = [];
  const snapshots = [];
  const poller = new GeminiThinkingPoller({
    tryWithGuiLock: async fn => ({ acquired: true, value: await fn() }),
    shortTag: 'abc123',
    turn: 1,
    signal: new AbortController().signal,
    canRead: () => true,
    onSnapshot: s => snapshots.push(s),
    reader: async args => {
      readerCalls.push({ autoExpand: args.autoExpand });
      if (readerCalls.length === 1) {
        return { ok: true, matched: true, expanded: false, autoExpanded: true, hasStop: true, thinkingTitle: 'Thinking it through', steps: [] };
      }
      if (readerCalls.length === 2) {
        return { ok: true, matched: true, expanded: true, autoExpanded: false, hasStop: true, thinkingTitle: 'Thinking it through', steps: ['第一步', '第二步'] };
      }
      return { ok: true, matched: true, expanded: false, autoExpanded: false, hasStop: true, thinkingTitle: 'Thinking it through', steps: [] };
    }
  });
  poller.start();
  await poller.inflight;
  assert.equal(readerCalls.length, 1);
  assert.equal(readerCalls[0].autoExpand, true);
  // Quick 250ms follow-up read captures newly expanded steps without re-sending autoExpand
  t.mock.timers.tick(250);
  await poller.inflight;
  assert.equal(readerCalls.length, 2);
  assert.equal(readerCalls[1].autoExpand, false);
  assert.deepEqual(snapshots[1].steps, ['第一步', '第二步']);
  // Even if user later collapses disclosure, subsequent periodic polls never auto-expand again
  t.mock.timers.tick(1600);
  await poller.inflight;
  assert.equal(readerCalls.length, 3);
  assert.equal(readerCalls[2].autoExpand, false);
  // captureFinal is always strictly read-only
  const finalPromise = poller.captureFinal();
  await poller.inflight;
  await finalPromise;
  assert.equal(readerCalls.at(-1).autoExpand, false);
  poller.stop();
});

test('stepLimitPaused auto-continue failure does not consume quota or advance lastRealProgressAt', async t => {
  const texts = [];
  let replyAttempt = 0;
  let inspectCount = 0;
  const fixture = await backendFixture(t, async () => snapshot('Initial'), {
    turn: 2,
    driver: {
      async replyToConversation({ text }) {
        texts.push(text);
        if (texts.length === 1) return { ok: true, submitted: true };
        replyAttempt += 1;
        if (replyAttempt === 1) return { ok: false, code: 'conversation-busy', error: 'Conversation is still running' };
        if (replyAttempt === 2) throw new Error('transient AX timeout');
        return { ok: true, submitted: true };
      },
      async getSidebar() { return [{ convId: 'fixture', status: 'Ready' }]; },
      async inspectConversation() {
        inspectCount += 1;
        return { ok: true, parsed: { stepLimitPaused: replyAttempt < 3 } };
      }
    }
  });
  assert.match(texts[0], /^\[GD:[a-f0-9]{10}-[a-f0-9]{10}:T2\] /);
  // First stepLimitPaused at +45s: fails with conversation-busy -> must NOT consume C1 or refresh lastRealProgressAt
  await fixture.advance(45_000);
  assert.equal(replyAttempt, 1);
  assert.match(texts[1], /^\[GD:[a-f0-9]{10}-[a-f0-9]{10}:T2:C1\] /);
  // Because lastRealProgressAt was NOT falsely refreshed, the very next 18s AX poll retries immediately (not 45s later)
  await fixture.advance(18_000);
  assert.equal(replyAttempt, 2);
  assert.match(texts[2], /^\[GD:[a-f0-9]{10}-[a-f0-9]{10}:T2:C1\] /, 'transient error retry must still send C1, not C2');
  // Next 18s AX poll succeeds and still sends C1
  await fixture.advance(18_000);
  assert.equal(replyAttempt, 3);
  assert.match(texts[3], /^\[GD:[a-f0-9]{10}-[a-f0-9]{10}:T2:C1\] /, 'successful retry after failures must still send C1, not C2');
  assert.equal(inspectCount, 3);
  assert.equal(new Set(texts.map(text => text.split(':T2')[0])).size, 1);
});

test('parseSidebar and stripSidebarStatusSuffix handle English and Chinese status suffixes with ASCII/CJK commas', () => {
  const tree = [
    '- [10] AXButton (Task A, Needs attention) [id=sidebar.conversation.c1]',
    '- [11] AXButton (任务 B，需要注意) [id=sidebar.conversation.c2]',
    '- [12] AXButton (任务 C, 需要处理) [id=sidebar.conversation.c3]',
    '- [13] AXButton (任务 D，进行中) [id=sidebar.conversation.c4]',
    '- [14] AXButton (任务 E, 运行中) [id=sidebar.conversation.c5]',
    '- [15] AXButton (任务 F，就绪) [id=sidebar.conversation.c6]',
    '- [16] AXButton (任务 G, 已完成) [id=sidebar.conversation.c7]',
    '- [17] AXButton (Task H, In progress) [id=sidebar.conversation.c8]',
    '- [18] AXButton (Task I, Ready) [id=sidebar.conversation.c9]'
  ].join('\n');
  const rows = parseSidebar(tree);
  assert.deepEqual(
    rows.map(r => [r.convId, r.title, r.status]),
    [
      ['c1', 'Task A', 'Needs attention'],
      ['c2', '任务 B', 'Needs attention'],
      ['c3', '任务 C', 'Needs attention'],
      ['c4', '任务 D', 'In progress'],
      ['c5', '任务 E', 'In progress'],
      ['c6', '任务 F', 'Ready'],
      ['c7', '任务 G', 'Ready'],
      ['c8', 'Task H', 'In progress'],
      ['c9', 'Task I', 'Ready']
    ]
  );
  assert.equal(stripSidebarStatusSuffix('任务 B，需要注意'), '任务 B');
  assert.equal(stripSidebarStatusSuffix('任务 C, 需要处理'), '任务 C');
  assert.equal(stripSidebarStatusSuffix('任务 D，进行中'), '任务 D');
  assert.equal(stripSidebarStatusSuffix('任务 E, 运行中'), '任务 E');
  assert.equal(stripSidebarStatusSuffix('任务 F，就绪'), '任务 F');
  assert.equal(stripSidebarStatusSuffix('任务 G, 已完成'), '任务 G');
  assert.equal(stripSidebarStatusSuffix('Task A, Needs attention'), 'Task A');
});

test('CuaGeminiDriver refuses skipFocus fast path when wantTitle is empty and falls back to focusConversation', async () => {
  let sidebarScans = 0;
  let running = false;
  let draft = false;
  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        sidebarScans += 1;
        return { tree_markdown: '- [25] AXButton (Unique Task, Ready) [id=sidebar.conversation.c_target]' };
      }
      if (opts.query === 'Try again') return { tree_markdown: '' };
      return {
        tree_markdown: [
          '- [1] AXWindow "Gemini — Unique Task"',
          '- [2] AXTextArea (What’s next?)',
          ...(running ? ['- [3] AXButton (Stop response) [id=stop_button]'] : []),
          ...(draft ? ['- [4] AXButton (Send) [id=send_button]'] : [])
        ].join('\n')
      };
    },
    async click(index) {
      if (index === 4) { running = true; draft = false; }
      else if (index === 3) { running = false; }
    },
    async setValue() { draft = true; }
  };
  const clock = { time: 0 };
  const driver = new CuaGeminiDriver({
    readSelectedConversation: async () => ({
      ok: true,
      convId: 'c_target',
      title: '',
      windowTitle: '',
      tagMatched: true,
      timedOut: false
    })
  });
  driver.cachedWindow = { pid: 1234, windowId: 20 };
  driver.cursorDisabled = true;
  driver.ensureIpPreflight = () => ({ ok: true });
  driver.callCua = async (tool, { script }) => {
    assert.equal(tool, 'run_script');
    const value = await runInNewContext('(async () => {\n' + script + '\n})()', {
      Date: { now: () => clock.time },
      cua: {
        getApp: async () => app,
        sleep: async ms => { clock.time += ms; }
      }
    });
    return { value };
  };

  // Because title and windowTitle are both empty, fast path MUST NOT skipFocus — it must fall back to focusConversation
  const insp = await driver.inspectConversation({ convId: 'c_target', shortTag: 'tag1' });
  assert.equal(insp.ok, true);
  assert.ok(sidebarScans >= 1, 'inspectConversation must fall back to focusConversation when wantTitle is empty');

  const beforeReplyScans = sidebarScans;
  const rep = await driver.replyToConversation({ convId: 'c_target', text: 'hello', shortTag: 'tag1' });
  assert.equal(rep.ok, true);
  assert.equal(rep.submitted, true);
  assert.ok(sidebarScans > beforeReplyScans, 'replyToConversation must fall back to focusConversation when wantTitle is empty');

  const beforeStopScans = sidebarScans;
  const stopped = await driver.stopConversation({ convId: 'c_target', shortTag: 'tag1' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.ok(sidebarScans > beforeStopScans, 'stopConversation must fall back to focusConversation when wantTitle is empty');
});

test('skipFocus fast path does not misclassify titles containing the word "selected" as sidebar selection drift', async () => {
  let draft = false;
  let sidebarScans = 0;
  const app = {
    async getState({ query }) {
      if (query === 'AXButton') {
        sidebarScans += 1;
        return {
          tree_markdown: [
            '- [10] AXButton (Review selected files) [id=sidebar.conversation.c_sel_1]',
            '- [11] AXButton (Review selected files) [id=sidebar.conversation.c_sel_2]'
          ].join('\n')
        };
      }
      return {
        tree_markdown: [
          '- [1] AXWindow "Gemini — Review selected files"',
          '- [2] AXButton (Tab) [selected=true]',
          '- [3] AXTextArea (What’s next?)',
          ...(draft ? ['- [4] AXButton (Send) [id=send_button]'] : [])
        ].join('\n')
      };
    },
    async click(index) { if (index === 4) draft = false; },
    async setValue() { draft = true; }
  };
  const clock = { time: 0 };
  const driver = new CuaGeminiDriver({
    readSelectedConversation: async () => ({
      ok: true,
      convId: 'c_sel_1',
      title: 'Review selected files',
      windowTitle: 'Gemini — Review selected files',
      tagMatched: false,
      timedOut: false
    })
  });
  driver.cachedWindow = { pid: 1234, windowId: 20 };
  driver.cursorDisabled = true;
  driver.ensureIpPreflight = () => ({ ok: true });
  driver.callCua = async (tool, { script }) => {
    assert.equal(tool, 'run_script');
    const value = await runInNewContext('(async () => {\n' + script + '\n})()', {
      Date: { now: () => clock.time },
      cua: { getApp: async () => app, sleep: async ms => { clock.time += ms; } }
    });
    return { value };
  };
  const rep = await driver.replyToConversation({ convId: 'c_sel_1', text: 'check again', shortTag: 'sel123' });
  assert.equal(rep.ok, true);
  assert.equal(rep.submitted, true);
  assert.equal(sidebarScans, 0, 'duplicate-title fast path must succeed without false selection-drifted fallback');
});

for (const stepLimitPaused of [true,false]) {
  test('ambiguous busy cannot repeat a '+(stepLimitPaused?'continue':'delivery nudge'),async t=>{
    const sent=[];
    const fixture=await backendFixture(t,async()=>snapshot('Initial'),{turn:2,driver:{
      async replyToConversation({text}){
        sent.push(text);
        if(sent.length===1)return {ok:true,submitted:true};
        return {ok:false,code:'conversation-busy',sendState:'unknown'};
      },
      async getSidebar(){return [{convId:'fixture',status:'Ready'}]},
      async inspectConversation(){return {ok:true,parsed:{stepLimitPaused}}}
    }});
    for(let i=0;i<6;i++) await fixture.advance(45_000);
    assert.match(sent[1],stepLimitPaused?/:C1\]/:/:N1\]/);
    assert.equal(sent.length,2);
  });
}

for (const stepLimitPaused of [true, false]) {
  test('delivery while an automatic '+(stepLimitPaused?'continuation':'nudge')+' is queued prevents a late send', async t => {
    const gui = new CuaGeminiDriver();
    const gate = Promise.withResolvers();
    const busy = gui.withGuiLock(() => gate.promise);
    let sent = 0;
    gui._replyTaskTextUnlocked = gui._runOnConversationUnlocked = async () => {
      sent++;
      return { ok: true, submitted: true };
    };
    const fixture = await backendFixture(t, null, { driver: {
      getSidebar: async () => [{convId:'fixture',status:'Ready'}],
      inspectConversation: async () => ({ok:true,parsed:{stepLimitPaused}}),
      replyToConversation: args => gui.replyToConversation(args)
    } });
    try {
      await fixture.advance(45_000);
      if (!stepLimitPaused) await fixture.advance(45_000);
      assert.equal(gui._guiWaiters.length, 1);
      fixture.done();
      await flush();
      assert.equal(gui._guiWaiters.length, 0);
      assert.equal((await fixture.result).status,'completed');
    } finally {
      gate.resolve();
      await busy;
    }
    assert.equal(sent, 0);
  });
}

test('a late step-limit snapshot cannot continue after the answer was delivered', async t => {
  let sent = 0;
  const gate = Promise.withResolvers();
  const fixture = await backendFixture(t, null, {driver:{
    getSidebar: async () => [{convId:'fixture',status:'Ready'}],
    inspectConversation: () => gate.promise,
    async replyToConversation() { sent++; return {ok:true,submitted:true}; }
  }});
  await fixture.advance(45_000);
  fixture.done();
  gate.resolve({ok:true,parsed:{stepLimitPaused:true}});
  await flush();
  assert.equal((await fixture.result).status,'completed');
  assert.equal(sent,0);
});

test('valid delivery cancels a queued getSidebar immediately, cleans up abort listeners, and prevents late nudges', async t => {
  const { getEventListeners } = await import('node:events');
  const cua = new CuaGeminiDriver();
  const holdLock = Promise.withResolvers();
  const sidebarSignals = [];
  const nudges = [];
  let lockHolder = null;
  let sidebarCalls = 0;
  let sidebarRanAfterQueue = 0;
  let inspectCalls = 0;

  try {
    const fixture = await backendFixture(t, null, {
      driver: {
        async getSidebar({ queueSignal: signal } = {}) {
          sidebarCalls += 1;
          sidebarSignals.push(signal);
          if (sidebarCalls === 1) {
            return [{ convId: 'fixture', status: 'Ready' }];
          }
          const pending = cua.withGuiLock(async () => {
            sidebarRanAfterQueue += 1;
            return [{ convId: 'fixture', status: 'Ready' }];
          }, signal);
          return await pending;
        },
        async inspectConversation() {
          inspectCalls += 1;
          return { ok: true, parsed: { running: false } };
        },
        async replyToConversation({ text }) {
          nudges.push(text);
          return { ok: true, submitted: true };
        }
      }
    });

    let settled = null;
    fixture.result.then(res => { settled = res; });

    // First idle check arms idleConfirmCount=1 so the next check would trigger a nudge if not cancelled.
    await fixture.advance(45_000);
    assert.equal(sidebarCalls, 1);
    assert.equal(inspectCalls, 1);
    assert.equal(nudges.length, 0);
    if (sidebarSignals[0]) {
      assert.equal(getEventListeners(sidebarSignals[0], 'abort').length, 0);
    }

    // Hold the GUI lock so the second getSidebar deterministically queues on _guiWaiters.
    lockHolder = cua.withGuiLock(async () => {
      await holdLock.promise;
    });

    await fixture.advance(45_000);
    const queuedSignal = sidebarSignals[1];
    assert.equal(sidebarCalls, 2);
    assert.equal(cua._guiWaiters.length, 1);
    assert.equal(sidebarRanAfterQueue, 0);
    assert.ok(queuedSignal, 'queued getSidebar must receive an AbortSignal');
    assert.ok(getEventListeners(queuedSignal, 'abort').length >= 1, 'queued waiter should attach an abort listener');

    // Deliver valid RESULT.md + DONE.json while the GUI lock is still held.
    fixture.done();
    for (let i = 0; i < 4 && !settled; i++) await flush();

    assert.deepEqual(
      settled,
      { status: 'completed', finalText: 'final result' },
      'valid delivery must return immediately without waiting for the queued getSidebar lock'
    );
    assert.equal(cua._guiWaiters.length, 0, 'queued getSidebar waiter must be removed on delivery');
    assert.equal(sidebarRanAfterQueue, 0);
    assert.equal(queuedSignal.aborted, true, 'queued getSidebar signal must be aborted on delivery');
    assert.equal(getEventListeners(queuedSignal, 'abort').length, 0, 'abort listener on queued getSidebar signal must be cleaned up');
    assert.equal(fixture.watcher.close.mock.callCount(), 1);
    assert.equal(inspectCalls, 1);
    assert.equal(nudges.length, 0);

    // Release the queue and advance time well past another nudge window: no late inspect or nudge may fire.
    holdLock.resolve();
    await lockHolder;
    assert.equal(cua._guiLocked, false);

    await fixture.advance(120_000);
    fixture.abort();
    await flush();

    assert.equal(sidebarRanAfterQueue, 0);
    assert.equal(sidebarCalls, 2);
    assert.equal(inspectCalls, 1);
    assert.equal(nudges.length, 0);
    assert.deepEqual(await fixture.result, { status: 'completed', finalText: 'final result' });
  } finally {
    holdLock.resolve();
    await lockHolder?.catch(() => {});
  }
});

for (const outcome of ['inline', 'conflict', 'abort']) {
  test('queued probe ignores partial and foreign receipts, then handles ' + outcome, async t => {
    const gui = new CuaGeminiDriver();
    const gate = Promise.withResolvers();
    const busy = gui.withGuiLock(() => gate.promise);
    gui._execScriptUnlocked = async () => { throw Error('unexpected desktop access'); };
    const f = await backendFixture(t, null, {driver:{ getSidebar: args => gui.getSidebar(args) }});
    const resultPath = join(f.outbox, 'RESULT.md');
    try {
      await f.advance(45_000);
      for (const receipt of [{handoff_nonce:'foreign', result_markdown:'wrong'}, {}]) {
        f.receipt(receipt);
        f.emit('DONE.json');
        await flush();
        assert.equal(gui._guiWaiters.length,1);
        assert.ok(!existsSync(resultPath));
      }
      if (outcome === 'conflict') writeFileSync(resultPath, 'original');
      f.receipt({result_markdown:'inline answer'});
      f.emit('DONE.json');
      assert.equal(gui._guiWaiters.length, 0);
      if (outcome !== 'conflict') assert.ok(!existsSync(resultPath), 'watcher must not publish');
      if (outcome === 'abort') f.abort();
      const result = await f.result;
      if (outcome === 'conflict') {
        assert.equal(result.errorCode,'delivery-conflict');
        assert.equal(readFileSync(resultPath,'utf8'),'original');
      } else if (outcome === 'abort') {
        assert.equal(result.status,'interrupted');
        assert.ok(!existsSync(resultPath));
      } else {
        assert.equal(result.status,'completed');
        assert.equal(result.finalText,'inline answer');
        assert.equal(readFileSync(resultPath,'utf8'),'inline answer');
      }
    } finally {
      gate.resolve();
      await busy;
    }
  });
}

test('recheck delivery on queue admission even before the filesystem notification', async t => {
  const gui = new CuaGeminiDriver();
  const gate = Promise.withResolvers();
  const busy = gui.withGuiLock(() => gate.promise);
  let sends = 0;
  gui._replyTaskTextUnlocked = gui._runOnConversationUnlocked = async () => {
    sends++;
    return {ok:true,submitted:true};
  };
  const f = await backendFixture(t, null, {driver:{
    getSidebar: async () => [{convId:'fixture',status:'Ready'}],
    inspectConversation: async () => ({ok:true,parsed:{stepLimitPaused:true}}),
    replyToConversation: args => gui.replyToConversation(args)
  }});
  await f.advance(45_000);
  assert.equal(gui._guiWaiters.length,1);
  f.receipt({result_markdown:'on disk'});
  gate.resolve();
  await busy;
  await flush();
  f.emit('DONE.json');
  assert.equal((await f.result).finalText,'on disk');
  assert.equal(sends,0);
});

test('delivery during an admitted inspection leaves its run signal and lock intact until it returns', async t => {
  const gui = new CuaGeminiDriver();
  const gate = Promise.withResolvers();
  let signals, active, sends = 0;
  gui._runOnConversationUnlocked = ({signal}) => { active = signal; return gate.promise; };
  const f = await backendFixture(t, null, {driver:{
    getSidebar: async () => [{convId:'fixture',status:'Ready'}],
    inspectConversation: args => { signals = args; return gui.inspectConversation(args); },
    replyToConversation: async () => { sends++; return {ok:true,submitted:true}; }
  }});
  try {
    await f.advance(45_000);
    f.done();
    await flush();
    assert.equal(signals.queueSignal.aborted,true);
    assert.equal(active,signals.signal);
    assert.equal(active.aborted,false);
    assert.equal(gui._guiLocked,true);
  } finally {
    gate.resolve({ok:true,md:''});
  }
  assert.equal((await f.result).status,'completed');
  assert.equal(gui._guiLocked,false);
  assert.equal(sends,0);
});


for (const proof of ['DONE.json', 'unrelated.md']) {
  test('delivery proof emitted during run shutdown: ' + proof, async t => {
    const f = await backendFixture(t, null, {onRevoke() {
      f.tool('end', 'unrelated.md');
      if (proof === 'DONE.json') f.tool('end', proof);
    }});
    f.receipt({result_markdown: 'inline'});
    f.emit('DONE.json');
    assert.equal((await f.result).status, 'completed');
    assert.equal(f.events.some(ev => ev.type === 'delivery_warning'), proof !== 'DONE.json');
    assert.equal(f.events.some(ev => ev.payload?.target?.endsWith('unrelated.md')), false);
    assert.equal(f.statuses.at(-1)[1], 'done');
  });
}

for (const variant of ['run', 'handoff', 'other bytes', 'missing']) {
  test('verified inline receipt — '+variant, async t => {
    const fixture = await backendFixture(t, async () => snapshot('A'), {bound:true});
    fixture.receipt({result_markdown:'本轮交付 🖼'});
    const bytes = readFileSync(join(fixture.outbox, 'DONE.json'));
    if (variant !== 'missing') fixture.tool('end', 'DONE.json', {
      target_hint:'DONE.json',
      delivery_kind: variant === 'run' ? 'run' : 'handoff',
      receipt_sha256: createHash('sha256').update(variant === 'other bytes' ? 'prior' : bytes).digest('hex')
    });
    fixture.emit('DONE.json');
    await flush();
    const result = await fixture.result;
    assert.equal(result.status,'completed');
    assert.equal(result.finalText,'本轮交付 🖼');
    assert.equal(fixture.events.some(e=>e.type==='delivery_warning'),['other bytes','missing'].includes(variant));
    assert.equal(fixture.events.some(e=>e.type.startsWith('tool_call') && e.itemId?.startsWith('mac:')),false);
    assert.equal(JSON.parse(readFileSync(join(fixture.outbox,'..','dispatch.json'))).metrics.receiptKind,
      ['run','handoff'].includes(variant) ? variant : undefined);
  });
}

for (const kind of ['native','cua']) for (const stepLimitPaused of [true,false]) {
  test('image verification on automatic '+kind+' '+(stepLimitPaused?'continue':'nudge'),async t=>{
    const win={pid:123,windowId:234};
    let sends=0, attempts=0;
    const sent=()=>{ sends++; return {ok:true,submitted:true}; };
    const gui=kind==='native'?createNativeDriver({
      cachedWindow:win,withGuiLock:fn=>fn(),ensureIpPreflight:async()=>{}
    },{runHelper:async cmd=>{assert.equal(cmd,'send');return sent();}})
      :new GuardedCuaDriver({checkSessionState:async()=>({ok:true,ready:true})});
    if (kind==='cua') {
      gui.cachedWindow=win;
      gui.ensureIpPreflight=gui.disableAgentCursor=async()=>{};
      gui._locateReplyConversationUnlocked=async()=>({ok:true,title:"task",win});
      t.mock.method(CuaGeminiDriver.prototype,'callCua',async(tool,args)=>{
        if (tool==='list_windows') return {windows:[{pid:123,window_id:234,bounds:{width:900,height:700}}]};
        return {value:args.script.includes('[GD:')?sent():{ok:true,title:'task',prepared:true}};
      });
    }
    const f=await backendFixture(t,null,{image:true,driver:{
      getSidebar:async()=>[{convId:'fixture',status:'Ready'}],
      inspectConversation:async()=>({ok:true,parsed:{stepLimitPaused}}),
      replyToConversation:args=>{ attempts++;return gui.replyToConversation(args); }
    }});
    const path=readFileSync(join(f.outbox,'..','TASK.md'),'utf8').match(/\/private\/tmp\/tensa-view-[a-f0-9/]+\.png/)[0];
    t.after(()=>rmSync(join(path,'../..'),{recursive:true,force:true}));
    if (stepLimitPaused) chmodSync(path,0o644);
    else writeFileSync(path,'changed');
    for (let i=0;i<4;i++) await f.advance(45000);
    assert.equal(sends,0);
    assert.equal(attempts,1);
    assert.equal((await f.result).errorCode,'image-temp-tampered');
  });
}
