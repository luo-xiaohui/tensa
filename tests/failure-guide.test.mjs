import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { DbClient } from '../src/db/client.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { failureFields, messageState, stoppedBeforeSend } from '../src/backends/gemini-desktop/failure-evidence.mjs';
import { readRunningGeminiVersion } from '../src/backends/gemini-desktop/desktop-preflight.mjs';
import { sha256Hex } from '../src/backends/gemini-desktop/native-attach.mjs';
import { recentOutcomes } from '../src/cli/failure-stats.mjs';
import { formatDoctorResult } from '../src/cli/format.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { FAILURE_EVIDENCE, explainFailure, failureEvidence, failureHint, knownFailureCodes } from '../src/shared/failure-guide.mjs';

// These texts are checked in Chinese, whatever language the Mac is set to.
process.env.TENSA_LANG = 'zh-CN';

// Every code that ended a real run on the development machine up to 2026-12-23.
const SEEN = `attachment-not-detected new-chat-failed composer-ambiguous tree-incomplete submission-unknown composer-state-unknown
composer-cleanup-required send-not-ready selection-unconfirmed no-textarea window-thumbnail selection-drifted quota-exceeded model-not-found
conversation-busy composer-unverified composer-not-mounted backend-error orphan-kill-unconfirmed model-selector-missing mac-agent-issue-failed
gemini-ui-error conversation-not-found composer-has-attachments worker-reported-failure missing-conv-id invalid-image gemini-launch-timeout
draft-present cwd-blocked-by-guardrail cua-script-failed composer-draft-or-unknown cancel-unconfirmed agy-incomplete-tools claude-exit-error
handshake-timeout cli-frame-too-large codex-turn-failed rpc-timeout codex-idle-timeout invalid-images`.split(/\s+/);

test('every failure seen in real use has an explanation and a next step', () => {
  const codes = knownFailureCodes();
  assert.deepEqual(SEEN.filter(code => !codes.includes(code)), []);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) {
    const f = explainFailure({ backend: 'claude', status: 'failed', errorCode: code });
    assert.ok(/。$/.test(f.what) && /。$/.test(f.next), code);
    assert.equal(f.sent, undefined, 'only Gemini has a separate window to check');
  }
});

const evidence = (sent, extra = {}) => [{ type: 'delivery_warning', payload: { code: FAILURE_EVIDENCE, sent, ...extra } }];
const gemini = (errorCode, events, status = 'failed') => explainFailure({ backend: 'gemini-desktop', status, errorCode }, events);

test('unverified connector form asks for a manual check and paste without promising success', () => {
  const hint = failureHint('connector-prefill-unverified');
  assert.match(hint, /核对 Name 和 Command.*Next.*手动重新粘贴/);
  assert.doesNotMatch(hint, /已连接|已填好|自动重试/);
});

test('a refused delivery rollback tells the user why image retries stopped', () => {
  assert.match(failureHint('delivery-rollback-unavailable'), /补图/);
});

