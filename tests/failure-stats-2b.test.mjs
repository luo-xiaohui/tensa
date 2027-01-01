import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { recentOutcomes } from '../src/cli/failure-stats.mjs';
import { formatDoctorResult } from '../src/cli/format.mjs';
import {
  FAILURE_EVIDENCE, REFUSAL_CODES, explainFailure, failureEvidence, failureKind, isRefusalCode
} from '../src/shared/failure-guide.mjs';
import { failureFields } from '../src/backends/gemini-desktop/failure-evidence.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';

// These texts are checked in Chinese, whatever language the Mac is set to.
process.env.TENSA_LANG = 'zh-CN';

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 26);
const gemini = 'gemini-desktop';
const evidence = fields => [{ type: 'delivery_warning', payload: { code: FAILURE_EVIDENCE, sent: 'not-sent', ...fields } }];
const doctor = recent => formatDoctorResult({ recentOutcomes: recent, platform: 'darwin' }, { color: false });

test('interface faults still require user action even with proof that nothing was sent', () => {
  for (const errorCode of ['composer-unverified', 'window-thumbnail', 'gemini-window-not-found']) {
    const result = explainFailure({ backend: gemini, status: 'failed', errorCode }, evidence({}));
    assert.deepEqual([result.kind, result.sent, result.action, result.retrySafe], ['interface', 'not-sent', 'user', false], errorCode);
  }
  for (const code of ['composer-draft-or-unknown', 'draft-present', 'composer-draft-present', 'composer-has-attachments',
    'attachment-present', 'approval-pending', 'gemini-active-no-focus', 'gemini-not-on-chat-page', 'screen-locked', 'folder-not-authorized'])
    assert.equal(failureKind(code), 'yours', code);
});

test('only the specified codes count as legitimate refusals', () => {
  const codes = ['invalid-image', 'invalid-images', 'symlink', 'cwd-blocked-by-guardrail', 'cwd-write-conflict',
    'backend-disabled', 'backend-not-enabled', 'worker-reported-failure', 'invalid-blocker'];
  assert.deepEqual(REFUSAL_CODES, new Set(codes));
  for (const code of codes) assert.equal(isRefusalCode(code), true, code);
  for (const code of ['attachment-error', 'delivery-conflict', 'backend-error', null]) assert.equal(isRefusalCode(code), false);
});

test('failure evidence preserves zero and false, and omits invalid or missing fields individually', () => {
  const fields = { attachmentCount: 2, baselineAttachments: 0, readComplete: false, stillUploading: true, folderForegroundMs: 315 };
  const base = failureEvidence(evidence({}));
  for (const key of Object.keys(fields)) assert.equal(Object.hasOwn(base, key), false);
  assert.deepEqual(failureEvidence(evidence({ ...fields, filename: 'secret.png' })), { ...base, ...fields });
  for (const [key, value] of Object.entries(fields)) {
    const invalid = typeof value === 'boolean' ? [0, 1, 'false'] : [-1, 0.5, '2', true];
    const expected = { ...base, ...fields };
    delete expected[key];
    for (const bad of [...invalid, 'secret.png', null, ['private'], {}])
      assert.deepEqual(failureEvidence(evidence({ ...fields, [key]: bad })), expected, key);
  }
});

