import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RunRegistry } from '../src/mac-agent-host/run-registry.mjs';
import { bindDelivery } from '../src/mac-agent-host/receipt.mjs';
import { DbClient } from '../src/db/client.mjs';
import { verifyPaneSubmission } from '../src/backends/gemini-desktop/cua-ax-parsers.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { explainFailure } from '../src/shared/failure-guide.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'submission-recovery-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const delivery = { taskId: 's', turn: 1, nonce: '1'.repeat(32) };

function host(t) {
  const home = temp(t);
  const outboxDir = join(home, 'outbox');
  mkdirSync(outboxDir);
  const jobStore = { onJobEnd: null };
  const runs = new RunRegistry({ home, stateDir: join(home, 'state'), jobStore });
  const { run_token } = runs.issue('r', { cwd: home, outboxDir, delivery });
  const events = [];
  runs.subscribeRunEvents({ runId: 'r', onVerifiedEvent: event => events.push(event) });
  return { runs, jobStore, outboxDir, events, token: run_token, row: runs.runs.get('r') };
}

test('only trusted and well-typed metadata reaches frozen events', async t => {
  const { runs, row, events, outboxDir } = host(t);
  for (const revision of [0, -1, '2', 2.5, undefined, 4]) {
    assert.equal(bindDelivery({ ...delivery, revision }, outboxDir).revision, revision === 4 ? 4 : 1);
  }
  runs.emitRunEvent(row, { auth_source: 'unknown', nonce_verified: 1, delivery_revision: 2.5 });
  for (const key of ['auth_source', 'nonce_verified', 'delivery_revision']) assert.ok(!(key in events[0]));
  events.length = 0;
  const spoof = { auth_source: 'run-token', delivery_revision: 9, nonce_verified: true };
  await runs.dispatchTool('fs_read', { path: join(outboxDir, 'x'), ...spoof }, (_, args, actor) => {
    assert.equal(actor, null);
    return spoof;
  });
  assert.deepEqual(events.map(e => e.phase), ['start', 'end']);
  for (const e of events) {
    assert.ok(Object.isFrozen(e));
    assert.deepEqual([e.auth_source, e.delivery_revision, e.nonce_verified], ['telemetry', 1, undefined]);
  }
});

test('rotation during job_start preserves the entry revision through job_end and updates later receipts', async t => {
  const { runs, row, token, events, jobStore } = host(t);
  const pending = Promise.withResolvers();
  const call = runs.dispatchTool('job_start', { command: 'true', _run_token: token }, () => pending.promise);
  assert.equal(events[0].phase, 'start');
  const nonce = '2'.repeat(32);
  runs.rotateDelivery('r', { nonce });
  pending.resolve({ job_id: 'j' });
  await call;
  jobStore.onJobEnd('r', 'j', 'done', 0, events[0].call_id);
  assert.deepEqual(events.map(e => e.phase), ['start', 'end', 'job_end']);
  assert.ok(events.every(e => e.auth_source === 'run-token' && e.delivery_revision === 1));
  assert.deepEqual([row.deliveryRevision, row.deliverySlot.revision], [2, 2]);
  const complete = handoff_nonce => runs.dispatchTool('subagent_complete',
    { _run_token: token, handoff_nonce, result: 'done' }, assert.fail);
  await assert.rejects(complete(delivery.nonce), /current/);
  assert.ok(events.every(e => !e.nonce_verified));
  await complete(nonce);
  const end = events.at(-1);
  assert.deepEqual([end.auth_source, end.delivery_revision, end.nonce_verified], ['run-token', 2, true]);
  assert.ok(end.receipt_sha256);
  assert.ok(!JSON.stringify(events).includes(nonce));
});

test('nonce-verified tokenless receipt is handoff', async t => {
  const { runs, events, outboxDir } = host(t);
  const content = JSON.stringify({ task_id: 's', turn: 1, handoff_nonce: delivery.nonce,
    status: 'completed', result_markdown: 'done' });
  await runs.dispatchTool('fs_write', { path: join(outboxDir, 'DONE.json'), content, overwrite: false }, assert.fail);
  const end = events.at(-1);
  assert.deepEqual([end.auth_source, end.delivery_revision, end.nonce_verified], ['handoff', 1, true]);
});

