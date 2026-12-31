import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { DbClient } from '../src/db/client.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';

export async function fixture(t, execute, backend = 'claude') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-m1b-')));
  const cwd = join(root, '中文 空格');
  mkdirSync(cwd);
  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settings = createDefaultSettings();
  settings.global.permissionCeiling = 'full-access';
  Object.assign(settings.platforms[backend], { enabled: true, permissionCeiling: 'full-access' });
  const adapter = { async execute(ctx) {
    await ctx.onBackendSessionId('thread');
    return { status: 'completed', finalText: 'agent', ...await execute?.(ctx) };
  } };
  const orch = new Orchestrator({ db, paths, eventBus: new EventBus(db),
    settingsStore: { get: () => settings }, backends: { [backend]: adapter } });
  t.after(async () => {
    await orch.shutdown();
    await db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (verifyCommands, extra) => orch.run({ backend, cwd, prompt: 'build', permission: 'full-access', verifyCommands, ...extra });
  const finish = async ({ runId }) => {
    await orch.runPromises.get(runId);
    return db.call('getRun', { runId, includeWakeHold: true });
  };
  return { orch, db, cwd, settings, adapter, run, finish };
}
export const cmd = (code, options) => ({ argv: [process.execPath, '-e', code], ...options });
export async function until(fn) {
  for (let i = 0; i < 500; i++) {
    const result = await fn();
    if (result) return result;
    await delay(20);
  }
  assert.fail('Timed out waiting for state');
}