function makeDatabase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-2b-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT, cwd TEXT, effective_cwd TEXT); ' +
      'CREATE TABLE runs (session_id TEXT, turn INTEGER, backend TEXT, status TEXT, error_code TEXT, created_at INTEGER, ended_at INTEGER)');
    const session = db.prepare('INSERT INTO sessions VALUES (?,?,?,?)');
    const run = db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,?)');
    session.run('daily', 'Tensa 部署验收笔记', '/tmp/my-tensa-acceptance-123', '/tmp/tensa-acceptance-/work');
    const daily = [
      ['completed'], ['interrupted'], ['paused_quota'], ['auth_required'], ['input_required'],
      ['failed', 'draft-present'], ['failed', 'composer-draft-or-unknown'],
      ['failed', 'invalid-image'], ['failed', 'cwd-blocked-by-guardrail'], ['failed', 'worker-reported-failure'],
      ['failed', 'cwd-write-conflict'], ['input_required', 'invalid-blocker'],
      ['failed', 'composer-unverified'], ['failed', 'window-thumbnail'], ['failed', 'gemini-window-not-found'],
      ['failed', 'new-chat-failed'], ['failed', null]
    ];
    for (const [i, [status, code = null]] of daily.entries())
      run.run('daily', i + 1, gemini, status, code, now - 2 * DAY, now - 2 * DAY);
    run.run('daily', 18, gemini, 'failed', 'expired', now - 8 * DAY, now - 7 * DAY - 1);
    run.run('daily', 19, gemini, 'running', null, now, null);
    run.run('missing-session', 1, 'codex', 'completed', null, now - 8 * DAY, now - 7 * DAY);

    session.run('title', 'Tensa 部署验收：新任务', '/work', '/work');
    session.run('ascii', 'Tensa 部署验收:贴图', '/work', '/work');
    session.run('bare', 'Tensa 部署验收', '/work', '/work');
    session.run('resume', 'continued', '/tmp/tensa-acceptance-abc/project', '/work');
    session.run('windows', '', 'C:\\work', 'C:\\tmp\\tensa-acceptance-xyz');
    run.run('title', 1, gemini, 'failed', 'attachment-not-detected', now, now);
    run.run('ascii', 1, gemini, 'interrupted', null, now, now);
    run.run('bare', 1, gemini, 'failed', 'draft-present', now, now);
    run.run('resume', 1, gemini, 'completed', null, now, now);
    run.run('resume', 2, gemini, 'failed', 'attachment-not-detected', now, now);
    run.run('windows', 1, 'codex', 'failed', 'backend-disabled', now, now);
  } finally {
    db.close();
  }
  return path;
}

test('doctor separates acceptance across backends and turns and lists only fault codes', t => {
  const path = makeDatabase(t);
  const stats = recentOutcomes(path, { now });
  const acceptance = { runs: 6, completed: 1, stopped: 1, external: 1, refused: 1, faults: 2, codes: { 'attachment-not-detected': 2 } };
  assert.deepEqual(stats, {
    days: 7,
    backends: {
      [gemini]: {
        runs: 17, completed: 1, stopped: 1, external: 5, refused: 5, faults: 5,
        codes: { 'composer-unverified': 1, 'window-thumbnail': 1, 'gemini-window-not-found': 1, 'new-chat-failed': 1, unknown: 1 }
      },
      codex: { runs: 1, completed: 1, stopped: 0, external: 0, refused: 0, faults: 0, codes: {} }
    },
    acceptance
  });
  const text = doctor(stats);
  assert.match(text, /Gemini: 17 次，完成 1，失败 5（另有已停止 1，额度、登录或等你处理 5，正确拒绝 5）/);
  assert.match(text, /Codex: 1 次，完成 1，失败 0\n/);
  for (const code of Object.keys(stats.backends[gemini].codes)) assert.ok(text.includes(code + ' 1'), code);
  assert.doesNotMatch(text, /invalid-image|invalid-blocker|draft-present|backend-disabled|expired/);
  const line = /部署验收: 6 次，完成 1，失败 2（另有已停止 1，额度、登录或等你处理 1，正确拒绝 1）\n +attachment-not-detected 2/;
  assert.match(text, line);

  const only = recentOutcomes(path, { days: 1, now });
  assert.deepEqual(only, { days: 1, backends: {}, acceptance });
  assert.match(doctor(only), /近 1 天的任务:/);
  assert.match(doctor(only), line);
  assert.doesNotMatch(doctor(only), /Gemini:|Codex:/);
});

