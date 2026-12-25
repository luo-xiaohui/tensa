import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildAgySettings, createAgyBackend } from '../src/backends/agy/index.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { panelPreferences } from '../src/core/host-scope.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths, PERMISSION_LEVELS } from '../src/shared/constants.mjs';
import { ModelWindowRegistry } from '../src/shared/context-window.mjs';
import { MODEL_CATALOG } from '../src/shared/model-catalog.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

function tempDir(context) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-j2-'));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

async function fixture(context, backends = {}) {
  const cwd = tempDir(context);
  const paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  const host = new Orchestrator({ db, settingsStore, paths, backends, eventBus: new EventBus(db) });
  context.after(async () => {
    await host.shutdown();
    await db.close();
  });
  return { cwd, db, host, settingsStore };
}

test('Claude aliases share family windows and efforts, preserving pinned labels and order', context => {
  const registry = new ModelWindowRegistry(join(tempDir(context), 'windows.json'));
  const pinned = MODEL_CATALOG.claude.slice(0, 3);
  assert.deepEqual(pinned.map(({ id, label }) => [id, label]), [
    ['claude-opus-5-6', 'Claude Opus 5.6'], ['claude-sonnet-5-6', 'Claude Sonnet 5.6'], ['claude-haiku-5-5', 'Claude Haiku 5.5']
  ]);
  for (const [index, alias] of ['opus', 'sonnet', 'haiku'].entries()) {
    const model = pinned[index];
    assert.deepEqual(MODEL_CATALOG.claude[index + 3], {
      id: alias, label: model.label.replace(/\d\.\d$/, '(Latest)'), efforts: model.efforts
    });
    const resolve = id => registry.resolve('claude', id, { configuredCompactWindow: 500_000 });
    assert.deepEqual(resolve(alias), resolve(model.id));
    assert.equal(resolve(alias).contextWindow, 1_000_000);
    assert.equal(registry.resolve('codex', alias).contextWindow, null);
  }
});

