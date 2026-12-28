import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { buildTaskBrief, createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { canonicalPayloadForHmac, MacAgentEventsTailer } from '../src/backends/gemini-desktop/mac-agent-client.mjs';
import { GeminiThinkingPoller, GeminiThinkingStream } from '../src/backends/gemini-desktop/thinking-stream.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

const runId = 'run-m1';
const runToken = 'fixture-token-m1';
const runSecret = 'fixture-secret-m1';

function tempRoot(context) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-gd-m1-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function appendEvent(path, fields, secret = runSecret) {
  const event = { run_id: runId, tool: 'fs_read', phase: 'end', status: 'ok', ...fields };
  const mac = createHmac('sha256', secret).update(canonicalPayloadForHmac(event)).digest('hex');
  appendFileSync(path, JSON.stringify({ ...event, mac }) + '\n');
}

function fixture(context, options = {}) {
  const root = tempRoot(context);
  const eventsPath = join(root, 'mac-events.jsonl');
  const events = [];
  const statuses = [];
  const log = (fields, secret) => appendEvent(eventsPath, fields, secret);
  let outbox, delivery, notify;
  const file = name => join(outbox, '..', name);
  const deliver = () => {
    writeFileSync(join(outbox, 'DONE.json'), JSON.stringify({ ...delivery, status: 'completed', result_markdown: 'answer' }));
    notify('change', 'DONE.json');
  };
  const dispatch = context.mock.fn(async () => {
    await options.onDispatch?.();
    return { ok: true, submitted: true, convId: 'conversation', started: true };
  });
  const revoke = context.mock.fn(async () => {
    options.onRevoke?.({ root, outbox, log });
    return { state: 'drained', still_alive: [], in_flight_calls: 0 };
  });
  const backend = createGeminiDesktopBackend({
    budgetClock: { nowMono: () => Date.now() },
    paths: getDataPaths(root), thinkingReader: options.thinkingReader ?? null,
    isScreenLocked: async () => false, notify() {},
    driver: {
      dispatchNewTask: dispatch,
      async getSidebar() { return [{ convId: 'conversation', status: 'Needs attention' }]; },
      async inspectConversation() { return { ok: true, parsed: { action: 'fs_read', popupCount: 1 } }; }
    },
    adminClient: {
      paths: { eventsJsonl: eventsPath },
      async issueRun(request) {
        outbox = request.outboxDir;
        delivery = request.delivery;
        return options.issued ?? { run_token: runToken, run_secret: runSecret };
      },
      renewRun: options.renewRun, revokeRun: revoke
    },
    watchOutbox(dir, callback) {
      notify = callback;
      if (!options.waitForDelivery) deliver();
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });
  const execute = () => backend.execute({
    sessionId: 'session-m1', runId, turn: 1, effectiveCwd: root, permission: 'read-only', prompt: 'review', model: 'neon',
    signal: new AbortController().signal, registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent: event => events.push(event), onStatusLine: (text, status) => statuses.push([text, status])
  });
  return {
    execute, dispatch, revoke, log, deliver, file, events, statuses, eventsPath,
    tools: () => events.filter(event => event.payload?.source === 'mac-agent-host'),
    telemetry: () => JSON.parse(readFileSync(file('dispatch.json'), 'utf8')).metrics.toolTelemetry
  };
}

test('stop drains signed workspace events without touching progress, thinking or screenshots', async context => {
  const finish = context.mock.method(GeminiThinkingStream.prototype, 'finish');
  const now = context.mock.method(Date, 'now');
  const stop = MacAgentEventsTailer.prototype.stop;
  let screenshotReads = 0;
  let clockReads = 0;
  let finishCount;
  context.mock.method(MacAgentEventsTailer.prototype, 'stop', function () {
    const receive = this.onVerifiedEvent;
    this.onVerifiedEvent = event => {
      const screenshots = event.screenshots;
      if (screenshots) Object.defineProperty(event, 'screenshots', { get() { screenshotReads++; return screenshots; } });
      const before = now.mock.callCount();
      receive(event);
      clockReads += now.mock.callCount() - before;
    };
    return stop.call(this);
  });
  const run = fixture(context, {
    thinkingReader: async () => null,
    onRevoke({ root, outbox, log }) {
      finishCount = finish.mock.callCount();
      log({ call_id: 'read', phase: 'start' });
      log({ call_id: 'read' });
      log({ call_id: 'read' });
      log({ call_id: 'shell', tool: 'run_shell', exit_code: 0, screenshots: [{ path: 'shot.png' }] });
      log({ call_id: 'job', tool: 'job_start', status: 'started', job_id: 'job-1' });
      log({ call_id: 'other', tool: 'job_start', phase: 'job_end', job_id: 'job-1', status: 'done' });
      log({ call_id: 'receipt', delivery_kind: 'run' });
      log({ call_id: 'progress', tool: 'subagent_progress' });
      log({ call_id: 'done', tool: 'fs_write', target_hint: join(outbox, 'DONE.json') });
      log({ call_id: 'result', tool: 'fs_write', target_hint: relative(root, join(outbox, 'RESULT.md')) });
      log({ call_id: 'unrelated', phase: 'heartbeat' });
      log({ call_id: 'wrong-run', run_id: 'other' });
      log({ call_id: 'bad-signature' }, 'wrong-key');
      appendFileSync(run.eventsPath, 'bad json\n');
    }
  });
  assert.deepEqual(await run.execute(), { status: 'completed', finalText: 'answer' });
  assert.deepEqual(run.tools().map(event => [event.itemId, event.type, event.status]), [
    ['mac:read', 'tool_call', 'running'], ['mac:read', 'tool_call_update', 'ok'],
    ['mac:shell', 'tool_call_update', 'ok'], ['mac:job', 'tool_call_update', 'running'], ['mac:job', 'tool_call_update', 'ok']
  ]);
  assert.equal(run.events.some(event => event.type === 'delivery_warning'), false);
  assert.equal(run.statuses.at(-1)[1], 'done');
  assert.equal(finish.mock.callCount(), finishCount);
  assert.equal(screenshotReads, 0);
  assert.equal(clockReads, 0);
  assert.deepEqual(run.telemetry(), {
    verifiedToolCalls: 3, lateToolEvents: 5, signatureFailures: 1, parseErrors: 1, readErrors: 0, renewFailures: 0
  });
});

test('late tool start cannot clear a pending approval on a conflicting delivery', async context => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_000_000 });
  const run = fixture(context, { waitForDelivery: true, onRevoke: ({ log }) => log({ call_id: 'late', phase: 'start' }) });
  const result = run.execute();
  await flush();
  context.mock.timers.tick(22_500);
  await flush();
  assert.equal(run.statuses.at(-1)[1], 'waiting_approval');
  writeFileSync(run.file('outbox/RESULT.md'), 'conflict');
  run.deliver();
  assert.equal((await result).errorCode, 'delivery-conflict');
  assert.equal(run.tools()[0].itemId, 'mac:late');
  assert.equal(run.statuses.at(-1)[1], 'waiting_approval');
});