test('SQLite rejects missing, foreign and superseded runs and preserves the first backend ID', async t => {
  const db = new DbClient({ dbPath: join(temp(t), 'state.db'), workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  try {
    const permission = 'read-only';
    const accept = (sessionId, runId) => db.call('acceptRun', {
      session: { sessionId, backend: 'gemini-desktop', permission, cwd: '/tmp', effectiveCwd: '/tmp', startFingerprint: {} },
      run: { runId, permission }
    });
    const update = (expectedRunId, backendSessionId) => db.call('updateSessionBackendId',
      { sessionId: 's', expectedRunId, backendSessionId });
    const read = async () => (await db.call('getSession', { sessionId: 's' })).backendSessionId;
    await accept('s', 'first');
    await accept('other', 'foreign');
    await update('foreign', 'wrong-session');
    await update('missing', 'unknown');
    assert.equal(await read(), '');
    await db.call('finalizeRun', { sessionId: 's', runId: 'first', status: 'completed' });
    await accept('s', 'second');
    await update('first', 'late');
    assert.equal(await read(), '');
    await update('second', 'c');
    await update('second', 'c');
    await update('second', 'replacement');
    await update(undefined, 'unguarded');
    assert.equal(await read(), 'c');
  } finally {
    await db.close();
  }
});

const row = { convId: 'c', title: 'Task' };
const proof = { ...row, source: 'ax-heading' };
const pane = (headings, title = row.title) => ({
  ok: true, complete: true, newChat: false, selectionState: 'selected', selectedConvId: 'c',
  md: ['- [0] AXWindow (Gemini — ' + title + ')', '- [1] AXButton (Task) [id=sidebar.conversation.c selected]',
    ...headings.map((h, i) => '- [' + (i + 2) + '] AXHeading (' + h + ')')].join('\n')
});

test('Turn 1 requires a unique, complete, selected pane and an exact leading non-sidebar marker', () => {
  const options = { exactTag: 'a.b-x' };
  const snap = pane(['[GD:a.b-x] message']);
  const verify = (s, rows = [row]) => verifyPaneSubmission(s, rows, options);
  assert.deepEqual(verify(snap), proof);
  for (const change of [{ ok: false }, { complete: undefined }, { newChat: true }, { selectionState: 'unknown' },
    { selectedConvId: '' }, { selectedConvId: 'other' }, { md: snap.md + ' [id=sidebar.item]' }]) {
    assert.equal(verify({ ...snap, ...change }), null);
  }
  assert.equal(verify(snap, [row, row]), null);
  assert.equal(verify(snap, [{ ...row, title: 'Old' }]), null);
  assert.equal(verifyPaneSubmission(snap, [row], {}), null);
  for (const headings of [[], ['quoted [GD:a.b-x]'], ['[GD:a.b-x]suffix'], ['[GD:a.b-x'], ['[GD:a.b-x]', '[GD:bad']]) {
    assert.equal(verify(pane(headings)), null);
  }
  const foreign = new Set();
  assert.equal(verifyPaneSubmission(pane(['[GD:a.b-x]', '[GD:a.b-x:T2]']), [row], { ...options, foreign }), null);
  assert.ok(foreign.has('c'));
  assert.equal(verifyPaneSubmission(snap, [row], { ...options, foreign }), null);
});

test('Turn 2 and image replies allow own history, require the exact new marker and remember foreign titles or headings', () => {
  for (const exactTag of ['a.b-x:T2', 'a.b-x:T2:I1']) {
    const options = { exactTag, sessionTag: 'a.b', expectedConvId: 'c' };
    const headings = ['[GD:a.b-other]', '[GD:a.b:T1]', '[GD:' + exactTag + ']'];
    assert.deepEqual(verifyPaneSubmission(pane(headings), [row], options), proof);
    assert.equal(verifyPaneSubmission(pane(headings.slice(0, -1)), [row], options), null);
    assert.equal(verifyPaneSubmission(pane(headings), [row], { ...options, expectedConvId: 'd' }), null);
    for (const inTitle of [true, false]) {
      const foreign = new Set();
      const title = inTitle ? 'Task [GD:other]' : 'Task';
      const snap = pane(inTitle ? headings : [...headings, 'quoted [GD:other:T2]'], title);
      assert.equal(verifyPaneSubmission(snap, [{ ...row, title }], { ...options, foreign }), null);
      assert.ok(foreign.has('c'));
    }
  }
  assert.equal(verifyPaneSubmission(pane(['[GD:a.b-old]', '[GD:a.b-x:T22]']), [row],
    { exactTag: 'a.b-x:T2+', expectedConvId: 'c' }), null);
});

const appIdentity = { pid: 12, startUs: 345, windowId: 6 };
function driver(runHelper, locks = []) {
  return createNativeDriver({
    cachedWindow: { pid: 12, expectedStartUs: 345, windowId: 6 },
    withGuiLock(fn, signal) { locks.push(signal); return fn(); },
    async ensureIpPreflight() {}
  }, { runHelper, fallbackPolicy: 'never' });
}

test('snapshot uses one read under the queue lock and refuses another process, start time or window', async () => {
  const calls = [], locks = [];
  const snap = { ...pane(['[GD:a]']), hasStop: true };
  const d = driver(async (cmd, payload) => {
    calls.push(cmd);
    assert.equal(payload.forWrite, false);
    assert.equal(payload.expectedStartUs, 345);
    return snap;
  }, locks);
  const queueSignal = new AbortController().signal;
  const result = await d.getSubmissionSnapshot({ expectedAppIdentity: appIdentity, queueSignal });
  assert.deepEqual(result, { ...snap, ...appIdentity, rows: [{ ...row, index: 1, status: '' }] });
  assert.equal(locks[0], queueSignal);
  for (const key of Object.keys(appIdentity)) {
    assert.deepEqual(await d.getSubmissionSnapshot({ expectedAppIdentity: { ...appIdentity, [key]: 111 } }),
      { ok: false, code: 'window-identity-mismatch' });
  }
  assert.deepEqual(calls, ['snapshot']);
  const stale = driver(async () => ({ ok: false, code: 'process-identity-mismatch' }));
  assert.equal((await stale.getSubmissionSnapshot({ expectedAppIdentity: appIdentity })).code, 'window-identity-mismatch');
});

test('unknown sends retain all pre-send IDs and identity across new, reply, media and helper loss', async () => {
  for (const reply of [false, true]) for (const media of [false, true]) for (const lost of [false, true]) {
    const calls = [];
    const d = driver(async cmd => {
      calls.push(cmd);
      if (cmd === 'snapshot') return { ...pane([]), draftLength: 0, attachments: 0 };
      if (cmd === 'prepare') return { ok: true, folderConnected: true, connectedFolder: '/tmp/f',
        folderState: 'connected', folderSelectionAttempted: true, baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: ['p', 'c'] };
      if (lost) throw Error('lost helper');
      return { ok: false, code: 'send-unknown', submissionUnconfirmed: true, sidebarBefore: ['c', 'd', 'c'] };
    });
    const args = { text: 'test', ...(media && { visionFolder: '/tmp/f' }) };
    const sent = reply ? d.replyToConversation({ ...args, convId: 'c' }) : d.dispatchNewTask(args);
    await assert.rejects(sent, err => {
      assert.equal(err.code, 'send-unknown');
      assert.equal(err.submissionUnconfirmed, true);
      assert.deepEqual(err.appIdentity, appIdentity);
      const before = media ? ['p', 'c'] : reply ? [] : ['c'];
      assert.deepEqual(err.sidebarBefore, [...new Set([...before, ...(lost ? [] : ['c', 'd'])])]);
      return true;
    });
    assert.deepEqual(calls, [...(media ? ['prepare'] : reply ? [] : ['snapshot']), 'send']);
  }
});

test('submission-unknown explains manual retrieval and never treats residual draft alone as unsent', () => {
  const guide = explainFailure({ backend: 'gemini-desktop', status: 'failed', errorCode: 'submission-unknown' }, []);
  assert.equal(guide.retrySafe, false);
  assert.equal(guide.next, '请先打开 Gemini 桌面端，查看左侧最新对话与实际执行记录（输入框残留文字不能单独证明未发出）：\n1. 若已在运行或已回复：本次派发已结束，结果不会自动回传给主代理；请在 Gemini 桌面端查看（需要时手动带回结论），不要重复发送。\n2. 若已明确确认确实未发出（对话里没有该消息且未触发执行）：清空残留草稿后，再新开任务重发。');
  assert.doesNotMatch(guide.next, /或文字仍留在输入框/);
});