test('advice depends on whether the message went out, and only recorded evidence can say so', () => {
  const clean = gemini('composer-not-mounted', evidence('not-sent', { causeCode: 'x-cause', geminiVersion: '1.2' }));
  assert.deepEqual([clean.sent, clean.action, clean.retrySafe, clean.causeCode, clean.geminiVersion], ['not-sent', 'retry', true, 'x-cause', '1.2']);

  for (const sent of ['unknown', 'sent', 'followup-not-sent']) {
    const f = gemini('composer-not-mounted', evidence(sent));
    assert.deepEqual([f.sent, f.action, f.retrySafe], [sent, 'user', false]);
    assert.match(f.next, /Gemini 桌面端/);
  }
  const old = gemini('composer-not-mounted', []);
  assert.deepEqual([old.sent, old.retrySafe], ['unknown', false], 'an old record is never assumed to be unsent');
  assert.match(old.sentText, /没有记录/);
  const draft = gemini('draft-present', []).next;
  assert.ok(draft.startsWith('请先打开 Gemini 桌面端') && /清空输入框/.test(draft), 'check first, then the usual advice');
  const unknown = gemini('submission-unknown', []);
  assert.equal(unknown.next.match(/请先打开 Gemini 桌面端/g).length, 1);
  assert.match(unknown.next, /1\..*本次派发已结束，结果不会自动回传给主代理.*手动带回结论.*不要重复发送/);
  assert.match(unknown.next, /2\..*新开任务重发/);
  const loading = gemini('composer-not-mounted', null);
  assert.deepEqual([loading.sent, loading.sentText, loading.retrySafe], [undefined, undefined, false], 'events that are not loaded prove nothing');
  assert.match(loading.next, /打开 Gemini 桌面端/);
  assert.equal(gemini('composer-not-mounted', evidence('made-up')).sent, 'unknown');

  assert.equal(gemini('selection-unconfirmed', evidence('not-sent')).retrySafe, false, 'someone has to look first');
  assert.equal(gemini('brand-new-code', evidence('not-sent')).retrySafe, false);
  // The other backends may have edited files before they stopped.
  for (const [backend, errorCode, errorMessage] of [['agy', 'agy-incomplete-tools'], ['claude', 'claude-missing-result'], ['codex', 'rpc-timeout'], ['codex', 'backend-error', 'send-not-ready']])
    assert.equal(explainFailure({ backend, status: 'failed', errorCode, errorMessage }, []).retrySafe, false, errorCode);
  const named = explainFailure({ backend: 'gemini-desktop', status: 'failed', errorCode: 'backend-error', errorMessage: 'x composer-not-mounted' }, evidence('not-sent'));
  assert.equal(named.retrySafe, false, 'a word in the message explains, it does not prove');
  for (const status of ['completed', 'interrupted', 'running']) assert.equal(gemini('aborted', [], status), null);
  assert.equal(explainFailure({ backend: 'codex', status: 'input_required' }), null, 'a plain question is not a failure');
  assert.match(failureHint('backend-error', 'preflight failed: clash-tun-down'), /TUN/);
  assert.match(failureHint('', 'preflight failed: clash-tun-down'), /TUN/);
  assert.equal(failureHint('', 'something else'), '');
});

test('message state is unknown unless a receipt settles it', () => {
  const trail = over => ({ confirmed: false, followup: false, attempt: '', last: null, mayHaveRun: () => false, ...over });
  assert.equal(messageState(trail()), 'not-sent', 'no attempt was started');
  assert.equal(messageState(trail({ attempt: 'refused' })), 'not-sent');
  assert.equal(messageState(trail({ attempt: 'sent', confirmed: true })), 'sent');
  assert.equal(messageState(trail({ attempt: 'sent', confirmed: true, followup: true })), 'sent');
  for (const attempt of ['', 'refused']) assert.equal(messageState(trail({ attempt, confirmed: true, followup: true })), 'followup-not-sent');
  for (const over of [{ attempt: 'unknown' }, { mayHaveRun: () => true }, { confirmed: true, attempt: 'unknown' }, { confirmed: true, followup: true, attempt: 'unknown' }])
    assert.equal(messageState(trail(over)), 'unknown', JSON.stringify(over));
  assert.equal(messageState(trail({ attempt: 'sent', confirmed: true }), 'submission-unknown'), 'unknown');
  assert.equal(stoppedBeforeSend(new Error('says nothing')), false);
  assert.equal(stoppedBeforeSend({ phase: 'before-send', submissionUnconfirmed: true }), false);
  assert.equal(stoppedBeforeSend({ code: 'ABORT_ERR' }), true);
  assert.equal(stoppedBeforeSend({ code: 'ABORT_ERR', submissionUnconfirmed: true }), false);
});

test('evidence keeps known categories only, never text, names or ids', () => {
  assert.deepEqual(failureFields({ phase: 'before-send', causeCode: 'send-not-ready', reason: 'Opened /Users/me/secret.png', message: 'private',
    convId: 'abc', pastedCount: 2, uiMutated: false, quotaDetail: 'x' }), { phase: 'before-send', causeCode: 'send-not-ready', reason: 'other', uiMutated: false, pastedCount: 2 });
  assert.deepEqual(failureFields({ reason: 'meeting-notes', causeCode: 'conv-1234', phase: 'private' }), { reason: 'other', causeCode: 'other', phase: 'other' },
    'a private word can look like a category');
  assert.deepEqual(failureFields(null), {});
});