test('final poll captures events written during captureFinal before revocation', async context => {
  let observed;
  const run = fixture(context, { thinkingReader: async () => null, onRevoke() { observed = run.tools(); } });
  context.mock.method(GeminiThinkingPoller.prototype, 'captureFinal', async () => run.log({ call_id: 'final' }));
  await run.execute();
  assert.equal(observed[0].itemId, 'mac:final');
  assert.equal(run.telemetry().lateToolEvents, 0);
});

test('tool updates preserve original status, exit code and bounded redacted errors', async context => {
  const failures = ['error', 'failed', 'denied', 'blocked', 'timeout', 'timed_out', 'cancelled', 'canceled', 'aborted'];
  const success = ['ok', 'done', 'completed', 'success'];
  const run = fixture(context, { onDispatch() {
    for (const [index, status] of failures.entries()) {
      const key = ['error', 'error_summary', 'message'][index % 3];
      run.log({ call_id: status, status, [key]: `拒绝 ${runToken} ${runSecret} password=sensitive ${'x'.repeat(300)}` });
    }
    for (const status of [...success, 'started', 'running']) run.log({ call_id: status, status });
    run.log({ call_id: 'exit', status: 'success', exit_code: 7, message: 'exit 7' });
  } });
  await run.execute();
  const updates = run.tools();
  for (const [index, status] of failures.entries()) {
    const update = updates[index];
    assert.equal(update.status, 'error');
    assert.equal(update.payload.status, status);
    assert.match(update.payload.errorSummary, /^拒绝 <redacted> <redacted> password=<redacted> /);
    assert.equal(update.payload.errorSummary.length, 240);
  }
  assert.deepEqual(updates.slice(failures.length).map(event => event.status), ['ok', 'ok', 'ok', 'ok', 'running', 'running', 'error']);
  assert.equal(updates.at(-1).payload.status, 'success');
  assert.equal(updates.at(-1).payload.exitCode, 7);
  assert.equal(updates.at(-1).payload.errorSummary, 'exit 7');
});

