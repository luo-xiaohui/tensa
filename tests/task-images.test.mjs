import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbClient } from '../src/db/client.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

test('Claude and agy are told which pictures to open, the others keep attaching them', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-pictures-')));
  const paths = getDataPaths(join(cwd, 'data')), seen = {};
  writeFileSync(join(cwd, 'card.png'), 'png');
  const fake = name => ({ name, async probe() { return { available: true, version: '9.9.9', capabilities: {} }; },
    async execute(ctx) { seen[name] = ctx; await ctx.onBackendSessionId?.('b-' + name, ctx.model); return { status: 'completed', finalText: 'ok' }; } });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  const orch = new Orchestrator({ paths, db, settingsStore: new SettingsStore(paths.settingsJson), eventBus: new EventBus(db), codexAccountSync: false, geminiAccount: null,
    backends: Object.fromEntries(['claude', 'agy', 'codex'].map(name => [name, fake(name)])) });
  t.after(async () => { await orch.shutdown(); await db.close(); rmSync(cwd, { recursive: true, force: true }); });
  const run = async (backend, images) => {
    const { runId } = await orch.run({ backend, cwd, prompt: 'What is on it?', permission: 'read-only', images });
    await orch.wait({ runIds: [runId], waitMs: 10_000 });
    return db.call('getRun', { runId });
  };

  for (const backend of ['claude', 'agy']) {
    assert.equal((await run(backend, ['card.png'])).status, 'completed');
    assert.match(seen[backend].prompt, /^What is on it\?\n\n/);
    assert.ok(seen[backend].prompt.endsWith('\n- ' + join(cwd, 'card.png')));
  }
  await run('codex', ['card.png']);
  assert.equal(seen.codex.prompt, 'What is on it?');
  assert.deepEqual(seen.codex.images, ['card.png']);

  delete seen.claude;
  const missing = await run('claude', ['gone.png']);
  assert.equal(missing.status, 'failed');
  assert.equal(missing.errorCode, 'invalid-images');
  assert.equal(seen.claude, undefined, 'nothing is started without its pictures');
  await run('claude');
  assert.equal(seen.claude.prompt, 'What is on it?');
});
