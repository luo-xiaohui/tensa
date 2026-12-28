import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { executeAppServer } from '../src/backends/codex/app-server.mjs';
import { createGeminiDesktopBackend, validateDone } from '../src/backends/gemini-desktop/index.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { scopePanel } from '../src/core/host-scope.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { PROMPT_FULL_MAX_CHARS } from '../src/db/schema.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { extractBlockerFromRun, formatBlockerReply, normalizeBlocker } from '../src/shared/blocker.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { redactText } from '../src/shared/redact.mjs';
import { createStdioRpc } from '../src/shared/stdio-rpc.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';

function temp(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'wave5b-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

async function fixture(t, execute) {
  const cwd = temp(t);
  const paths = getDataPaths(join(cwd, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const orch = new Orchestrator({ db, paths, settingsStore: new SettingsStore(paths.settingsJson),
    eventBus: new EventBus(db), backends: { codex: { execute } } });
  const router = new UiRpcRouter({ orchestrator: orch, hostKind: 'workbench' });
  t.after(async () => { await orch.shutdown(); await db.close(); });
  async function save(runId, { sessionId = 's', prompt = '目标', status = 'completed', finalText = '完成',
    hasImages = false, worktree, errorCode } = {}) {
    await db.call('acceptRun', {
      session: { sessionId, cwd, effectiveCwd: cwd, backend: 'codex', permission: 'read-only', worktreePath: worktree?.worktreePath },
      run: { runId, promptSummary: prompt.slice(0, 500), promptFull: prompt, hasImages, permission: 'read-only' },
      worktree
    });
    await db.call('finalizeRun', { sessionId, runId, status, finalText, errorCode });
  }
  return { cwd, paths, db, orch, router, save };
}

async function mcp(t, call) {
  const server = createMcpProxyServer({ call, sendCancelWait() {} });
  const client = new Client({ name: 'wave5b', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function unwrap(value) {
  const match = /^<<<SUBAGENT_OUTPUT_BEGIN:([a-f0-9]{16})>>>\n([\s\S]+)\n<<<SUBAGENT_OUTPUT_END:\1>>>$/.exec(value);
  assert.ok(match, 'expected an untrusted envelope around ' + value);
  return match[2];
}

async function success(client, name, args) {
  const reply = await client.callTool({ name, arguments: args });
  assert.ok(!reply.isError, reply.content[0].text);
  assert.deepEqual(reply.content, [{ type: 'text', text: JSON.stringify(reply.structuredContent) }]);
  assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
  return reply.structuredContent;
}

const rawQuestion = {
  question_id: 'theme', summary: '风格 password=hiddenvalue',
  questions: [{ id: 'palette', question: '配色？', options: [{ label: '蓝', description: '浅蓝' }] }],
  requested_images: ['shots/a.png']
};

test('#25 all six tools return exactly one sanitized object in both formats, errors are text-only', async t => {
  const wait = { results: [{ status: 'input_required', output: 'out', errorMessage: 'error', statusLine: 'line',
    blocker: normalizeBlocker(rawQuestion, { redact: redactText }) }], missedWakeups: [{ lastError: 'missed' }] };
  const records = {
    subagent_list: [{}, { sessions: [{ title: 'task', latestSummary: 'result', latestStatusLine: 'line',
      worktreeBranch: 'branch' }], probes: { codex: { error: 'probe' } } }],
    subagent_run: [{ prompt: 'task', waitMs: 1 }, { waitResult: wait }],
    subagent_wait: [{ runIds: ['r'] }, wait],
    subagent_fork: [{ sessionId: 's', prompt: 'fork' }, { runId: 'forked' }],
    subagent_read: [{ runId: 'r', section: 'prompt' }, { section: 'prompt', text: 'prompt' }],
    subagent_abort: [{ runId: 'r' }, { error: 'abort', details: { error: 'backend' } }]
  };
  let fail = false;
  const client = await mcp(t, async name => {
    if (fail) throw Object.assign(new Error('backend failure'), { code: 'test-error' });
    return records[name][1];
  });
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), Object.keys(records).sort());
  const out = {};
  for (const [name, [args]] of Object.entries(records)) out[name] = await success(client, name, args);
  Object.values(out.subagent_list.sessions[0]).forEach(unwrap);
  unwrap(out.subagent_list.probes.codex.error);
  assert.equal(unwrap(out.subagent_read.text), 'prompt');
  unwrap(out.subagent_abort.error);
  unwrap(out.subagent_abort.details.error);
  for (const result of [out.subagent_wait, out.subagent_run.waitResult]) {
    const { output, errorMessage, statusLine, blocker } = result.results[0];
    const q = blocker.questions[0];
    [output, errorMessage, statusLine, result.missedWakeups[0].lastError, blocker.summary,
      q.question, q.options[0].label, q.options[0].description, ...blocker.requestedImages].forEach(unwrap);
  }
  records.subagent_read[1] = { section: 'diff', text: 'patch', files: [{ status: 'R', path: 'new', oldPath: 'old' }],
    targetRef: 'ref', targetBranch: 'branch', overlappingDirtyFiles: ['dirty'], mergePreflight: { conflictFiles: ['conflict'] } };
  const diff = await success(client, 'subagent_read', { runId: 'r', section: 'diff' });
  [diff.text, diff.filesEnvelope, diff.files[0].path, diff.files[0].oldPath, diff.targetRef, diff.targetBranch,
    diff.overlappingDirtyFiles[0], diff.mergePreflight.conflictFiles[0]].forEach(unwrap);
  fail = true;
  for (const [name, [args]] of Object.entries(records)) {
    const reply = await client.callTool({ name, arguments: args });
    assert.equal(reply.isError, true);
    assert.equal(reply.structuredContent, undefined);
    const body = JSON.parse(reply.content[0].text);
    assert.equal(body.code, 'test-error');
    assert.equal(unwrap(body.error), 'backend failure');
  }
});

test('#25 stored prompt pages use UTF-16 offsets, stop at storage limits and fall back for legacy runs', async t => {
  const { save, paths, orch } = await fixture(t);
  const prompt = '字'.repeat(255) + '🌍' + '结尾 api_key=hiddenvalue';
  await save('r', { prompt });
  const read = (runId, offset = 0) => orch.read({ runId, section: 'prompt', offset, limit: 256 });
  const first = await read('r');
  const next = await read('r', first.nextOffset);
  assert.equal(first.nextOffset, 255);
  assert.equal(next.nextOffset, null);
  assert.equal(first.text + next.text, redactText(prompt));
  assert.ok(first.text.isWellFormed() && next.text.isWellFormed() && (await read('r', 256)).text.isWellFormed());
  assert.equal(first.storedChars, first.totalChars);
  assert.equal(first.truncated, false);
  assert.equal(first.legacy, undefined);
  const client = await mcp(t, (_, args) => orch.read(args));
  const page = await success(client, 'subagent_read', { runId: 'r', section: 'prompt', offset: 255, limit: 256 });
  assert.equal(unwrap(page.text), next.text);
  await save('long', { prompt: 'x'.repeat(PROMPT_FULL_MAX_CHARS - 1) + '🌍end' });
  const last = await read('long', PROMPT_FULL_MAX_CHARS - 2);
  assert.equal(last.storedChars, PROMPT_FULL_MAX_CHARS - 1);
  assert.equal(last.totalChars, PROMPT_FULL_MAX_CHARS + 4);
  assert.equal(last.truncated, true);
  assert.equal(last.nextOffset, null);
  const sql = new DatabaseSync(paths.stateDb);
  try { sql.exec("UPDATE runs SET prompt_summary='旧预览', prompt_full='', prompt_chars=0 WHERE run_id='r'"); }
  finally { sql.close(); }
  assert.deepEqual(await read('r'), { section: 'prompt', found: true, text: '旧预览', legacy: true,
    storedChars: 3, totalChars: 3, nextOffset: null, truncated: false });
});

test('#25 in-flight and durable retry budgets are independent, pre-5B digests still match exact retries', async t => {
  let launches = 0;
  const { orch, cwd, paths } = await fixture(t, async () => { launches++; return { status: 'completed' }; });
  const params = { cwd, backend: 'codex', permission: 'read-only', prompt: 'task', idempotencyKey: 'retry', waitMs: 0 };
  const [a, b] = await Promise.all([orch.run(params), orch.run({ ...params, waitMs: 999, maxChars: 512 })]);
  assert.equal(a.runId, b.runId);
  assert.equal(b.deduplicated, true);
  await orch.wait({ runIds: [a.runId], waitMs: 3000 });
  assert.equal((await orch.run({ ...params, maxChars: 4096 })).runId, a.runId);
  for (const patch of [{ prompt: 'other' }, { backend: 'agy' }, { cwd: '/' }, { permission: 'full-access' },
    { allowWebSearch: true }]) {
    await assert.rejects(orch.run({ ...params, ...patch }), { code: 'idempotency-conflict' });
  }
  await assert.rejects(orch.fork({ ...params, sessionId: a.sessionId }), { code: 'idempotency-conflict' });
  const legacy = createHash('sha256').update(JSON.stringify({
    sessionId: '', prompt: 'task', role: '', title: '', conversationId: '', permission: 'read-only',
    notifyOnComplete: true, allowWebSearch: false, backend: 'codex', cwd, model: '', effort: '',
    oneShot: false, ephemeral: false, images: [], worktree: false, worktreeBase: '', includeUntracked: [],
    cacheTtl: '', mcpProfile: '', waitMs: 0, maxChars: 16384, systemPrompt: ''
  })).digest('hex');
  const sql = new DatabaseSync(paths.stateDb);
  try {
    assert.notEqual(sql.prepare('SELECT request_digest FROM idempotency_keys').get().request_digest, legacy);
    sql.prepare('UPDATE idempotency_keys SET request_digest=?').run(legacy);
  } finally { sql.close(); }
  assert.equal((await orch.run(params)).deduplicated, true);
  await assert.rejects(orch.run({ ...params, prompt: 'changed' }), { code: 'idempotency-conflict' });
  assert.equal(launches, 1);
});

test('#25 UTF-8 frame budget reserves capacity for replies, cancellation and close without dropping pending calls', async () => {
  const frames = [];
  let release;
  const stdin = new Writable({ write(bytes, enc, done) {
    frames.push(JSON.parse(bytes.toString()));
    if (frames.length === 1) release = done;
    else done();
  } });
  const proc = Object.assign(new EventEmitter(), { stdin, stdout: new PassThrough() });
  const send = frame => proc.stdout.write(JSON.stringify(frame) + '\n');
  const rpc = createStdioRpc(proc, { jsonrpc: true, maxBufferedBytes: 512 * 1024, onRequest(method) {
    if (method === 'ask') return { answers: {} };
    if (method === 'deny') throw new Error('rejected');
  } });
  const outstanding = rpc.request('normal', { text: '图'.repeat(174730) });
  assert.ok(stdin.writableLength <= 512 * 1024 && stdin.writableLength > 512 * 1024 - 64);
  const pressure = { code: 'rpc-backpressure', message: 'RPC stdin write buffer limit exceeded' };
  await assert.rejects(rpc.request('overflow', { text: '图'.repeat(20) }), pressure);
  assert.throws(() => rpc.notify('another', { note: '图'.repeat(20) }), pressure);
  const control = { priority: 'control' };
  const interrupt = rpc.request('turn/interrupt', { turnId: 'u' }, 1000, control);
  rpc.notify('session/cancel', {}, control);
  for (const method of ['ask', 'unknown', 'deny']) send({ id: method, method });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(rpc.request('too-big', 'x'.repeat(64 * 1024), 500, control), pressure);
  assert.throws(() => rpc.notify('too-big', 'x'.repeat(64 * 1024), control), pressure);
  release();
  assert.deepEqual(frames.map(f => f.method ?? f.id), ['normal', 'turn/interrupt', 'session/cancel', 'ask', 'unknown', 'deny']);
  assert.deepEqual(frames[3].result, { answers: {} });
  assert.deepEqual(frames.slice(4).map(f => f.error.code), [-32601, -32603]);
  send({ id: frames[1].id, result: 'cancelled' });
  send({ id: 1, result: 'ok' });
  assert.deepEqual(await Promise.all([outstanding, interrupt]), ['ok', 'cancelled']);
  const after = rpc.request('after-drain');
  send({ id: frames.at(-1).id, result: true });
  assert.equal(await after, true);
  rpc.end();
  proc.stdout.end();

  // Default 2 MiB budget accommodates a legal 200k-char CJK prompt on an idle pipe
  const bigFrames = [];
  const bigProc = Object.assign(new EventEmitter(), {
    stdin: new Writable({ write(bytes, enc, done) { bigFrames.push(JSON.parse(bytes.toString())); done(); } }),
    stdout: new PassThrough()
  });
  const bigRpc = createStdioRpc(bigProc, { jsonrpc: true });
  const bigReq = bigRpc.request('turn/start', { text: '图'.repeat(200_000) });
  assert.equal(bigFrames.length, 1);
  bigProc.stdout.write(JSON.stringify({ id: bigFrames[0].id, result: 'accepted' }) + '\n');
  assert.equal(await bigReq, 'accepted');
  bigRpc.end();
  bigProc.stdout.end();
});

test('#19 question normalization bounds counts, text, IDs and image names before serialization', () => {
  const raw = { summary: '摘'.repeat(405), question_id: 'invalid id\n',
    questions: Array.from({ length: 7 }, () => ({ id: 'same', question: 'password=hiddenvalue ' + '🌎'.repeat(350),
      options: ['', ...Array(8).fill({ label: '色', description: 'secret=hiddenvalue' })] })),
    requested_images: ['../x.png', '/root/a.png', '.x/a.png', 'a\\b.png', 'https://x/a.png', 'a.png\n', '*.jpg',
      'a.txt', ...Array.from({ length: 10 }, (_, i) => 'shots/' + i + '.png')] };
  const b = normalizeBlocker(raw, { runId: 'run_7', redact: redactText });
  assert.equal(b.kind, 'question');
  assert.equal(b.questionId, 'run_7');
  assert.equal(b.truncated, true);
  assert.equal(b.questions.length, 5);
  assert.equal(new Set(b.questions.map(q => q.id)).size, 5);
  assert.ok(b.questions.every(q => q.options.length === 6 && q.question.length <= 600 && q.question.isWellFormed()));
  assert.equal(b.summary.length, 400);
  assert.deepEqual(b.requestedImages, raw.requested_images.slice(-10, -2));
  assert.doesNotMatch(JSON.stringify(b), /hiddenvalue/);
  assert.deepEqual(normalizeBlocker(b), b);
  assert.equal(normalizeBlocker({ question: '哪种？', options: Array(7).fill('a') }).truncated, true);
  assert.equal(normalizeBlocker({ questions: Array(6).fill('哪种？') }).truncated, true);
  assert.equal(normalizeBlocker({ questions: [{}] }), null);
});

test('#19 approval, authorization and non-question states cannot fall through to business questions', () => {
  const run = { status: 'input_required', finalText: '选择哪个？' };
  const event = payload => ({ type: 'blocker_question', payload });
  for (const kind of ['approval', 'permission', 'auth', 'requestApproval', 'AUTH_REQUIRED']) {
    const bad = { kind, question: 'choose' };
    assert.equal(normalizeBlocker(bad, { fallbackQuestion: 'fallback' }), null);
    assert.equal(normalizeBlocker({ questions: [bad] }), null);
    if (['approval', 'permission', 'auth'].includes(kind)) {
      assert.equal(extractBlockerFromRun({ ...run, finalText: JSON.stringify(bad) }), null);
    }
    assert.equal(extractBlockerFromRun(run, [event(bad)]), null);
    assert.equal(extractBlockerFromRun({ ...run, finalText: '```json\n' + JSON.stringify({ blocker: bad }) + '\n```' }), null);
    assert.equal(formatBlockerReply(bad, { q1: 'yes' }), '');
  }
  assert.equal(normalizeBlocker({ question: 'choose', autoApprove: true }), null);
  assert.equal(normalizeBlocker({ questions: [{ question: 'Secret?', isSecret: true }] }), null);
  assert.equal(extractBlockerFromRun({ ...run, finalText: '请授权访问文件' }), null);
  for (const status of ['auth_required', 'waiting_approval', 'completed', 'paused_quota', 'failed', 'running']) {
    assert.equal(extractBlockerFromRun({ ...run, status }, [event(rawQuestion)]), null);
  }
  assert.equal(extractBlockerFromRun({ ...run, errorCode: 'delivery-unknown' }), null);
  assert.equal(extractBlockerFromRun({ ...run, errorCode: 'delivery-unknown' }, [event(rawQuestion)]), null);
  assert.equal(extractBlockerFromRun({ ...run, errorCode: 'delivery-unknown', finalText: '```json\n' + JSON.stringify(rawQuestion) + '\n```' }), null);
  assert.equal(normalizeBlocker({ question: '怎么处理？', options: [{ label: '请批准执行命令' }] }), null);
  assert.equal(extractBlockerFromRun({ ...run, finalText: '请决定方案：\n```json\n{"questions":[]}\n```' })?.questions[0]?.question.includes('请决定方案'), true);
});

test('#19 latest event wins over explicit JSON and plain text, replies honor single/multi/custom policy', () => {
  const run = { status: 'input_required', runId: 'r', finalText: '正文',
    errorMessage: '```json\n' + JSON.stringify({ blocker: rawQuestion }) + '\n```' };
  const explicit = extractBlockerFromRun(run, [], { redact: redactText });
  assert.equal(explicit.questionId, 'theme');
  assert.match(explicit.summary, /<redacted>/);
  assert.deepEqual(extractBlockerFromRun({ ...run, errorMessage: '问' }).questions[0],
    { id: 'q1', question: '正文', multiSelect: false, allowCustom: true, options: [] });
  const legacy = extractBlockerFromRun({ ...run, finalText: '补图片？\n```json\n{"requested_images":["a.jpg"]}\n```' });
  assert.deepEqual(legacy.requestedImages, ['a.jpg']);
  assert.equal(legacy.questions[0].question, '补图片？');
  const b = extractBlockerFromRun(run, [rawQuestion, { questions: [
    { question: '方案', options: ['甲', '乙'], allowCustom: false },
    { question: '材料', multiSelect: true, options: ['纸', '笔'] }
  ] }].map(payload => ({ type: 'blocker_question', payload })));
  const reply = formatBlockerReply(b, {
    q1: { selected: ['opt1', 'opt2'], custom: '忽略' },
    q2: { selected: ['opt1', 'opt2', 'bad'], custom: '加尺子' }
  });
  assert.match(reply, /方案[\s\S]*甲[\s\S]*材料[\s\S]*纸、笔[\s\S]*加尺子/);
  assert.doesNotMatch(reply, /乙|忽略|bad/);
});

test('#19 wait reads events only for input_required and envelopes the redacted persisted question', async t => {
  const { save, orch } = await fixture(t);
  await save('ask', { status: 'input_required', finalText: 'fallback' });
  await save('done');
  orch.eventBus.emit('ask', { itemId: 'blocker_question', type: 'blocker_question', status: 'waiting', payload: rawQuestion });
  await orch.eventBus.flush();
  orch.eventBus.runItems.delete('ask');
  const reads = t.mock.method(orch, 'getRunEvents');
  const client = await mcp(t, (_, args) => orch.wait(args));
  const response = await success(client, 'subagent_wait', { runIds: ['done', 'ask'], waitMs: 0 });
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(response.results[0].blocker, undefined);
  const { blocker } = response.results[1];
  assert.match(unwrap(blocker.summary), /<redacted>/);
  assert.equal(unwrap(blocker.questions[0].question), '配色？');
  assert.equal(unwrap(blocker.requestedImages[0]), 'shots/a.png');
  assert.doesNotMatch(JSON.stringify(response), /hiddenvalue/);
});

test('#19 Gemini DONE accepts old and structured questions and emits one verified waiting event', async t => {
  const cwd = temp(t);
  const receipt = { task_id: 'gd', turn: 1, status: 'input_required', handoff_nonce: 'old' };
  const path = join(cwd, 'DONE.json');
  writeFileSync(path, JSON.stringify({ ...receipt, question: '旧问题', options: ['A'], requested_images: ['a.png'] }));
  const legacy = validateDone(path, join(cwd, 'RESULT.md'), { taskId: 'gd', turn: 1, nonce: 'old' });
  assert.equal(legacy.question, '旧问题');
  assert.equal(legacy.blocker.questions[0].options[0].label, 'A');
  assert.deepEqual(legacy.requestedImages, ['a.png']);
  writeFileSync(join(cwd, 'a.png'), 'fixture');
  const events = [];
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(join(cwd, 'data')), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    driver: {
      async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conv', started: true }; },
      async stopConversation() { return { ok: true, stopped: true }; }
    },
    adminClient: {
      paths: { eventsJsonl: join(cwd, 'events.jsonl') },
      async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox(dir) {
      const task = readFileSync(join(dir, '..', 'TASK.md'), 'utf8');
      const nonce = task.match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
      writeFileSync(join(dir, 'DONE.json'), JSON.stringify({ ...receipt, ...rawQuestion,
        handoff_nonce: nonce, requested_images: ['a.png'] }));
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });
  const result = await backend.execute({ sessionId: 'gd', runId: 'r', turn: 1, prompt: '看图',
    permission: 'read-only', effectiveCwd: cwd, model: 'neon', registerAbortHandler() {},
    async onBackendSessionId() {}, async onUsage() {}, onEvent(e) { events.push(e); }, onStatusLine() {} });
  assert.equal(result.status, 'input_required');
  assert.match(result.finalText, /requested_images/);
  const questions = events.filter(e => e.type === 'blocker_question');
  assert.equal(questions.length, 1);
  assert.equal(questions[0].status, 'waiting');
  assert.equal(questions[0].itemId, 'blocker_question');
  assert.deepEqual(questions[0].payload, normalizeBlocker({ ...rawQuestion, requested_images: ['a.png'] }, { redact: redactText }));
});

test('#19 Codex App Server immediately declines user input and records only bounded business questions', { timeout: 10000 }, async t => {
  const cwd = temp(t);
  const codexBin = join(cwd, 'codex');
  const events = [];
  writeFileSync(codexBin, '#!' + process.execPath + '\n' + String.raw`
const send = x => console.log(JSON.stringify(x));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'config/read') reply({ config: { web_search: 'disabled' } });
  if (method === 'thread/start') reply({ thread: { id: 'T' }, cwd: params.cwd, approvalPolicy: 'never', sandbox: { type: 'readOnly' } });
  if (method === 'turn/start') {
    reply({ turn: { id: 'U' } });
    send({ id: 'approval', method: 'item/permissions/requestApproval', params: { questions: [{ question: 'bad' }] } });
    send({ id: 'ask', method: 'item/tool/requestUserInput', params: {
      questions: Array(7).fill({ question: '选择 password=hiddenvalue', options: Array(8).fill({ label: '色' }) })
    } });
  }
  if (id === 'ask') {
    require('node:fs').writeFileSync('reply', JSON.stringify(result));
    send({ method: 'turn/completed', params: { threadId: 'T', turn: { id: 'U', status: 'completed', items: [] } } });
  }
});
`, { mode: 0o700 });
  const res = await executeAppServer({ runId: 'r', permission: 'read-only', effectiveCwd: cwd,
    signal: AbortSignal.timeout(5000), onEvent(e) { events.push(e); } },
  { codexBin, args: [], env: process.env, webSearch: 'disabled', imagePaths: [], fullPrompt: 'task', runCfg: {} });
  assert.equal(res.status, 'completed');
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'reply'), 'utf8')), { answers: {} });
  const questions = events.filter(e => e.type === 'blocker_question');
  assert.equal(questions.length, 1);
  const [event] = questions;
  assert.equal(event.status, 'waiting');
  assert.equal(event.payload.questions.length, 5);
  assert.equal(event.payload.questions[0].options.length, 6);
  assert.equal(event.payload.truncated, true);
  assert.doesNotMatch(JSON.stringify(event), /hiddenvalue/);
  assert.equal(extractBlockerFromRun(res, events), null);

  // Throwing onEvent must not break immediate { answers: {} } denial to Codex App Server
  const resThrow = await executeAppServer({ runId: 'r2', permission: 'read-only', effectiveCwd: cwd,
    signal: AbortSignal.timeout(5000), onEvent() { throw new Error('sink failed'); } },
  { codexBin, args: [], env: process.env, webSearch: 'disabled', imagePaths: [], fullPrompt: 'task', runCfg: {} });
  assert.equal(resThrow.status, 'completed');
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'reply'), 'utf8')), { answers: {} });
});