test('every code the Gemini drivers can give is a known category', () => {
  const read = name => readFileSync(new URL('../src/backends/gemini-desktop/' + name, import.meta.url), 'utf8');
  const word = '"([a-z]+(?:-[a-z]+)+)"', found = new Set();
  const swift = read('gemini-native-driver.swift');
  for (const pattern of [`(?:[fF]ailure|fail|refuse|result|\\.code|menuFailure)\\((?:[^"\\n]{0,60}\\? )?${word}(?: : ${word})?`, `return ${word}`, `code = ${word}`, `"code": ${word}`])
    for (const m of swift.matchAll(new RegExp(pattern, 'g'))) for (const code of m.slice(1)) if (code) found.add(code);
  for (const m of read('native-driver.mjs').matchAll(/code: [^,}\n]*?\|\| '([a-z]+(?:-[a-z]+)+)'/g)) found.add(m[1]);
  for (const name of ['native-driver', 'native-media', 'native-attach', 'window-state', 'ax-parsers', 'memory-pasteboard'])
    for (const m of read(name + '.mjs').matchAll(/code: ?['"]([a-z]+(?:-[a-z]+)+)['"]/g)) found.add(m[1]);
  assert.ok(found.size > 60, 'the scan still finds the codes');
  // Only the stop command and the quota reading give these, and neither fails a run by itself.
  const elsewhere = new Set(['settings-open-failed', 'empty-text', 'not-selected', 'stop-selection-unconfirmed', 'stop-unconfirmed', 'stop-unknown']);
  assert.deepEqual([...found].filter(code => !elsewhere.has(code) && failureFields({ causeCode: code }).causeCode === 'other'), []);
});

test('the running Gemini version is read from the process, not from disk', async () => {
  const calls = [];
  const exec = async (bin, args) => { calls.push(args[0]); return args[0] === 'find' ? 'ASN:0x0-0x1: \n' : 'pid = 12 type="Foreground" Version="1.159.5.1849" x'; };
  assert.equal(await readRunningGeminiVersion({ exec }), '1.159.5.1849');
  assert.deepEqual(calls, ['find', 'info']);
  assert.equal(await readRunningGeminiVersion({ exec: async () => '' }), '');
});

// Full turns through the real backend. Only the window driver and the local host are stand-ins.
async function turn(t, { driver, prompt = '任务', onOutbox, prepare, over = {} }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'failure-')));
  prepare?.(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = [];
  let backend;
  backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {}, driver,
    submissionVerify: { liveVerifyMs: 25, totalVerifyMs: 80, axProbeTimeoutMs: 30 },
    adminClient: { paths: { eventsJsonl: join(root, 'log') }, issueRun: async () => ({ run_token: 'abc', run_secret: 'def' }),
      renewRun: async () => {}, revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 }) },
    watchOutbox(dir) {
      const watcher = Object.assign(new EventEmitter(), { close() {} });
      onOutbox?.({ dir, root, backend });
      return watcher;
    }
  });
  const run = { sessionId: 'gd', runId: 'run', turn: 1, prompt, permission: 'read-only', settings: { platforms: { 'gemini-desktop': {} } },
    model: 'neon', effectiveCwd: root, images: [], registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent: ev => events.push(ev), onStatusLine() {}, ...over };
  let result, error;
  try { result = await backend.execute(run); } catch (err) { error = err; }
  return { result, error, code: error?.code || result?.errorCode, evidence: failureEvidence(events), events };
}
const refusal = (code, extra = {}) => ({ ok: false, code, phase: 'before-send', uiMutated: false, submitted: false, ...extra });
const thrown = fields => { throw Object.assign(new Error('x'), fields); };
const nonceOf = dir => readFileSync(join(dir, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
const deliver = (dir, fields) => writeFileSync(join(dir, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: 1, handoff_nonce: nonceOf(dir), ...fields }));
const askForPicture = ({ dir, root, backend }) => {
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  writeFileSync(join(root, 'new.png'), png);
  backend.registerScreenshot('run', 'new.png', sha256Hex(png));
  deliver(dir, { status: 'input_required', requested_images: ['new.png'] });
};
const resumed = { turn: 2, isResume: true, backendSessionId: 'target' };
const accepted = { ok: true, submitted: true, convId: 'target', started: true };

test('a refusal before Send is recorded as not sent, with the reason the driver gave', async t => {
  const fresh = await turn(t, { driver: { dispatchNewTask: async () => { throw Object.assign(new Error('x'), { code: 'send-not-ready', phase: 'before-send', rollbackVerified: true }); } } });
  assert.deepEqual([fresh.code, fresh.evidence.sent, fresh.evidence.phase], ['send-not-ready', 'not-sent', 'before-send']);

  // A refused reply comes back as a receipt, and its details used to be lost.
  const reply = await turn(t, { over: { turn: 2, isResume: true, backendSessionId: 'target' },
    driver: { replyToConversation: async () => ({ ok: false, submitted: false, code: 'selection-unconfirmed', phase: 'before-send', causeCode: 'conversation-not-visible' }) } });
  assert.deepEqual([reply.code, reply.evidence.sent, reply.evidence.causeCode], ['selection-unconfirmed', 'not-sent', 'conversation-not-visible']);
  assert.equal(reply.events.find(e => e.status === 'error' && e.payload?.failure)?.payload.failure.causeCode, 'conversation-not-visible');
});

test('a picture that did not stick is reported as not sent, with its real cause', async t => {
  const { createNativeDriver } = await import('../src/backends/gemini-desktop/native-driver.mjs');
  const runtime = { autoLaunch: true, cachedWindow: { pid: 42, windowId: 7 }, withGuiLock: fn => fn(), ensureIpPreflight: async () => ({ ok: true }),
    pasteboard: { withImageOnPasteboard: async (_, fn) => fn({ sha256: 'x' }) } };
  const driver = createNativeDriver(runtime, { sleep: async () => {}, runHelper: async cmd => (cmd === 'prepare'
    ? { ok: true, phase: 'prepared', folderConnected: false, folderState: 'absent', baselineAttachments: 0, baselineAttachmentKeys: [] }
    : { ok: false, code: 'paste-count-unexpected', phase: 'after-paste', pasteState: 'unknown', pasteAttempted: true, uiMutated: true }) });
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const out = await turn(t, { driver, prepare: root => writeFileSync(join(root, 'a.png'), png), over: { images: ['a.png'], settings: { platforms: { 'gemini-desktop': { tempImageView: false } } } } });
  assert.deepEqual([out.code, out.evidence.sent, out.evidence.causeCode], ['composer-cleanup-required', 'not-sent', 'paste-count-unexpected']);
});

test('a lost receipt is unknown, and a guard that runs before anything else is not sent', async t => {
  const lost = await turn(t, { driver: { dispatchNewTask: async () => { throw Object.assign(new Error('lost'), { submissionUnconfirmed: true }); }, getSidebar: async () => [] } });
  assert.deepEqual([lost.code, lost.evidence.sent], ['submission-unknown', 'unknown']);
  let touched = 0;
  const early = await turn(t, { over: { images: ['missing.png'] }, driver: { dispatchNewTask: async () => { touched++; return accepted; } } });
  assert.deepEqual([early.code, early.evidence.sent, touched], ['invalid-image', 'not-sent', 0]);
});

test('a task that fails while working is recorded as sent', async t => {
  const failed = await turn(t, { driver: { dispatchNewTask: async () => accepted }, onOutbox: ({ dir }) => {
    const nonce = readFileSync(join(dir, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
    writeFileSync(join(dir, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: 1, handoff_nonce: nonce, status: 'failed', error: 'cannot' }));
    writeFileSync(join(dir, 'RESULT.md'), 'cannot');
  } });
  assert.deepEqual([failed.code, failed.evidence?.sent], ['worker-reported-failure', 'sent']);
});

test('pictures that could not follow the task are told apart from the task itself', async t => {
  const { code, evidence: found } = await turn(t, {
    driver: { dispatchNewTask: async () => accepted, replyToConversation: async () => { throw Object.assign(new Error('x'), { code: 'attachment-not-detected' }); } },
    onOutbox: ({ dir, root, backend }) => {
      const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
      writeFileSync(join(root, 'new.png'), png);
      backend.registerScreenshot('run', 'new.png', sha256Hex(png));
      const nonce = readFileSync(join(dir, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
      writeFileSync(join(dir, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: 1, handoff_nonce: nonce, status: 'input_required', requested_images: ['new.png'] }));
    }
  });
  assert.deepEqual([code, found.sent], ['attachment-not-detected', 'followup-not-sent']);
});

test('doctor counts limits, sign-in and the user\'s own drafts apart from faults', t => {
  const dir = mkdtempSync(join(tmpdir(), 'stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'state.db'), now = Date.now();
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE runs (backend TEXT, status TEXT, error_code TEXT, created_at INTEGER, ended_at INTEGER)');
  const add = db.prepare('INSERT INTO runs VALUES (?,?,?,?,?)');
  for (const [status, code, age = 0] of [['completed', null], ['interrupted', null], ['paused_quota', 'quota-exceeded'], ['failed', 'draft-present'],
    ['input_required', null], ['input_required', 'conversation-busy'], ['failed', 'new-chat-failed'], ['failed', null], ['failed', 'new-chat-failed', 9]])
    add.run('gemini-desktop', status, code, now - age * 86_400_000, now - age * 86_400_000);
  add.run('codex', 'running', null, now, null);
  db.close();
  const stats = recentOutcomes(path, { now });
  assert.deepEqual(stats.backends, { 'gemini-desktop': { runs: 8, completed: 1, stopped: 1, external: 3, refused: 0, faults: 3,
    codes: { 'conversation-busy': 1, 'new-chat-failed': 1, unknown: 1 } } });
  assert.match(formatDoctorResult({ recentOutcomes: stats, platform: 'darwin' }, { color: false }), /Gemini: 8 次，完成 1，失败 3（另有已停止 1，额度、登录或等你处理 3）/);
  assert.equal(recentOutcomes(join(dir, 'none.db')), null);
});

// Written by a reviewer who saw the requirement but not the implementation.
test('acceptance: endings that are easy to misreport', { concurrency: true }, async t => {
  const settle = { getSidebar: async () => [] };
  let t13Dir;
  const cases = {
    'T01 the window could not be read': ['not-sent', true, { driver: { dispatchNewTask: async () => thrown(refusal('tree-incomplete')) } }],
    'T03 one of two pictures was pasted': ['not-sent', false, { driver: { dispatchNewTask: async () => thrown(refusal('composer-cleanup-required', { uiMutated: true, pastedCount: 1 })) } }],
    'T10 busy twice, then the receipt is lost': ['unknown', false, { over: resumed, driver: { ...settle, n: 0, async replyToConversation() {
      if (++this.n < 3) return refusal('conversation-busy');
      return thrown({ code: 'send-unknown', submissionUnconfirmed: true });
    } } }],
    'T12 the receipt of the pictures is lost': ['unknown', false, { onOutbox: askForPicture, driver: { ...settle, dispatchNewTask: async () => accepted,
      replyToConversation: async () => thrown({ code: 'send-unknown', submissionUnconfirmed: true }) } }],
    'T13 the pictures arrived, then the task failed': ['sent', false, { onOutbox: ctx => { t13Dir = ctx.dir; askForPicture(ctx); } }],
    'T14 a draft was in the way': ['not-sent', false, { driver: { dispatchNewTask: async () => thrown(refusal('draft-present')) } }],
    'T14 the model has no quota left': ['not-sent', false, { driver: { dispatchNewTask: async () => thrown(refusal('model-quota-exceeded')) } }],
    'T15 an error that says nothing': ['unknown', false, { driver: { dispatchNewTask: async () => thrown({ code: 'no-textarea' }) } }],
    'T16 the refusal quotes private text': ['not-sent', false, { over: resumed, driver: {
      replyToConversation: async () => refusal('conversation-not-found', { reason: 'payroll.png c_9f8e7d', causeCode: 'c-9f8e7d', error: 'payroll.png' }) } }]
  };
  const t13 = cases['T13 the pictures arrived, then the task failed'][2];
  t13.driver = { dispatchNewTask: async () => accepted, async replyToConversation() {
    writeFileSync(join(t13Dir, 'RESULT.md'), 'cannot');
    deliver(t13Dir, { status: 'failed', error: 'cannot' });
    return { ok: true, submitted: true };
  } };
  await Promise.all(Object.entries(cases).map(([name, [sent, retrySafe, setup]]) => t.test(name, async sub => {
    const out = await turn(sub, setup);
    const shown = explainFailure({ backend: 'gemini-desktop', status: out.result?.status || 'failed', errorCode: out.code }, out.events);
    assert.deepEqual([out.evidence?.sent, shown.sent, shown.retrySafe], [sent, sent, retrySafe]);
    assert.ok(shown.what && shown.next);
    assert.doesNotMatch(JSON.stringify(out.events.filter(e => e.payload?.code === FAILURE_EVIDENCE)), /payroll|9f8e7d/);
  })));
});

for (const how of ['deadline', 'cancel']) test(`acceptance: ${how} while Send is in flight stays unknown and proves no stop`, async t => {
  const HARD = 61_234, real = globalThis.setTimeout;
  if (how === 'deadline') t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => real(fn, ms === HARD ? 40 : ms, ...args));
  const user = new AbortController();
  // As the orchestrator does it: signal the run, then ask the backend to confirm the stop.
  let stop, stopped;
  if (how === 'cancel') real(() => { user.abort(); stopped = stop(); }, 40);
  let aborted = false;
  const out = await turn(t, {
    over: { signal: user.signal, registerAbortHandler: fn => { stop = fn; }, settings: { platforms: { 'gemini-desktop': { hardTimeoutMs: HARD } } } },
    driver: { getSidebar: async () => [],
      // Send has begun, so the interruption can only end in a bare error or a lost receipt.
      dispatchNewTask: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('helper went away')); }, { once: true })) }
  });
  assert.equal(aborted, true, 'the interruption reached the driver while it was sending');
  assert.notEqual(out.result?.cancellationProof?.desktopStopProof?.kind, 'not-submitted');
  assert.equal((await stopped)?.status ?? out.result?.status, 'cancel_unconfirmed', 'an unproven stop is reported as such');
  if (out.result?.status === 'cancel_unconfirmed') assert.equal(out.evidence?.sent, 'unknown');
});

