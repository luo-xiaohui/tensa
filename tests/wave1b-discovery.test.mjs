import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { parseQuotaError } from '../src/core/quota-guard.mjs';
import { DbClient } from '../src/db/client.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore, createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';

test('Wave 1B-1: quotaTier validation, legacy settings compatibility, and CAS update', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1b-settings-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, 'settings.json');

  // Legacy settings without quotaTier load cleanly with default '' and no tamperedAlert
  const legacy = createDefaultSettings();
  for (const bk of ['claude', 'codex', 'gemini-desktop', 'agy']) delete legacy.platforms[bk].quotaTier;
  assert.equal(validateSettings(legacy).ok, true, 'legacy settings without quotaTier still validate');
  writeFileSync(settingsPath, JSON.stringify(legacy, null, 2));

  const store = new SettingsStore(settingsPath);
  assert.equal(store.tamperedAlert, null);
  assert.equal(store.get().platforms['gemini-desktop'].quotaTier, '');
  assert.equal(store.checkDiskIntegrity(), true);

  // Valid update succeeds
  const updated = store.update({
    platforms: {
      'gemini-desktop': { quotaTier: 'abundant' },
      claude: { quotaTier: 'scarce' },
      codex: { quotaTier: 'medium' }
    }
  }, store.get().version);
  assert.equal(updated.platforms['gemini-desktop'].quotaTier, 'abundant');
  assert.equal(updated.platforms.claude.quotaTier, 'scarce');
  assert.equal(updated.platforms.codex.quotaTier, 'medium');

  // Invalid quotaTier rejected
  assert.throws(() => store.update({
    platforms: { codex: { quotaTier: 'unlimited' } }
  }, updated.version), /Invalid platforms\.codex\.quotaTier/);
});

test('Wave 1B-1: subagent_list exposes backendHealth cooldowns, platformSummary, and effective ceilings through MCP', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1b-list-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  mkdirSync(join(dir, 'ws'), { recursive: true });

  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({
    global: { defaultBackend: 'codex', maxConcurrent: 5, defaultPermission: 'workspace-write', permissionCeiling: 'workspace-write' },
    platforms: {
      'gemini-desktop': { quotaTier: 'abundant', maxConcurrent: 4 },
      claude: { enabled: false, quotaTier: 'scarce' },
      codex: { quotaTier: 'medium' },
      agy: { quotaTier: 'abundant', maxConcurrent: 3 }
    }
  }, settingsStore.get().version);

  const eventBus = new EventBus(db);
  const orch = new Orchestrator({
    db,
    eventBus,
    settingsStore,
    backends: {
      claude: { name: 'claude', async probe() { return { available: true, version: '2.1' }; } },
      codex: { name: 'codex', async probe() { return { available: true, version: '0.174' }; } },
      'gemini-desktop': { name: 'gemini-desktop', async probe() { return { available: true, version: '1.156' }; } },
      agy: { name: 'agy', async probe() { return { available: true, version: '1.6.0' }; } }
    }
  });

  // Record a live quota cooldown on codex
  const quotaInfo = parseQuotaError('codex', "You've hit your usage limit. try again in 20 minutes.");
  orch.quotaGuard.recordHit('codex', quotaInfo, { runId: 'run_quota_1', sessionId: 'sess_quota_1' });

  // Call via real in-memory MCP proxy to verify wire payload is preserved cleanly
  const server = createMcpProxyServer({
    async call(method, params) {
      assert.equal(method, 'subagent_list');
      return orch.list(params);
    },
    sendCancelWait() {}
  });
  const client = new Client({ name: 'wave1b-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });

  const resp = await client.callTool({ name: 'subagent_list', arguments: { limit: 1, probe: true } });
  const payload = JSON.parse(resp.content[0].text);

  // backendHealth reflects active cooldown without exposing raw reason
  assert.equal(payload.backendHealth.codex.state, 'cooldown');
  assert.ok(payload.backendHealth.codex.remainingMs > 0);
  assert.ok(payload.backendHealth.codex.resetAtMs > Date.now());
  assert.equal(typeof payload.backendHealth.codex.resetLabel, 'string');
  assert.equal('reason' in payload.backendHealth.codex, false);
  assert.equal(payload.backendHealth['gemini-desktop'].state, 'ok');

  // platformSummary reflects enabled, quotaTier, concurrency limits, and safe Codex ceiling clamping
  assert.equal(payload.platformSummary.defaultBackend, 'codex');
  assert.equal(payload.platformSummary.maxConcurrent, 5);
  assert.equal(payload.platformSummary.heldSlots, 0);
  assert.equal(payload.platformSummary.platforms['gemini-desktop'].quotaTier, 'abundant');
  assert.equal(payload.platformSummary.platforms['gemini-desktop'].maxConcurrent, 4);
  assert.equal(payload.platformSummary.platforms.claude.enabled, false);
  assert.equal(payload.platformSummary.platforms.claude.quotaTier, 'scarce');
  assert.equal(payload.platformSummary.platforms.codex.permissionCeiling, 'read-only',
    'Codex clamps workspace-write global ceiling safely to read-only');
  assert.equal(payload.platformSummary.platforms.codex.defaultPermission, 'read-only');
  assert.equal(payload.platformSummary.platforms.agy.maxConcurrent, 3);
  assert.equal(payload.probes.claude.disabled, true);
  assert.equal(payload.probes['gemini-desktop'].available, true);
});
