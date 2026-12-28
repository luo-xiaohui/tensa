import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DbClient } from '../src/db/client.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { isProcessGroupAlive } from '../src/shared/verification-process.mjs';

const backend = 'gemini-desktop';
async function open(root, adapter) {
  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settings = createDefaultSettings();
  settings.global.permissionCeiling = 'full-access';
  Object.assign(settings.platforms[backend], { enabled: true, permissionCeiling: 'full-access' });
  const orch = new Orchestrator({ db, paths, eventBus: new EventBus(db),
    settingsStore: { get: () => settings }, backends: { [backend]: adapter } });
  return { db, orch };
}

// Exit the process with its live DB worker and gate. No shutdown or abort handlers run.
async function crash(root, point) {
  const cwd = join(root, 'workspace');
  const counter = join(cwd, 'counter');
  const { db, orch } = await open(root, { execute: async () => ({ status: 'completed', finalText: 'agent output' }) });
  const call = db.call.bind(db);
  db.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'acceptRun') writeFileSync(join(root, 'id'), args.run.runId);
    if (method === 'recordVerificationCommand' && args.identity && point === 4) {
      void (async () => {
        while (readFileSync(counter,'utf8') === '') await delay(5);
        process.exit(74);
      })();
    }
    if ((point === 1 && method === 'acceptRun') || (point === 2 && method === 'beginVerification') ||
        (point === 3 && method === 'recordVerificationCommand' && args.identity) ||
        (point === 5 && method === 'recordVerificationCommand' && args.result) ||
        (point === 6 && method === 'finalizeRun')) process.exit(70 + point);
    return result;
  };
  const code = "require('fs').appendFileSync('counter','x')" + (point === 4 ? ';setInterval(()=>{},1000)' : '');
  await orch.run({ backend, cwd, prompt: 'verify', permission: 'full-access',
    verifyCommands: [{ argv: [process.execPath, '-e', code], timeoutMs: 8000 }] });
  await Promise.all(orch.runPromises.values());
  process.exit(1);
}

if (process.argv[2] === '--crash') {
  await crash(process.argv[3], Number(process.argv[4]));
} else {
  for (const point of [1,2,3,4,5,6]) test('V12 real process crash window ' + point, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'm1b-recovery-')));
    const cwd = join(root, 'workspace');
    mkdirSync(cwd);
    const counter = join(cwd, 'counter');
    writeFileSync(counter, '');

    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--crash', root, String(point)],
      { timeout: 12000, encoding: 'utf8' });
    assert.equal(child.status, 70 + point, child.stderr);
    const runId = readFileSync(join(root, 'id'), 'utf8');
    const gui = t.mock.fn();
    const { db, orch } = await open(root, { execute: gui, reconcileCancellation: gui, unresolved: gui,
      releaseIsolatedRun: gui, holdRecoveredRun: gui, manualRelease: gui });
    t.after(async () => { await orch.shutdown(); await db.close(); rmSync(root, { recursive: true, force: true }); });
    const get = () => db.call('getRun', { runId });
    const before = await get();
    if (point >= 2 && point <= 5) assert.equal(before.executionPhase, 'verifying');
    if ([3,4].includes(point)) {
      assert.match(before.procStartTime, /^us:\d+$/);
      assert.equal(before.pid, before.pgid);
      if (point === 4) assert.ok(isProcessGroupAlive(before.pgid));
    }
    assert.equal(readFileSync(counter, 'utf8'), point >= 4 ? 'x' : '');
    await orch.reconcileOrphans();
    const after = await get();
    assert.equal(after.status, point === 6 ? 'completed' : point === 1 ? 'interrupted' : 'failed');
    assert.equal(after.verification.status === 'passed', point === 6);
    if (point >= 2) {
      assert.equal(after.agentStatus, 'completed');
      assert.equal(after.finalText, 'agent output');
      assert.equal(gui.mock.callCount(), 0);
    }
    if (before.pgid) assert.equal(isProcessGroupAlive(before.pgid), false);
    assert.deepEqual(await orch.reconcileOrphans(), []);
    assert.equal(readFileSync(counter, 'utf8'), point >= 4 ? 'x' : '');
  });

  test('V12 mismatched process start time keeps Gemini verification isolated without signalling', async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'm1b-pid-')));
    const gui = t.mock.fn();
    const { db, orch } = await open(root, { reconcileCancellation: gui, holdRecoveredRun: gui, manualRelease: gui });
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { detached: true, stdio: 'ignore' });
    t.after(async () => {
      child.kill('SIGKILL');
      await orch.shutdown();
      await db.close();
      rmSync(root, { recursive: true, force: true });
    });
    const permission = 'full-access', runId = 'run', sessionId = 'session';
    await db.call('acceptRun', { session: { backend, sessionId, permission, cwd: root, effectiveCwd: root },
      run: { runId, permission, status: 'running', verificationPlan: [{ argv: ['node'] }] } });
    await db.call('beginVerification', { runId, agentFinalText: 'done' });
    await db.call('recordVerificationCommand', { runId, index: 0,
      identity: { pid: child.pid, pgid: child.pid, procStartTimeUs: 1 } });
    await orch.reconcileOrphans();
    assert.equal((await db.call('getRun', { runId })).status, 'cancel_unconfirmed');
    assert.equal(orch.activeSessionRuns.get(sessionId), runId);
    assert.equal(isProcessGroupAlive(child.pid), true);
    assert.equal(gui.mock.callCount(), 0);
  });
}
