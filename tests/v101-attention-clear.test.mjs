import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMutation, SUPPORTED_UI_RPC_METHODS, UiRpcRouter } from '../src/core/ui-router.mjs';
import { dismissibleAttention, groupHistory, isEmbeddedSweptRow } from '../src/ui/native/components/workspace-sidebar.mjs';

const row = (sessionId, status, extra = {}) => ({ sessionId, status, latestRunId: 'run_' + sessionId, conversationId: '', updatedAt: Date.now(), ...extra });

function router(t, rows) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'v101-att-')));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let pushes = 0;
  const boot = () => new UiRpcRouter({ onChange: () => { pushes++; },
    orchestrator: { paths: { stateDir }, list: async () => ({ sessions: rows() }) } });
  const list = async r => (await r.invoke({ method: 'sessions.list', params: { history: true } })).sessions;
  return { stateDir, boot, list, pushes: () => pushes };
}

test('clearing attention moves the listed runs to finished and survives a restart', async t => {
  let rows = [row('auth', 'auth_required'), row('ask', 'input_required'), row('quota', 'paused_quota')];
  const f = router(t, () => rows);
  const first = f.boot();
  const before = groupHistory(await f.list(first), false);
  assert.equal(before.attentionSessions.length, 3);
  const items = dismissibleAttention(before.attentionSessions).filter(item => item.sessionId !== 'quota');
  assert.deepEqual(await first.invoke({ method: 'sessions.dismissAttention', params: { items } }), { ok: true, dismissed: 2 });
  assert.equal(f.pushes(), 1);
  assert.equal(statSync(join(f.stateDir, 'attention-dismissed.json')).mode & 0o777, 0o600);

  const second = f.boot();
  const after = groupHistory(await f.list(second), false);
  assert.deepEqual(after.attentionSessions.map(s => s.sessionId), ['quota']);
  assert.deepEqual(after.finishedSessions.map(s => s.sessionId).sort(), ['ask', 'auth']);

  // The next run of a cleared session can ask again.
  rows = [row('auth', 'auth_required', { latestRunId: 'run_next' }), row('ask', 'input_required')];
  assert.deepEqual(groupHistory(await f.list(second), false).attentionSessions.map(s => s.sessionId), ['auth']);
});

test('runs waiting for approval are never cleared, and the local record applies at once', () => {
  const live = row('live', 'running', { latestRunStatus: 'running', latestStatusPhase: 'waiting_approval' });
  const auth = row('auth', 'auth_required');
  assert.deepEqual(dismissibleAttention([live, auth]), [{ sessionId: 'auth', runId: 'run_auth' }]);
  const groups = groupHistory([live, auth], false, undefined, { auth: 'run_auth', live: 'run_live' });
  assert.deepEqual(groups.attentionSessions.map(s => s.sessionId), ['live']);
});

test('invalid requests change nothing and a damaged record is ignored', async t => {
  const f = router(t, () => [row('auth', 'auth_required')]);
  writeFileSync(join(f.stateDir, 'attention-dismissed.json'), '{broken');
  const r = f.boot();
  for (const items of [undefined, [], [{ sessionId: 'auth' }], [{ sessionId: '../x', runId: 'r' }], Array(501).fill({ sessionId: 'a', runId: 'b' })]) {
    assert.equal((await r.invoke({ method: 'sessions.dismissAttention', params: { items } })).code, 'invalid-params');
  }
  assert.equal(groupHistory(await f.list(r), false).attentionSessions.length, 1);
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('sessions.dismissAttention'));
  assert.equal(isMutation('sessions.dismissAttention'), true);
});

test('the broom of the finished group leaves sessions that need attention alone', () => {
  const now = Date.now();
  assert.equal(isEmbeddedSweptRow(row('done', 'completed'), now + 1000), true);
  assert.equal(isEmbeddedSweptRow(row('quota', 'paused_quota'), now + 1000), false);
  assert.equal(isEmbeddedSweptRow(row('quota', 'paused_quota', { attentionDismissedRunId: 'run_quota' }), now + 1000), true);
  // Swept in the panel: gone for this run only.
  assert.equal(isEmbeddedSweptRow(row('quota', 'paused_quota'), 0, { quota: 'run_quota' }), true);
  assert.equal(isEmbeddedSweptRow(row('quota', 'paused_quota', { latestRunId: 'run_2' }), 0, { quota: 'run_quota' }), false);
});

test('attention IDs must be strings on disk and in dismissal requests', async t => {
  const f = router(t, () => [row('a', 'auth_required')]);
  writeFileSync(join(f.stateDir, 'attention-dismissed.json'), JSON.stringify([['a', ['r'], Date.now()]]));
  const rpc = f.boot();
  assert.equal((await f.list(rpc))[0].attentionDismissedRunId, undefined);
  for (const item of [{ sessionId: 1, runId: 'r' }, { sessionId: 'a', runId: ['r'] }]) {
    const result = await rpc.invoke({ method: 'sessions.dismissAttention', params: { items: [item] } });
    assert.equal(result.code, 'invalid-params');
  }
  assert.equal(f.pushes(), 0);
});