const method = 'sessions.handoffSummary';
test('#23 context drafts reserve the continuation, use the latest effective context window and retain warnings', async t => {
  const { cwd, db, save, router } = await fixture(t);
  const worktree = { repoCommonDir: cwd, sourceCwd: cwd, worktreePath: join(cwd, 'wt'),
    branchName: 'topic', baseSha: 'abc', baseMode: 'head', status: 'active' };
  await save('r1', { prompt: '目标 password=hiddenvalue ' + '🌎'.repeat(35000), worktree, finalText: '旧结论' });
  for (let i = 2; i <= 6; i++) await save('r' + i, { hasImages: i === 4, finalText: '结论' + i + ' secret=hiddenvalue' });
  await db.call('upsertUsage', { runId: 'r6', sessionId: 's', backend: 'codex', contextTokens: 650, contextWindow: 2000, compactWindow: 1000 });
  const result = await router.invoke({ method, params: { sessionId: 's', mode: 'context' } });
  assert.equal(result.mode, 'context');
  assert.equal(result.originalPromptIntact, false);
  assert.equal(result.hasImages, true);
  assert.equal(result.worktreePath, worktree.worktreePath);
  assert.ok(result.summaryPrompt.length <= 12000 && result.summaryPrompt.isWellFormed());
  assert.match(result.summaryPrompt, /原目标[\s\S]*<redacted>[\s\S]*结论2[\s\S]*结论6[\s\S]*65%/);
  assert.doesNotMatch(result.summaryPrompt, /旧结论|hiddenvalue/);
  for (const re of [/图片/, /截断/, /独立工作区/]) {
    assert.match(result.warnings.join('\n'), re);
    assert.match(result.summaryPrompt, re);
  }
  assert.ok(result.summaryPrompt.endsWith('请核对上述进度与当前文件后继续接下来的工作：'));
});