test('agy keeps the last successful snapshot across failed and empty refreshes, then recovers', async context => {
  const agyBin = join(tempDir(context), 'agy');
  const script = command => writeFileSync(agyBin, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
  const adapter = createAgyBackend({ agyBin });
  const refresh = () => adapter.getModels({}, { force: true });
  script('exit 1');
  assert.equal(await refresh(), MODEL_CATALOG.agy);
  assert.deepEqual(adapter.getCatalogMeta(), { modelSource: 'static-fallback', catalogUpdatedAt: null, catalogStale: false });
  script('echo gemini-4-new');
  const models = await refresh();
  assert.equal(models.at(-1).id, 'gemini-4-new');
  const meta = adapter.getCatalogMeta();
  assert.equal(meta.modelSource, 'dynamic');
  assert.ok(meta.catalogUpdatedAt > 0);
  for (const command of ['exit 1', 'exit 0']) {
    script(command);
    assert.equal(await refresh(), models);
    assert.deepEqual(adapter.getCatalogMeta(), { ...meta, catalogStale: true });
  }
  script('echo gemini-4-next');
  assert.equal((await refresh()).at(-1).id, 'gemini-4-next');
  assert.equal(adapter.getCatalogMeta().catalogStale, false);
});

test('a slow agy models command never holds up a session list, and its answer is there for the next one', async context => {
  const dir = tempDir(context), agyBin = join(dir, 'agy');
  writeFileSync(agyBin, `#!/bin/sh\necho x >> '${dir}/calls'\nsleep 1.5\necho gemini-4-new\n`, { mode: 0o700 });
  const agy = createAgyBackend({ agyBin, modelsWaitMs: 100 });
  const { host } = await fixture(context, { agy: { getModels: agy.getModels, getCatalogMeta: agy.getCatalogMeta } });
  const known = MODEL_CATALOG.agy.map(m => m.id);
  const ids = async params => (await host.list(params)).modelCatalog.agy.map(m => m.id);
  const from = performance.now();
  assert.deepEqual(await ids({}), known);
  // A check of the backends waits a little, but gives up without killing the command.
  const checked = performance.now();
  assert.deepEqual(await ids({ probe: true }), known);
  assert.ok(performance.now() - checked >= 95);
  assert.ok(performance.now() - from < 1200, 'neither waited for the command');
  while (!agy.getCatalogMeta().catalogUpdatedAt) await new Promise(r => setTimeout(r, 20));
  assert.equal((await ids({})).at(-1), 'gemini-4-new');
  assert.equal(readFileSync(join(dir, 'calls'), 'utf8'), 'x\n', 'one command served all of them');
});

test('agy web opt-in is restricted to read-only and preserves write and command restrictions', context => {
  const cwd = tempDir(context);
  const options = { paths: getDataPaths(join(cwd, 'data')), pluginRoot: join(cwd, 'plugin'), effectiveCwd: join(cwd, 'project') };
  const roRules = buildAgySettings({ ...options, permission: 'read-only', allowWebSearch: true }).permissions;
  assert.ok(roRules.allow.includes('read_url(*)'));
  assert.ok(!roRules.deny.includes('read_url(*)'));
  assert.equal(roRules.deny.includes('command(*)'), true);
  assert.equal(roRules.deny.includes('write_file(*)'), true);
  for (const permission of ['workspace-write', 'workspace-exec', 'full-access']) {
    assert.throws(
      () => buildAgySettings({ ...options, permission, allowWebSearch: true }),
      { code: 'web-search-requires-read-only' }
    );
    const rules = buildAgySettings({ ...options, permission, allowWebSearch: false }).permissions;
    assert.ok(rules.deny.includes('read_url(*)'));
  }
  assert.ok(buildAgySettings({ ...options, permission: 'read-only', allowWebSearch: 'true' }).permissions.deny.includes('read_url(*)'));
});

test('four backend capabilities reach lists and display-only preferences without raw settings or probes', async context => {
  const models = [{ id: 'model-test', label: '/CANARY', efforts: ['low', '/CANARY'], env: 'CANARY' }];
  const { host, settingsStore } = await fixture(context, {
    codex: { getModels: () => models },
    agy: { getModels: () => models, getCatalogMeta: () => ({ modelSource: 'dynamic', catalogUpdatedAt: 123, catalogStale: true, bin: '/CANARY' }),
      probe: async () => ({ available: true, env: 'CANARY' }) }
  });
  const capabilities = await host.getBackendCapabilities();
  assert.equal(Object.keys(capabilities).length, 4);
  for (const [backend, modelSource, supportsFork, supportsImages, supportsEffort] of [
    ['claude', 'static', true, false, true], ['codex', 'cache', true, true, true],
    ['agy', 'dynamic', false, false, true], ['gemini-desktop', 'static', false, true, false]
  ]) {
    assert.deepEqual(capabilities[backend], { modelSource, catalogUpdatedAt: backend === 'agy' ? 123 : null,
      catalogStale: backend === 'agy', supportsResume: true, supportsFork, supportsImages, supportsEffort,
      supportsWebSearch: supportsEffort, supportedPermissions: PERMISSION_LEVELS.filter(level => backend !== 'codex' || level !== 'workspace-write') });
  }
  const router = new UiRpcRouter({ orchestrator: host, settingsStore });
  const settings = structuredClone(settingsStore.get());
  settings.platforms.agy.bin = '/CANARY';
  settings.platforms.claude.defaultModel = '/CANARY';
  settings.global.env = { KEY: 'CANARY' };
  const unsafe = structuredClone(capabilities);
  unsafe.claude.supportedPermissions.push('/CANARY');
  unsafe.agy.env = { KEY: 'CANARY' };
  unsafe.codex.catalogUpdatedAt = '/CANARY';
  const projected = panelPreferences(settings, 'claude', {}, { capabilities: unsafe, modelCatalog: { agy: models } });
  assert.deepEqual(projected.capabilities, capabilities);
  assert.doesNotMatch(JSON.stringify(projected), /CANARY/);
  const probes = await host.probeBackends();
  assert.ok(!Object.keys(probes).includes('panelSummary'));
  for (const reply of [await host.list(), panelPreferences(settings, 'claude', probes),
    await router.invoke({ method: 'panel.preferences' }), await router.invoke({ method: 'sessions.list', params: { overview: true } })]) {
    assert.deepEqual(reply.capabilities, capabilities);
    assert.deepEqual(reply.modelCatalog.agy, [{ id: 'model-test', efforts: ['low'] }]);
    assert.doesNotMatch(JSON.stringify(reply), /CANARY/);
  }
});

test('isolated slots retain metadata until archive or confirmed reclamation', async context => {
  const { host, cwd, db } = await fixture(context, { codex: { execute: async () => ({ status: 'cancel_unconfirmed' }) } });
  const empty = host.getSlotSummary();
  assert.deepEqual(empty, { max: host.settingsStore.get().global.maxConcurrent, held: 0, byBackend: {}, isolated: [] });
  for (const archive of [true, false]) {
    const { runId, sessionId } = await host.run({ backend: 'codex', cwd, prompt: 'test' });
    await host.runPromises.get(runId);
    const summary = host.getSlotSummary();
    const [{ since, reason }] = summary.isolated;
    assert.ok(since > 0 && reason);
    assert.deepEqual(summary, { max: empty.max, held: 1, byBackend: { codex: 1 }, isolated: [{ runId, sessionId, backend: 'codex', since, reason }] });
    if (archive) await host.archiveSession({ sessionId, archived: true });
    else {
      assert.equal(host.reclaimIsolatedSlot(runId), true);
      await db.call('getRun', { runId });
    }
    assert.deepEqual(host.getSlotSummary(), empty);
  }
});

test('orphan recovery reserves then releases its diagnostic slot', async context => {
  const { host, db, cwd } = await fixture(context);
  await db.call('acceptRun', { session: { sessionId: 'orphan', backend: 'codex', cwd, effectiveCwd: cwd, permission: 'read-only' },
    run: { runId: 'stale', permission: 'read-only' } });
  const finish = await host.reconcileOrphans({ deferSlowRecovery: true });
  const [slot] = host.getSlotSummary().isolated;
  assert.equal(slot.sessionId, 'orphan');
  assert.equal(slot.reason, 'orphan-recovery');
  await finish();
  assert.equal(host.getSlotSummary().held, 0);
  assert.deepEqual(host.getSlotSummary().isolated, []);
});

test('new start fingerprints persist explicit TTL and adapter extras without rebuilding on resume', async context => {
  const extras = { disablePlugins: true, serviceTier: 'fast', disabledMcps: ['demo'] };
  const buildFingerprintExtras = context.mock.fn(() => extras);
  const { host, db, cwd } = await fixture(context, {
    claude: {
      buildFingerprintExtras,
      execute: async ctx => {
        if (ctx.onBackendSessionId && !ctx.isResume && !ctx.ephemeral) {
          await ctx.onBackendSessionId(ctx.backendSessionId || 'claude-init-sid', 'claude');
        }
        return { status: 'completed' };
      }
    }
  });
  for (const cacheTtl of [undefined, '5m']) {
    const { sessionId, runId } = await host.run({ backend: 'claude', cwd, prompt: 'test', cacheTtl });
    await host.runPromises.get(runId);
    const { startFingerprint } = await db.call('getSession', { sessionId });
    assert.equal(startFingerprint.explicitCacheTtl, Boolean(cacheTtl));
    for (const [key, value] of Object.entries(extras)) assert.deepEqual(startFingerprint[key], value);
    const [args] = buildFingerprintExtras.mock.calls.at(-1).arguments;
    assert.equal(args.effectiveCwd, startFingerprint.effectiveCwd);
    assert.ok(args.settings.platforms.claude);
    const resumed = await host.run({ sessionId, prompt: 'again' });
    await host.runPromises.get(resumed.runId);
    assert.deepEqual((await db.call('getSession', { sessionId })).startFingerprint, startFingerprint);
  }
  assert.equal(buildFingerprintExtras.mock.callCount(), 2);
});

test('detailRevision follows queue, phase, sequence and worktree changes while running', async context => {
  const { db, cwd } = await fixture(context);
  const sessionId = 'live';
  const runId = 'run_live';
  await db.call('acceptRun', { session: { sessionId, backend: 'codex', cwd, effectiveCwd: cwd, permission: 'read-only' },
    run: { runId, status: 'running', permission: 'read-only' },
    worktree: { repoCommonDir: cwd, sourceCwd: cwd, worktreePath: join(cwd, 'tree'), branchName: 'test', baseSha: 'head', baseMode: 'head' } });
  const revision = async () => {
    const [row] = (await db.call('listSessions', {})).sessions;
    assert.equal(row.latestRunStatus, 'running');
    assert.equal(typeof row.detailRevision, 'string');
    return row.detailRevision;
  };
  let previous = await revision();
  assert.equal(await revision(), previous);
  const changed = async (method, params) => {
    await db.call(method, params);
    const next = await revision();
    assert.notEqual(next, previous);
    previous = next;
  };
  await changed('enqueueFollowUp', { sessionId, prompt: 'first', revision: 'one' });
  await changed('enqueueFollowUp', { sessionId, prompt: 'second', revision: 'two' });
  await changed('cancelQueuedFollowUp', { sessionId });
  for (const [seq, phase] of [[1, 'waiting_approval'], [2, 'running']]) {
    await changed('upsertEventsBatch', { items: [{ runId, itemId: 'status_line', type: 'status', seq, payload: { phase } }] });
  }
  await changed('updateWorktree', { sessionId, status: 'applied' });
});