test('Gemini warnings count affected runs and distinct unbound sessions outside acceptance', t => {
  const path = makeDatabase(t);
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE sessions ADD COLUMN backend_session_id TEXT DEFAULT ''");
  const add = db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,?)');
  add.run('daily', 20, gemini, 'completed', null, now, now);
  add.run('daily', 21, gemini, 'interrupted', 'isolation-manually-released', now, now);
  add.run('daily', 22, gemini, 'cancel_unconfirmed', 'cancel-unconfirmed', now, now);
  add.run('daily', 23, gemini, 'failed', 'cancel-unconfirmed', now, now);
  add.run('daily', 24, gemini, 'cancel_unconfirmed', null, now, now);
  add.run('resume', 3, gemini, 'failed', 'cancel-unconfirmed', now, now);
  db.close();
  const stats = recentOutcomes(path, { now });
  const r = stats.backends[gemini];
  assert.deepEqual([r.manualIsolationReleases, r.unconfirmedStops, r.completedWithoutBinding], [1, 3, 1]);
  assert.equal(r.runs, 22);
  assert.equal(r.completed + r.refused + r.external + r.stopped + r.faults, r.runs);
  assert.equal(stats.acceptance.runs, 7);
  assert.equal(stats.acceptance.unconfirmedStops, undefined);
  assert.match(doctor(stats), /注意：手动解除隔离 1 次，停止未确认 3 次，完成但未绑定 1 个会话/);
  const legacy = new DatabaseSync(path);
  legacy.exec("UPDATE sessions SET backend_session_id = 'bound'; DELETE FROM runs WHERE status <> 'completed'");
  const bound = recentOutcomes(path, { now });
  assert.equal(bound.backends[gemini].completedWithoutBinding, 0);
  assert.doesNotMatch(doctor(bound), /未绑定|停止未确认|手动解除隔离/);
  legacy.exec('DROP TABLE sessions');
  legacy.close();
  const old = recentOutcomes(path, { now });
  assert.equal(old.backends[gemini].completed, 3);
  assert.doesNotMatch(doctor(old), /未绑定|停止未确认|手动解除隔离/);
});

test('C6-1: tree-incomplete reasons survive failureFields -> explainFailure and native-driver normalization', async () => {
  for (const reason of ['timed-out', 'truncated', 'ipc', 'incomplete']) {
    const fields = failureFields({ code: 'tree-incomplete', stage: 'send', phase: 'before-send', reason });
    assert.equal(fields.reason, reason, `failureFields must keep reason=${reason}`);
    const explained = explainFailure(
      { backend: gemini, status: 'failed', errorCode: 'tree-incomplete' },
      evidence({ stage: 'send', phase: 'before-send', reason })
    );
    assert.equal(explained.reason, reason, `explainFailure must expose reason=${reason}`);
  }

  const runtime = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
  const driverDiscover = createNativeDriver(runtime, {
    runHelper: async cmd => {
      if (cmd === 'discover') return { ok: false, code: 'tree-incomplete', reason: 'timed-out', phase: 'before-send', uiMutated: false };
      return { ok: false };
    }
  });
  await assert.rejects(
    () => driverDiscover.getSidebar(),
    err => err?.code === 'tree-incomplete' && err?.reason === 'timed-out'
  );

  runtime.cachedWindow = { pid: 42, windowId: 7 };
  const driverInspect = createNativeDriver(runtime, {
    runHelper: async cmd => {
      if (cmd === 'inspect') return { ok: true, complete: false, timedOut: true, uiMutated: false };
      if (cmd === 'snapshot') return { ok: true, complete: false, ioError: true, uiMutated: false };
      return { ok: false };
    },
    sleep: async () => {}
  });
  const insp = await driverInspect.inspectConversation({ convId: 'c1' });
  assert.equal(insp.code, 'tree-incomplete');
  assert.equal(insp.reason, 'timed-out');

  await assert.rejects(
    () => driverInspect.getSidebar(),
    err => err?.code === 'tree-incomplete' && err?.reason === 'ipc'
  );
});