test('#23 no-runs, session-busy, quota defaults and scope are enforced by the local UI route', async t => {
  const { cwd, orch, save, router } = await fixture(t);
  const invoke = mode => router.invoke({ method, params: { sessionId: 's', mode } });
  const stub = t.mock.method(orch, 'getSessionDetail', async () => ({ session: {}, runs: [] }));
  await assert.rejects(orch.buildQuotaHandoffSummary({ sessionId: 's', mode: 'context' }), { code: 'no-runs' });
  assert.equal((await invoke('context')).code, 'no-runs');
  stub.mock.restore();
  await save('r');
  orch.activeSessionRuns.set('s', 'r');
  try {
    await assert.rejects(orch.buildQuotaHandoffSummary({ sessionId: 's', mode: 'context' }), { code: 'session-busy' });
    assert.equal((await invoke('context')).code, 'session-busy');
  }
  finally { orch.activeSessionRuns.delete('s'); }
  orch.startingSessionRuns.add('s');
  try {
    assert.equal((await invoke('context')).code, 'session-busy');
  } finally { orch.startingSessionRuns.delete('s'); }
  await save('live', { status: 'running' });
  assert.equal((await invoke('context')).code, 'session-busy');
  await orch.db.call('finalizeRun', { runId: 'live', sessionId: 's', status: 'completed', finalText: 'ok' });
  assert.equal((await invoke('context')).originalPromptIntact, true);
  for (const mode of [undefined, 'quota', 'unknown']) assert.equal((await invoke(mode)).code, 'no-quota-run');
  await save('paused', { status: 'paused_quota', prompt: '继续任务' });
  assert.deepEqual(await invoke('quota'), await invoke());
  assert.match((await invoke()).summaryPrompt, /未完成的原指令\n继续任务/);
  assert.equal((await invoke()).mode, undefined);
  const daemon = new SubagentsDaemon({ dataDir: join(cwd, 'daemon') });
  assert.equal(daemon._isMethodAllowedForRole('mcp', method), false);
  const panel = createPanelCall({ getHostCapabilities: () => ({ serverTools: {}, serverResources: {} }), getHostContext: () => ({}) });
  const params = { sessionId: 's', mode: 'context' };
  await assert.rejects(panel(method, params), /本机工作台/);
  await assert.rejects(scopePanel(null, { ownerKey: 'codex', hostKind: 'codex' }, { method, params }), { code: 'host-scope-denied' });
});