test('stored interrupted run with legacy cancelling status_line resolves to 已停止 in listSessions and getRun', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-stopped-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DbClient({
    dbPath: join(dir, 'state.db'),
    backupsDir: join(dir, 'backups'),
    workerPath: fileURLToPath(new URL('../src/db/worker.mjs', import.meta.url))
  });
  t.after(() => db.close());
  await db.start();
  await db.call('acceptRun', {
    session: {
      sessionId: 'gd_legacy_stop',
      backend: 'gemini-desktop',
      model: 'neon',
      permission: 'read-only',
      cwd: dir,
      effectiveCwd: dir,
      title: '历史已停止任务'
    },
    run: {
      runId: 'run_legacy_stop',
      turn: 1,
      backend: 'gemini-desktop',
      permission: 'read-only',
      promptSummary: 'test'
    }
  });
  await db.call('upsertEventsBatch', {
    items: [{
      runId: 'run_legacy_stop',
      itemId: 'status_line',
      seq: 1,
      type: 'status_line',
      status: 'running',
      payload: { text: '正在中止运行…', phase: 'cancelling' }
    }]
  });
  await db.call('finalizeRun', {
    runId: 'run_legacy_stop',
    sessionId: 'gd_legacy_stop',
    status: 'interrupted',
    finalText: ''
  });
  const run = await db.call('getRun', { runId: 'run_legacy_stop' });
  const listed = await db.call('listSessions', { limit: 10 });
  assert.equal(run.statusLine, '已停止');
  assert.equal(listed.sessions[0].latestStatusLine, '已停止');

  // A run that failed while Gemini was quiet must not keep saying that it is still running.
  await db.call('acceptRun', {
    session: { sessionId: 'gd_quiet', backend: 'gemini-desktop', model: 'neon', permission: 'read-only', cwd: dir, effectiveCwd: dir, title: '安静的任务' },
    run: { runId: 'run_quiet', turn: 1, backend: 'gemini-desktop', permission: 'read-only', promptSummary: 'test' }
  });
  await db.call('upsertEventsBatch', { items: [{ runId: 'run_quiet', itemId: 'status_line', seq: 1, type: 'status_line', status: 'running',
    payload: { text: 'Gemini 仍在运行 · 2 分钟前：已读完', phase: 'running' } }] });
  await db.call('finalizeRun', { runId: 'run_quiet', sessionId: 'gd_quiet', status: 'failed', finalText: '' });
  assert.equal((await db.call('getRun', { runId: 'run_quiet' })).statusLine, '');
});

