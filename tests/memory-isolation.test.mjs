import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { fixture } from './m1-harness.mjs';
import { isBlindOrBuildPath, readIsolation, resolveIsolation } from '../src/shared/memory-isolation.mjs';
import { buildSanitizedChildEnv } from '../src/shared/env.mjs';
import { assertIsolatedWorkspace, desktopRunSettings } from '../src/backends/gemini-desktop/folder-access.mjs';
import { buildTaskBrief } from '../src/backends/gemini-desktop/index.mjs';
import { PathGuard } from '../src/mac-agent-host/path-guard.mjs';
import { dispatchFollowUp } from '../src/core/orchestrator-steer.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-memory-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const none = { memoryIsolated: false, isolationReason: 'none', memoryIsolation: 'none' };
const hard = { memoryIsolated: true, isolationReason: 'explicit', memoryIsolation: 'hard' };
const fresh = { code: 'memory-isolation-requires-fresh' };
const downgrade = { code: 'memory-isolation-downgrade' };

test('blind/build segment matrix retains raw dot segments and decodes once', () => {
  for (const path of ['blind', '/a/BLIND-Judge/x', '~/Study-Notes-builds', '/study-notes-1._-a-builds',
    '/study-notes-期末-builds/a',
    '/.claude/skills/Any/builds/x', '/.AGENTS/skills/名/BUILDS', 'file://localhost/tmp/%62lind/../x',
    'file:///tmp/blind%2Djudge', 'a%2Fblind%2Fb', '/blind/../repo', '/%62lind/%ff', 'x\0y']) {
    assert.equal(isBlindOrBuildPath(path), true, path);
  }
  for (const path of ['', 'notblind', 'blind-review', 'blind-judge-old', 'study-notesX-builds',
    'study-notes--builds', 'study-notes-v2-builds-old', '.agents/skills/builds',
    '.claude/skills/x/y/builds', 'file:///tmp/x?y=/blind', '/%2562lind']) {
    assert.equal(isBlindOrBuildPath(path), false, path);
  }
});

test('canonical paths, missing tails, outward aliases, dangling links and ELOOP', t => {
  const root = temp(t);
  mkdirSync(join(root, 'blind/sub'), { recursive: true });
  symlinkSync('blind/sub', join(root, 'alias'));
  symlinkSync('..', join(root, 'blind/out'));
  symlinkSync('blind/missing', join(root, 'dangling'));
  symlinkSync('loop', join(root, 'loop'));
  for (const path of ['alias', 'alias/missing/file', 'missing/../alias/file', 'alias/../file', 'blind/out', 'loop', 'dangling/x']) {
    assert.equal(isBlindOrBuildPath(root + '/' + path), true, path);
  }
  assert.equal(isBlindOrBuildPath(join(root, 'missing/file')), false);
  assert.equal(isBlindOrBuildPath('/missing-' + process.pid + '/..' + root + '/alias'), true);
});

test('fresh tri-state, backend mapping and frozen inheritance', () => {
  for (const isolateMemory of [undefined, false, true]) {
    assert.deepEqual(resolveIsolation({ backend: 'agy', isolateMemory }), isolateMemory ? hard : none);
    assert.deepEqual(resolveIsolation({ backend: 'codex', isolateMemory, paths: ['/blind'] }),
      { ...hard, isolationReason: 'auto-path' });
  }
  const session = { backend: 'claude', startFingerprint: hard };
  assert.deepEqual(resolveIsolation({ session, paths: ['/blind'] }), hard);
  assert.deepEqual(resolveIsolation({ session, fork: true }), { ...hard, isolationReason: 'inherited' });
  assert.deepEqual(resolveIsolation({ source: session, backend: 'gemini-desktop' }),
    { ...hard, isolationReason: 'inherited', memoryIsolation: 'soft' });
  assert.throws(() => resolveIsolation({ source: session, isolateMemory: false }), downgrade);
  assert.throws(() => resolveIsolation({ session: { worktree: { source_cwd: '/blind' } }, fork: true }), fresh);
});

test('legacy fingerprints normalize while malformed tuples fail closed', () => {
  assert.deepEqual(readIsolation({ model: 'legacy' }), none);
  for (const fp of [null, [], { memoryIsolated: true }, { ...hard, isolationReason: 'none' },
    { ...hard, memoryIsolation: 'soft' }, { ...hard, memoryIsolated: 1 }, { ...hard, isolationReason: 'unknown' }]) {
    assert.throws(() => readIsolation(fp, 'claude'), { code: 'memory-isolation-invalid' });
  }
});