test('read-only brief requires the token before tool routing and keeps it out of dispatch', async context => {
  const brief = buildTaskBrief({ permission: 'read-only', runToken, prompt: 'review', cwd: '/work', outboxDir: '/out' });
  assert.match(brief, /- \*\*Run Token \(`_run_token`\)\*\*: `fixture-token-m1`/);
  assert.match(brief, /所有工作区操作都必须携带本轮 `_run_token`.*fs_read.*fs_list.*fs_search/);
  assert.match(brief, /示例：`fs_read\(\{"path": "README.md", "_run_token": "fixture-token-m1"\}\)`/);
  assert.ok(brief.indexOf('_run_token') < brief.indexOf('STRICT READ-ONLY MODE'));
  assert.match(brief, /禁止用 Gemini\.app 内置文件阅读扩展替代 `@tensa-host`/);
  assert.doesNotMatch(brief, /when available/i);
  const run = fixture(context);
  await run.execute();
  assert.doesNotMatch(JSON.stringify(run.dispatch.mock.calls[0].arguments), /fixture-token-m1|_run_token/);
  assert.doesNotMatch(readFileSync(run.file('TASK.md'), 'utf8'), /fixture-token-m1/);
});

test('progress.json updates emit durable milestone events even without AX thinking stream', async context => {
  const run = fixture(context, {
    waitForDelivery: true,
    thinkingReader: null,
    onDispatch() {
      writeFileSync(run.file('outbox/progress.json'), JSON.stringify({ phase: 'running', message: '正在核对跨文件边界' }));
    }
  });
  const pending = run.execute();
  await new Promise(r => setTimeout(r, 80));
  run.deliver();
  assert.equal((await pending).status, 'completed');
  const milestones = run.events.filter(e => e.itemId?.startsWith('gdprog:') && e.payload?.milestone === true);
  assert.equal(milestones.length, 1);
  assert.equal(milestones[0].payload.text, '正在核对跨文件边界');
});

test('tailer counts unique verified events, signature, parsing and read errors without counting unrelated runs', async context => {
  const root = tempRoot(context);
  const eventsPath = join(root, 'events.jsonl');
  const received = [];
  const tailer = new MacAgentEventsTailer({ eventsPath, runId, runSecret, startFromZero: true,
    onVerifiedEvent: event => received.push(event.call_id) });
  appendEvent(eventsPath, { call_id: 'valid' });
  appendEvent(eventsPath, { call_id: 'valid' });
  appendEvent(eventsPath, { call_id: 'other', run_id: 'other' }, 'wrong-key');
  appendEvent(eventsPath, { call_id: 'bad' }, 'wrong-key');
  appendFileSync(eventsPath, 'invalid\n{"run_id":"run-m1"}\n');
  await tailer.stop();
  assert.deepEqual(received, ['valid']);
  const snapshot = tailer.stats();
  assert.deepEqual(snapshot, { verifiedEvents: 1, signatureFailures: 2, parseErrors: 1, readErrors: 0 });
  snapshot.verifiedEvents = 999;
  assert.equal(tailer.stats().verifiedEvents, 1);
  const unreadable = new MacAgentEventsTailer({ eventsPath: join(eventsPath, 'child'), runId, runSecret });
  await unreadable.stop();
  assert.equal(unreadable.stats().readErrors, 1);
});

test('invalid issued credentials fail before dispatch and revoke the incomplete grant', async context => {
  for (const issued of [{ run_token: runToken }, { run_token: runToken, run_secret: '  ' },
    { run_token: 42, run_secret: runSecret }, { run_token: '', run_secret: runSecret }]) {
    const run = fixture(context, { issued });
    await assert.rejects(run.execute(), { code: 'mac-agent-issue-failed' });
    assert.equal(run.dispatch.mock.callCount(), 0);
    assert.equal(run.revoke.mock.callCount(), 1);
  }
});

for (const retries of [false, true]) {
  test(`renewal failure retries once only while active: retry=${retries}`, async context => {
    context.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const renewRun = context.mock.fn(async () => { throw new Error('unavailable'); });
    const run = fixture(context, { renewRun, async onDispatch() {
      context.mock.timers.tick(600_000);
      await flush();
      assert.equal(renewRun.mock.callCount(), 1);
      if (retries) {
        context.mock.timers.tick(500);
        await flush();
        context.mock.timers.tick(1_000);
      }
    } });
    assert.equal((await run.execute()).status, 'completed');
    context.mock.timers.tick(600_000);
    assert.equal(renewRun.mock.callCount(), retries ? 2 : 1);
    assert.equal(run.telemetry().renewFailures, retries ? 2 : 1);
  });
}