test('Gemini picture and desktop failures provide plain Chinese instructions', () => {
  for (const code of ['image-temp-tampered', 'gemini-space-window-unreachable', 'window-inventory-incomplete',
    'gemini-busy', 'gemini-hidden', 'window-ambiguous', 'space-operation-failed', 'gemini-space-busy', 'gemini-space-manual-desktop', 'gemini-space-fullscreen-unsupported',
    'gemini-space-transition-timeout', 'gemini-space-ax-recovery-timeout', 'gemini-space-return-unconfirmed', 'gemini-minimized']) {
    assert.ok(knownFailureCodes().includes(code), code);
    const hint = failureHint(code);
    assert.match(hint, /。.+。$/);
    assert.doesNotMatch(hint, /mac-agent-host|\/private\/tmp|AXMainWindow|NSOpenPanel|AXFullScreen|Connected Folders|RPC|UDS|MCP/);
  }
  assert.match(failureHint('gemini-space-window-unreachable'), /切到 Gemini 所在桌面.*点击一次主窗口再重试/);
});

test('navigation and disabled folders have distinct, actionable guidance', () => {
  assert.match(failureHint('navigation-row-unavailable'), /手动打开目标对话/);
  assert.match(failureHint('folder-unavailable'), /菜单项/);
  assert.doesNotMatch(failureHint('folder-unavailable'), /授权/);
});