test('child env strips both inherited switches and honors explicit override', () => {
  const env = { AGY_DISABLE_MEMORY: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  assert.deepEqual(buildSanitizedChildEnv({}, env), {});
  assert.deepEqual(buildSanitizedChildEnv({ AGY_DISABLE_MEMORY: '1' }, env), { AGY_DISABLE_MEMORY: '1' });
});

test('session, run, list, replay, resume, queue, steer and fork share the frozen policy', async t => {
  const { run, finish, orch, db } = await fixture(t);
  const params = { isolateMemory: true, idempotencyKey: 'memory-case' };
  const receipt = await run(undefined, params);
  const { sessionId } = receipt;
  const row = await finish(receipt);
  const session = await db.call('getSession', { sessionId });
  const list = await db.call('listSessions', {});
  const replay = await run(undefined, params);
  assert.equal(replay.deduplicated, true);
  for (const record of [receipt, row, session, session.startFingerprint, list.sessions[0], replay]) {
    assert.deepEqual(readIsolation(record), hard);
  }
  await assert.rejects(run(undefined, { ...params, isolateMemory: false }), { code: 'idempotency-conflict' });
  const request = { sessionId, prompt: 'continue', isolateMemory: false };
  await assert.rejects(orch.run(request), downgrade);
  for (const operation of ['enqueue', 'steer']) {
    await assert.rejects(dispatchFollowUp(orch, { ...request, operation, fallback: 'queue' }), downgrade);
  }
  const resume = await orch.run({ sessionId, prompt: 'resume' });
  assert.deepEqual(readIsolation(await finish(resume)), hard);
  const fork = await orch.fork({ sessionId, prompt: 'fork' });
  assert.equal((await finish(fork)).isolationReason, 'inherited');
});

test('ordinary session requires fresh for explicit upgrade or a new blind path', async t => {
  const { run, finish, orch, cwd } = await fixture(t);
  const alias = cwd + '-alias';
  symlinkSync(cwd, alias);
  const receipt = await run(undefined, { cwd: alias });
  await finish(receipt);
  const request = { sessionId: receipt.sessionId, prompt: 'again', isolateMemory: true };
  await assert.rejects(orch.run(request), fresh);
  for (const operation of ['enqueue', 'steer']) await assert.rejects(dispatchFollowUp(orch, { ...request, operation }), fresh);
  rmSync(alias);
  mkdirSync(join(cwd, 'blind'));
  symlinkSync(join(cwd, 'blind'), alias);
  delete request.isolateMemory;
  await assert.rejects(orch.fork(request), fresh);
  await assert.rejects(orch.run(request), fresh);
});

test('raw cwd forces isolation before resolve and cannot collide with normalized idempotent request', async t => {
  const { cwd, run, finish } = await fixture(t);
  const params = { cwd: cwd + '/blind/..', isolateMemory: false, idempotencyKey: 'raw' };
  const receipt = await run(undefined, params);
  assert.equal((await finish(receipt)).isolationReason, 'auto-path');
  await assert.rejects(run(undefined, { ...params, cwd }), { code: 'idempotency-conflict' });
});

test('worktree selection preserves original blind cwd', async t => {
  const { cwd, run, finish, orch } = await fixture(t);
  orch.worktrees.createWorktree = async ({ sourceCwd }) => ({
    sourceCwd, effectiveCwd: cwd, worktreePath: cwd, repoCommonDir: cwd, branchName: 'test',
    baseSha: 'abc', baseMode: 'head'
  });
  const receipt = await run(undefined, { worktree: true, cwd: cwd + '/blind/..' });
  assert.equal((await finish(receipt)).isolationReason, 'auto-path');
});

test('quota retry and replay inherit isolation', async t => {
  const { cwd, db, orch, finish } = await fixture(t);
  await db.call('acceptRun', {
    session: { sessionId: 'src', backend: 'claude', cwd, effectiveCwd: cwd, permission: 'read-only', startFingerprint: hard },
    run: { runId: 'quota', promptSummary: 'original', promptFull: 'original', permission: 'read-only' }
  });
  await db.call('finalizeRun', { sessionId: 'src', runId: 'quota', status: 'paused_quota', errorCode: 'quota-exceeded' });
  const params = { retryOfRunId: 'quota', backend: 'claude', cwd, permission: 'read-only' };
  await assert.rejects(orch.run({ ...params, isolateMemory: false }), downgrade);
  const retry = await orch.run(params);
  assert.equal((await finish(retry)).isolationReason, 'inherited');
  const replay = await orch.run(params);
  assert.equal(replay.deduplicated, true);
  assert.deepEqual(readIsolation(replay), readIsolation(retry));
});

test('desktop settings and brief are isolated per turn', () => {
  const cfg = Object.freeze({ folderAccess: 'home', folderAccessReadOnly: true, visionAutoConnect: true, relayFolders: ['/tmp'] });
  assert.equal(desktopRunSettings(cfg, false), cfg);
  assert.deepEqual(desktopRunSettings(cfg, true), { folderAccess: 'off', folderAccessReadOnly: false,
    visionAutoConnect: false, relayFolders: [] });
  assert.equal(desktopRunSettings({ ...cfg, tempImageView: false }, true).tempImageView, false, 'the user setting still applies');
  const args = { permission: 'read-only', cwd: '/tmp', prompt: 'task', outboxDir: '/tmp/out' };
  assert.doesNotMatch(buildTaskBrief(args), /无记忆盲审/);
  const blind = buildTaskBrief({ ...args, memoryIsolated: true });
  assert.match(blind, /^# 无记忆盲审[\s\S]*memory_\*[\s\S]*conversations:\*/);
  assert.doesNotMatch(blind, /本轮图片除外/);
  const seeing = buildTaskBrief({ ...args, memoryIsolated: true, images: [{ relPath: 'a.png' }], tempPaths: ['/private/tmp/x/a.png'] });
  assert.match(seeing, /禁止连接文件夹[^\n]*本轮图片除外[^\n]*临时副本/);
});

test('desktop workspace and host deny memory roots and aliases', t => {
  const home = temp(t);
  const guard = new PathGuard({ home, stateDir: join(home, 'state') });
  const runCtx = { cwd: home, memoryIsolated: true };
  for (const name of ['.gemini/memory', '.gemini/config', '.gemini/antigravity', '.claude', '.codex']) {
    const path = join(home, name);
    mkdirSync(path, { recursive: true });
    assert.throws(() => assertIsolatedWorkspace(path), { code: 'cwd-blocked-by-guardrail' });
    assert.throws(() => guard.resolvePath(path, { runCtx }));
  }
  symlinkSync('.claude', join(home, 'alias'));
  assert.throws(() => guard.resolvePath(join(home, 'alias'), { runCtx }),
    { message: 'Access to the protected credential path was refused.' });
  mkdirSync(join(home, '.gemini/other'));
  for (const path of [homedir(), '/', '/Users', home, join(home, '.gemini/other'), join(home, 'alias')]) {
    assert.throws(() => assertIsolatedWorkspace(path), { code: 'cwd-blocked-by-guardrail' });
  }
  mkdirSync(join(home, 'safe'));
  assertIsolatedWorkspace(join(home, 'safe'));
});

test('old fingerprints and old receipts normalize, corrupted persisted tuples block replay and resume', async t => {
  const { run, finish, orch } = await fixture(t);
  const params = { idempotencyKey: 'before-isolation' };
  const receipt = await run(undefined, params);
  await finish(receipt);
  const sql = new DatabaseSync(orch.paths.stateDb);
  try {
    const strip = column => `json_remove(${column}, '$.memoryIsolation', '$.memoryIsolated', '$.isolationReason')`;
    sql.exec(`UPDATE sessions SET start_fingerprint_json = ${strip('start_fingerprint_json')};
      UPDATE idempotency_keys SET response_json = ${strip('response_json')}`);
    const replay = await run(undefined, params);
    assert.equal(replay.memoryIsolated, false);
    assert.equal(replay.isolationReason, 'none');
    assert.equal(replay.memoryIsolation, 'none');
    sql.exec("UPDATE sessions SET start_fingerprint_json = json_set(start_fingerprint_json, '$.isolationReason', 'explicit')");
    await assert.rejects(run(undefined, params), { code: 'memory-isolation-invalid' });
    await assert.rejects(orch.run({ sessionId: receipt.sessionId, prompt: 'resume' }), { code: 'memory-isolation-invalid' });
  } finally { sql.close(); }
});

test('lost accept reply recovers the committed isolation policy', async t => {
  const { run, finish, db } = await fixture(t);
  const call = db.call.bind(db);
  db.call = async (op, params) => {
    const result = await call(op, params);
    if (op === 'acceptRun') throw Error('lost reply');
    return result;
  };
  const receipt = await run(undefined, { isolateMemory: true });
  assert.deepEqual(readIsolation(receipt), hard);
  await finish(receipt);
});

test('ordinary UI handoff inherits isolation across backends and binds the reviewed turn to the key', async t => {
  const { orch, cwd, run, adapter, settings, finish } = await fixture(t);
  orch.registerBackend('codex', adapter);
  settings.platforms.codex.enabled = true;
  const router = new UiRpcRouter({ orchestrator: orch, settingsStore: orch.settingsStore, eventBus: orch.eventBus });
  const source = await run(undefined, { ownerKey: 'workbench', isolateMemory: true });
  await finish(source);
  const send = extra => router.invoke({ method: 'runs.start', params: {
    cwd, prompt: 'handoff', backend: 'codex', hostKind: 'workbench', permission: 'read-only',
    handoffSourceRunId: source.runId, idempotencyKey: 'handoff-iso', ...extra
  } }, { hostKind: 'workbench' });
  const target = await send({});
  assert.ok(target.runId, JSON.stringify(target));
  assert.equal((await finish(target)).isolationReason, 'inherited');
  assert.equal(target.backend, 'codex');
  assert.equal(target.memoryIsolation, 'hard');
  assert.equal((await send({})).runId, target.runId);
  assert.equal((await send({ isolateMemory: false })).code, downgrade.code);
  const next = await orch.run({ sessionId: source.sessionId, prompt: 'next', ownerKey: 'workbench' });
  await finish(next);
  assert.equal((await send({ handoffSourceRunId: next.runId })).code, 'idempotency-conflict');
});