test('cancelling a resumed turn while preflight fails never stops the previous reply', async t => {
  let cancel, cancellation, stops = 0;
  const driver = createNativeDriver({
    withGuiLock: fn => fn(),
    async ensureIpPreflight() {
      cancellation = cancel();
      throw Object.assign(Error('TUN'), { code: 'clash-tun-down' });
    }
  }, { runHelper: assert.fail });
  const out = await turn(t, {
    driver: {
      replyToConversation: driver.replyToConversation,
      getSidebar: async () => [{ convId: 'target', status: 'Ready' }],
      stopConversation: async () => { stops++; return { ok: false }; }
    },
    over: { ...resumed, registerAbortHandler(fn) { cancel = fn; } }
  });
  assert.equal((await cancellation).desktopStopProof?.kind, 'not-submitted');
  assert.equal(stops, 0);
  assert.equal(out.result.status, 'interrupted');
});

test('uncertain image paste never asks to clear the conversation draft', () => {
  const failure = gemini('composer-cleanup-required', evidence('not-sent', { textWritten: true, rollbackVerified: false }));
  assert.match(failure.next, /只移除本次任务留下的附件/);
  assert.doesNotMatch(failure.next, /清空/);
  assert.equal(failure.retrySafe, false);
});

test('Gemini cleanup after writing text names both leftovers only on confirmed non-delivery', () => {
  const failed = extra => gemini('composer-cleanup-required', evidence('not-sent', { stage: 'send', attachmentCount: 2, ...extra }));
  const result = failed({ textWritten: true, rollbackVerified: false });
  assert.match(result.what, /图片已贴入.*文字和附件/);
  assert.match(result.next, /只移除本次任务/);
  assert.equal(result.retrySafe, false);
  for (const extra of [{}, { textWritten: true, rollbackVerified: true }])
    assert.doesNotMatch(failed(extra).what, /文字/);
  assert.doesNotMatch(gemini('composer-cleanup-required', evidence('unknown', { textWritten: true })).what, /没有发出/);
});
