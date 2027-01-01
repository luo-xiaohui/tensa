import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';

import {
  detectLegacyMigrationNeeded,
  findActiveLegacyWorktrees,
  migrateLegacyToTensa
} from '../src/core/migration.mjs';
import { createDesktopNotifier, resolveLauncherBinary } from '../src/core/notifications.mjs';
import { runMigrations } from '../src/db/schema.mjs';
import { assertSafeExistingBridgeDir } from '../src/mac-agent-host/discovery.mjs';
import { BuiltinMacAgentHost } from '../src/mac-agent-host/index.mjs';
import { resolveBridgeDir } from '../src/mac-agent-host/stdio-bridge.mjs';
import { getDataPaths, getDefaultPluginDataDir, getLegacyPluginDataDir } from '../src/shared/constants.mjs';
import { SettingsStore, createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';
import { DEFAULT_SERVICE_LABEL, serviceLabel } from '../src/shared/service-client.mjs';
import { manage } from '../scripts/universal.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeTempDir(prefix = 'tensa-s3-s2-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createLegacyFixture(baseDir, {
  withEndpoint = true,
  withArmed = false,
  withWorktreeRow = false,
  withWorktreeDir = false,
  hostConnectorId = undefined
} = {}) {
  const legacyDir = join(baseDir, 'legacy-agy');
  const stateDir = join(legacyDir, 'state');
  const runtimeDir = join(legacyDir, 'runtime');
  const bridgeDir = join(runtimeDir, 'mac-agent-bridge');
  mkdirSync(join(stateDir, 'blobs'), { recursive: true, mode: 0o700 });
  mkdirSync(join(stateDir, 'backups'), { recursive: true, mode: 0o700 });
  mkdirSync(join(stateDir, 'mac-agent-host'), { recursive: true, mode: 0o700 });
  mkdirSync(join(legacyDir, 'backups'), { recursive: true, mode: 0o700 });
  mkdirSync(join(legacyDir, 'gemini'), { recursive: true, mode: 0o700 });
  mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });

  const dbPath = join(stateDir, 'state.db');
  const db = new DatabaseSync(dbPath);
  try {
    runMigrations(db);
    const now = Date.now();
    db.prepare(`
      INSERT INTO sessions (
        session_id, backend, role, title, conversation_id, cwd, effective_cwd,
        model, effort, permission, backend_session_id, start_fingerprint_json,
        worktree_path, status, turn_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'sess_legacy_1', 'codex', 'reviewer', 'Legacy Session', 'conv_1',
      '/tmp/repo', '/tmp/repo', 'gpt-6.2-sol', 'high', 'workspace-exec',
      'b_1', '{}', withWorktreeRow ? join(legacyDir, 'worktrees', 'wt-db-1') : '',
      'idle', 1, now, now
    );
    if (withWorktreeRow) {
      db.prepare(`
        INSERT INTO worktrees (
          session_id, repo_common_dir, source_cwd, worktree_path, branch_name,
          base_sha, base_mode, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'sess_legacy_1', '/tmp/repo/.git', '/tmp/repo',
        join(legacyDir, 'worktrees', 'wt-db-1'), 'tensa/wt-1',
        'deadbeef', 'head', 'active', now, now
      );
    }
  } finally {
    db.close();
  }

  const settings = createDefaultSettings();
  settings.global.defaultBackend = 'claude';
  settings.platforms['gemini-desktop'].launchGuards = {
    launcherAppPath: '~/Applications/CustomGemini.app',
    requireTunPrefix: '198.18.',
    timezoneFile: '~/.config/tz'
  };
  if (hostConnectorId === undefined) {
    delete settings.platforms['gemini-desktop'].hostConnectorId;
  } else {
    settings.platforms['gemini-desktop'].hostConnectorId = hostConnectorId;
  }
  delete settings.platforms['gemini-desktop'].useLegacyBridgeDir;
  writeFileSync(join(stateDir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(stateDir, 'quota-state.json'), JSON.stringify({ codex: { ok: true } }) + '\n', { mode: 0o600 });
  writeFileSync(join(stateDir, 'codex-account-salt'), 'salt-value-725\n', { mode: 0o600 });
  writeFileSync(join(stateDir, 'model-windows.json'), JSON.stringify({ claude: 200000 }) + '\n', { mode: 0o600 });
  writeFileSync(join(stateDir, 'blobs', 'sample.txt'), 'blob-payload', { mode: 0o600 });
  writeFileSync(join(legacyDir, 'gemini', 'note.txt'), 'gemini-data', { mode: 0o600 });

  if (withEndpoint) {
    writeFileSync(join(bridgeDir, 'endpoint.json'), JSON.stringify({ port: 12345 }) + '\n', { mode: 0o600 });
  }
  if (withArmed) {
    writeFileSync(join(stateDir, 'mac-agent-host', 'bridge-armed.json'), JSON.stringify({
      v: 1, connectorId: 'mac-agent-host', bridgeDir
    }) + '\n', { mode: 0o600 });
  }
  if (withWorktreeDir) {
    const wtDir = join(legacyDir, 'worktrees', 'wt-fs-1');
    mkdirSync(wtDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(wtDir, 'README.md'), 'dirty worktree');
  }

  return { legacyDir, stateDir, bridgeDir, dbPath };
}

test('Stage 3 Slice 2: lossless migration from 7.25.0 fixture preserves DB, launchGuards, files, sets useLegacyBridgeDir, and keeps legacy dir', async () => {
  const tmp = makeTempDir();
  try {
    const { legacyDir } = createLegacyFixture(tmp, { withEndpoint: true });
    const newDir = join(tmp, 'tensa-data');
    const newPaths = getDataPaths(newDir, { home: tmp });

    assert.equal(detectLegacyMigrationNeeded({ newPaths, legacyDataDir: legacyDir }), true);

    let stoppedLegacy = false;
    const res = await migrateLegacyToTensa({
      legacyDataDir: legacyDir,
      newDataDir: newDir,
      canStop: () => ({ ok: true, heldSlots: 0 }),
      stopLegacyService: () => { stoppedLegacy = true; },
      home: tmp
    });

    assert.equal(res.migrated, true);
    assert.equal(res.useLegacyBridgeDir, true);
    assert.equal(stoppedLegacy, true);
    assert.equal(detectLegacyMigrationNeeded({ newPaths, legacyDataDir: legacyDir }), false);

    // Legacy directory must remain intact for lossless rollback.
    assert.equal(existsSync(join(legacyDir, 'state', 'state.db')), true);
    assert.equal(existsSync(join(legacyDir, 'state', 'settings.json')), true);

    // Migrated DB passes PRAGMA integrity_check and keeps rows.
    const migratedDb = new DatabaseSync(newPaths.stateDb, { readOnly: true });
    try {
      const check = migratedDb.prepare('PRAGMA integrity_check').all();
      assert.equal(check.length, 1);
      assert.equal(check[0].integrity_check, 'ok');
      const sess = migratedDb.prepare('SELECT session_id, title FROM sessions').all();
      assert.equal(sess.length, 1);
      assert.equal(sess[0].session_id, 'sess_legacy_1');
    } finally {
      migratedDb.close();
    }

    // Settings preserve launchGuards & user policy, inject mac-agent-host & useLegacyBridgeDir=true.
    const migratedSettings = JSON.parse(readFileSync(newPaths.settingsJson, 'utf8'));
    assert.equal(migratedSettings.global.defaultBackend, 'claude');
    assert.deepEqual(migratedSettings.platforms['gemini-desktop'].launchGuards, {
      launcherAppPath: '~/Applications/CustomGemini.app',
      requireTunPrefix: '198.18.',
      timezoneFile: '~/.config/tz'
    });
    assert.equal(migratedSettings.platforms['gemini-desktop'].hostConnectorId, 'mac-agent-host');
    assert.equal(migratedSettings.platforms['gemini-desktop'].useLegacyBridgeDir, true);

    // Extra files & subdirs copied.
    assert.equal(readFileSync(newPaths.codexAccountSalt, 'utf8'), 'salt-value-725\n');
    assert.equal(readFileSync(join(newPaths.blobsDir, 'sample.txt'), 'utf8'), 'blob-payload');
    assert.equal(readFileSync(join(newPaths.geminiDir, 'note.txt'), 'utf8'), 'gemini-data');

    // Sentinel written.
    const sentinel = JSON.parse(readFileSync(newPaths.migrationSentinel, 'utf8'));
    assert.equal(sentinel.fromVersion, '7.25.0');
    assert.equal(sentinel.legacyDataDir, resolve(legacyDir));
    assert.ok(typeof sentinel.migratedAt === 'string' && sentinel.migratedAt.length > 0);

    // Target already initialized must refuse overwrite.
    await assert.rejects(
      () => migrateLegacyToTensa({ legacyDataDir: legacyDir, newDataDir: newDir, home: tmp }),
      err => err.code === 'target-already-initialized'
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 3 Slice 2: migration fails closed on active legacy worktrees (DB and filesystem) without touching them', async () => {
  const tmp = makeTempDir();
  try {
    const { legacyDir } = createLegacyFixture(tmp, { withWorktreeRow: true, withWorktreeDir: true });
    const newDir = join(tmp, 'tensa-data');

    const active = findActiveLegacyWorktrees({ legacyDataDir: legacyDir });
    assert.ok(active.length >= 2);

    await assert.rejects(
      () => migrateLegacyToTensa({ legacyDataDir: legacyDir, newDataDir: newDir, home: tmp }),
      err => err.code === 'active-worktrees-present' && Array.isArray(err.worktrees) && err.worktrees.length >= 2
    );

    // Worktree directory untouched and target dir not initialized.
    assert.equal(existsSync(join(legacyDir, 'worktrees', 'wt-fs-1', 'README.md')), true);
    assert.equal(existsSync(join(newDir, 'state', 'state.db')), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 3 Slice 2: migration fails closed when busy (heldSlots > 0 or owner.lock.db held) and handles stale staging idempotently', async () => {
  const tmp = makeTempDir();
  try {
    const { legacyDir } = createLegacyFixture(tmp);
    const newDir = join(tmp, 'tensa-data');

    // 1. heldSlots > 0 fails closed.
    await assert.rejects(
      () => migrateLegacyToTensa({
        legacyDataDir: legacyDir,
        newDataDir: newDir,
        canStop: () => ({ ok: false, heldSlots: 2 }),
        home: tmp
      }),
      err => err.code === 'migration-busy'
    );

    // 2. Contended owner.lock.db fails closed.
    const lockPath = join(legacyDir, 'runtime', 'owner.lock.db');
    const holder = new DatabaseSync(lockPath);
    try {
      holder.exec('BEGIN EXCLUSIVE');
      await assert.rejects(
        () => migrateLegacyToTensa({
          legacyDataDir: legacyDir,
          newDataDir: newDir,
          canStop: () => ({ ok: true, heldSlots: 0 }),
          home: tmp
        }),
        err => err.code === 'migration-busy'
      );
    } finally {
      try { holder.exec('ROLLBACK'); } catch {}
      holder.close();
    }

    // 3. Stale .migrate-staging-* directory is cleaned up and rerun succeeds idempotently.
    const staleStaging = join(newDir, '.migrate-staging-stale-previous-run');
    mkdirSync(staleStaging, { recursive: true, mode: 0o700 });
    writeFileSync(join(staleStaging, 'partial.tmp'), 'leftover');

    const res = await migrateLegacyToTensa({
      legacyDataDir: legacyDir,
      newDataDir: newDir,
      canStop: () => ({ ok: true, heldSlots: 0 }),
      home: tmp
    });
    assert.equal(res.migrated, true);
    assert.equal(existsSync(staleStaging), false);
    assert.equal(existsSync(join(newDir, 'state', 'migration.done')), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 3 Slice 2: BuiltinMacAgentHost boolean legacy bridge single-point publishing, symlink rejection, and residual endpoint cleanup', async t => {
  const tmp = makeTempDir();
  try {
    // 1. assertSafeExistingBridgeDir rejects symlinks and enforces 0700.
    const realTarget = join(tmp, 'real-bridge');
    mkdirSync(realTarget, { recursive: true, mode: 0o755 });
    const symlinkBridge = join(tmp, 'link-bridge');
    symlinkSync(realTarget, symlinkBridge);

    assert.throws(
      () => assertSafeExistingBridgeDir(symlinkBridge),
      err => err.code === 'unsafe-bridge-dir'
    );

    assertSafeExistingBridgeDir(realTarget, { enforceMode: true });
    assert.equal(statSync(realTarget).mode & 0o777, 0o700);

    // 2. BuiltinMacAgentHost with useLegacyBridgeDir=true refuses symlink legacyBridgeDir.
    const newDataDir = join(tmp, 'new-tensa');
    const mockHostsys = { hostsysAbi: 1 };
    const badHost = new BuiltinMacAgentHost({
      dataDir: newDataDir,
      useLegacyBridgeDir: true,
      legacyBridgeDir: symlinkBridge,
      hostsys: mockHostsys
    });
    await assert.rejects(() => badHost.start(), err => err.code === 'unsafe-bridge-dir');

    // 3. BuiltinMacAgentHost with useLegacyBridgeDir=true publishes ONLY to legacyBridgeDir
    //    and cleans up residual endpoint.json in new defaultBridgeDir.
    const legacyBridgeDir = join(tmp, 'legacy-runtime', 'mac-agent-bridge');
    mkdirSync(legacyBridgeDir, { recursive: true, mode: 0o700 });
    const defaultBridgeDir = join(newDataDir, 'runtime', 'mac-agent-bridge');
    mkdirSync(defaultBridgeDir, { recursive: true, mode: 0o700 });
    const staleNewEndpoint = join(defaultBridgeDir, 'endpoint.json');
    writeFileSync(staleNewEndpoint, JSON.stringify({ stale: true }) + '\n', { mode: 0o600 });

    const host = new BuiltinMacAgentHost({
      dataDir: newDataDir,
      useLegacyBridgeDir: true,
      legacyBridgeDir,
      hostsys: mockHostsys,
      bridgeSource: join(ROOT, 'src', 'mac-agent-host', 'stdio-bridge.mjs')
    });
    try {
      try {
        await host.start();
      } catch (error) {
        if (error.code !== 'EPERM' || error.syscall !== 'listen' || error.address !== '127.0.0.1') throw error;
        t.diagnostic('Loopback denied. Simulating HTTP listen only for bridge publication checks.');
        writeFileSync(staleNewEndpoint, JSON.stringify({ stale: true }), { mode: 0o600 });
        t.mock.method(Server.prototype, 'listen', function (options, ready) {
          assert.equal(options.host, '127.0.0.1');
          this.address = () => ({ port: 18765 });
          queueMicrotask(ready);
          return this;
        }, { times: 1 });
        await host.start();
      }
      assert.equal(host.bridgeDir, legacyBridgeDir);
      assert.equal(existsSync(join(legacyBridgeDir, 'endpoint.json')), true);
      assert.equal(existsSync(join(legacyBridgeDir, 'bridge.mjs')), true);
      // Residual endpoint in new dir must be removed (single-point publishing, no split-brain).
      assert.equal(existsSync(staleNewEndpoint), false);
    } finally {
      await host.stop();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 3 Slice 2: stdio-bridge self-locates script dir with endpoint.json, obeys env priority, and enforces dual-track recursion guard', () => {
  const tmp = makeTempDir();
  try {
    // 1. Self-locates script directory when endpoint.json is alongside script.
    const selfDir = join(tmp, 'sandbox-bridge');
    mkdirSync(selfDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(selfDir, 'endpoint.json'), '{}');
    const fakeScriptUrl = pathToFileURL(join(selfDir, 'bridge.mjs')).href;
    assert.equal(
      resolveBridgeDir({
        env: { TENSA_BRIDGE_DIR: '/should/not/win' },
        scriptUrl: fakeScriptUrl
      }),
      selfDir
    );

    // 2. Without co-located endpoint.json, obeys TENSA_BRIDGE_DIR > AGY_MAC_AGENT_BRIDGE_DIR > TENSA_DATA_DIR > AGY_SUBAGENTS_DATA_DIR > default.
    const emptyScriptUrl = pathToFileURL(join(tmp, 'dist', 'mac-agent-bridge.mjs')).href;
    assert.equal(
      resolveBridgeDir({
        env: { TENSA_BRIDGE_DIR: '/tensa/bridge', AGY_MAC_AGENT_BRIDGE_DIR: '/agy/bridge' },
        scriptUrl: emptyScriptUrl
      }),
      '/tensa/bridge'
    );
    assert.equal(
      resolveBridgeDir({
        env: { AGY_MAC_AGENT_BRIDGE_DIR: '/agy/bridge' },
        scriptUrl: emptyScriptUrl
      }),
      '/agy/bridge'
    );
    assert.equal(
      resolveBridgeDir({
        env: { TENSA_DATA_DIR: '/tensa/data', AGY_SUBAGENTS_DATA_DIR: '/agy/data' },
        scriptUrl: emptyScriptUrl
      }),
      join('/tensa/data', 'runtime', 'mac-agent-bridge')
    );
    assert.equal(
      resolveBridgeDir({
        env: { AGY_SUBAGENTS_DATA_DIR: '/agy/data' },
        scriptUrl: emptyScriptUrl
      }),
      join('/agy/data', 'runtime', 'mac-agent-bridge')
    );
    assert.equal(
      resolveBridgeDir({
        env: {},
        scriptUrl: emptyScriptUrl,
        home: '/tmp/h',
        platform: 'darwin'
      }),
      join(getDefaultPluginDataDir('/tmp/h', 'darwin', {}), 'runtime', 'mac-agent-bridge')
    );

    // 3. Dual-track recursion guard blocks both TENSA_SUBAGENT_* and AGY_SUBAGENT_* when invoked directly.
    const bridgeEntry = existsSync(join(ROOT, 'dist', 'mac-agent-bridge.mjs'))
      ? join(ROOT, 'dist', 'mac-agent-bridge.mjs')
      : join(ROOT, 'src', 'mac-agent-host', 'stdio-bridge.mjs');
    for (const badEnv of [
      { TENSA_SUBAGENT_RUN_ID: 'run_t1' },
      { TENSA_SUBAGENT_DEPTH: '1' },
      { AGY_SUBAGENT_RUN_ID: 'run_a1' },
      { AGY_SUBAGENT_DEPTH: '2' }
    ]) {
      let exitCode = 0;
      let stderr = '';
      try {
        execFileSync(process.execPath, [bridgeEntry], {
          env: { PATH: process.env.PATH, ...badEnv },
          stdio: ['pipe', 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: 5000
        });
      } catch (err) {
        exitCode = err.status;
        stderr = err.stderr || '';
      }
      assert.equal(exitCode, 1, `Expected recursion guard exit 1 for ${JSON.stringify(badEnv)}`);
      assert.match(stderr, /Recursive subagent bridge launch denied/);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 3 Slice 2: profiles, service-client, notifications, and universal.mjs legacy cleanup & Tensa registration', async () => {
  const tmp = makeTempDir();
  try {
    // 1. profiles.mjs defaults & validation.
    const defaults = createDefaultSettings();
    assert.equal(defaults.platforms['gemini-desktop'].useLegacyBridgeDir, false);
    assert.deepEqual(defaults.global.updates, { autoCheckDaily: true, dismissedVersion: '' });

    const invalid = structuredClone(defaults);
    invalid.platforms['gemini-desktop'].useLegacyBridgeDir = '/some/arbitrary/path';
    assert.equal(validateSettings(invalid).ok, false);

    const store = new SettingsStore(join(tmp, 'settings.json'));
    const updated = store.update({
      global: { updates: { dismissedVersion: '1.0.1' } },
      platforms: { 'gemini-desktop': { useLegacyBridgeDir: true } }
    }, store.get().version);
    assert.equal(updated.global.updates.autoCheckDaily, true);
    assert.equal(updated.global.updates.dismissedVersion, '1.0.1');
    assert.equal(updated.platforms['gemini-desktop'].useLegacyBridgeDir, true);

    // 2. service-client.mjs accepts both io.tensa.daemon and local.agy-subagents.
    assert.equal(DEFAULT_SERVICE_LABEL, 'io.tensa.daemon');
    for (const lbl of ['io.tensa.daemon', 'io.tensa.daemon.test-1', 'local.agy-subagents', 'local.agy-subagents.test-1']) {
      const p = getDataPaths(join(tmp, 'svc-' + lbl));
      mkdirSync(p.stateDir, { recursive: true });
      writeFileSync(join(p.stateDir, 'service.json'), JSON.stringify({ label: lbl }));
      assert.equal(serviceLabel(p), lbl);
    }

    // 3. notifications.mjs prefers Tensa.app and uses Tensa title prefix.
    const fakeHome = join(tmp, 'home');
    const legacyLauncher = join(fakeHome, 'Applications', 'Subagents.app', 'Contents', 'MacOS', 'Subagents');
    mkdirSync(join(fakeHome, 'Applications', 'Subagents.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(legacyLauncher, 'legacy');
    assert.equal(resolveLauncherBinary(fakeHome), legacyLauncher);

    const tensaLauncher = join(fakeHome, 'Applications', 'Tensa.app', 'Contents', 'MacOS', 'Tensa');
    mkdirSync(join(fakeHome, 'Applications', 'Tensa.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(tensaLauncher, 'tensa');
    assert.equal(resolveLauncherBinary(fakeHome), tensaLauncher);

    const sent = [];
    const notifier = createDesktopNotifier({
      settingsStore: store,
      send: (title, msg, meta) => sent.push({ title, msg, meta })
    });
    notifier.notify({ status: 'approval_required', sessionId: 's1', title: 'Review PR', backend: 'codex' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, 'Tensa · Review PR');

    // 4. universal.mjs installs Tensa, cleans legacy agy-subagents MCP blocks, legacy plist, legacy Subagents.app, and links ~/.local/bin/tensa.
    const uHome = join(tmp, 'universal-home');
    const uPlugin = join(tmp, 'plugin-root');
    const uData = join(tmp, 'universal-data');
    mkdirSync(join(uPlugin, 'dist'), { recursive: true });
    mkdirSync(join(uPlugin, 'sidecars', 'core'), { recursive: true });
    mkdirSync(join(uPlugin, 'assets'), { recursive: true });
    mkdirSync(join(uPlugin, 'skills'), { recursive: true });
    mkdirSync(join(uPlugin, 'bin'), { recursive: true });
    writeFileSync(join(uPlugin, 'dist', 'mcp-server.mjs'), '// mcp\n');
    writeFileSync(join(uPlugin, 'dist', 'db-worker.mjs'), '// db\n');
    writeFileSync(join(uPlugin, 'dist', 'mac-agent-bridge.mjs'), '// bridge\n');
    writeFileSync(join(uPlugin, 'dist', 'peercred.node'), 'fake-addon');
    writeFileSync(join(uPlugin, 'dist', 'tensa-launcher'), 'fake-tensa-launcher', { mode: 0o755 });
    writeFileSync(join(uPlugin, 'dist', 'build-manifest.json'), JSON.stringify({ buildId: 'test-b1', bridgeProtocol: 1 }));
    writeFileSync(join(uPlugin, 'sidecars', 'core', 'main.mjs'), '// daemon\n');
    writeFileSync(join(uPlugin, 'assets', 'Subagents.icns'), 'icns-bytes');
    writeFileSync(join(uPlugin, 'skills', 'universal.md'), '# Tensa skill\n');
    writeFileSync(join(uPlugin, 'bin', 'tensa.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });

    // Seed legacy Claude JSON, Codex TOML, legacy LaunchAgent plist, and legacy Subagents.app.
    mkdirSync(join(uHome, '.codex'), { recursive: true });
    writeFileSync(join(uHome, '.claude.json'), JSON.stringify({
      mcpServers: {
        other: { command: '/bin/echo', args: ['hi'] },
        'agy-subagents': { command: '/usr/local/bin/node', args: ['/old/mcp.mjs'] }
      }
    }, null, 2) + '\n');
    writeFileSync(join(uHome, '.codex', 'config.toml'), [
      'model = "gpt-6.2-sol"',
      '',
      '# BEGIN agy-subagents managed',
      '[mcp_servers.agy-subagents]',
      'command = "/usr/local/bin/node"',
      'args = ["/old/mcp.mjs"]',
      'tool_timeout_sec = 300',
      '# END agy-subagents managed',
      ''
    ].join('\n'));
    const legacyPlistPath = join(uHome, 'Library', 'LaunchAgents', 'local.agy-subagents.plist');
    mkdirSync(join(uHome, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(legacyPlistPath, '<plist><dict><key>Label</key><string>local.agy-subagents</string></dict></plist>');
    const legacyAppDir = join(uHome, 'Applications', 'Subagents.app');
    mkdirSync(join(legacyAppDir, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(legacyAppDir, 'Contents', 'Resources'), { recursive: true });
    writeFileSync(join(legacyAppDir, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key><string>local.agy-subagents.launcher</string></dict></plist>');
    writeFileSync(join(legacyAppDir, 'Contents', 'MacOS', 'Subagents'), 'old-bin');
    writeFileSync(join(legacyAppDir, 'Contents', 'Resources', 'Subagents.icns'), 'old-icon');

    const ctlCalls = [];
    const loadedServices = new Set(['gui/501/local.agy-subagents']);
    const fakeCtl = (cmd, ...rest) => {
      ctlCalls.push([cmd, ...rest]);
      if (cmd === 'print') {
        if (!loadedServices.has(rest[0])) throw new Error('not loaded');
        return 'state = waiting\n';
      }
      if (cmd === 'bootout') {
        loadedServices.delete(rest[0]);
        return '';
      }
      if (cmd === 'bootstrap') {
        loadedServices.add(`${rest[0]}/io.tensa.daemon`);
        return '';
      }
      return '';
    };

    const uPaths = getDataPaths(uData, { home: uHome });
    const installRes = await manage(['--install', '--claude', '--codex'], {
      home: uHome,
      paths: uPaths,
      pluginRoot: uPlugin,
      platform: 'darwin',
      ctl: fakeCtl,
      getuid: () => 501,
      probeAbi: () => 1,
      verifyHelper: () => ({ ok: true })
    });
    assert.equal(installRes.installed, true);

    // Legacy LaunchAgent booted out and plist deleted; new io.tensa.daemon.plist written.
    assert.ok(ctlCalls.some(c => c[0] === 'bootout' && c[1] === 'gui/501/local.agy-subagents'));
    assert.equal(existsSync(legacyPlistPath), false);
    assert.equal(existsSync(join(uHome, 'Library', 'LaunchAgents', 'io.tensa.daemon.plist')), true);

    // Legacy Subagents.app removed; new Tensa.app created.
    assert.equal(existsSync(legacyAppDir), false);
    const tensaInfoPlist = readFileSync(join(uHome, 'Applications', 'Tensa.app', 'Contents', 'Info.plist'), 'utf8');
    assert.match(tensaInfoPlist, /io\.tensa\.launcher/);
    assert.match(tensaInfoPlist, /TensaNode/);
    assert.match(tensaInfoPlist, /TensaManager/);
    assert.match(tensaInfoPlist, /<string>tensa<\/string>/);

    // Claude JSON & Codex TOML cleaned of agy-subagents and populated with tensa.
    const claudeDoc = JSON.parse(readFileSync(join(uHome, '.claude.json'), 'utf8'));
    assert.equal(claudeDoc.mcpServers['agy-subagents'], undefined);
    assert.ok(claudeDoc.mcpServers.tensa);
    assert.deepEqual(claudeDoc.mcpServers.other, { command: '/bin/echo', args: ['hi'] });

    const codexRaw = readFileSync(join(uHome, '.codex', 'config.toml'), 'utf8');
    assert.doesNotMatch(codexRaw, /agy-subagents/);
    assert.match(codexRaw, /# BEGIN tensa managed/);
    const codexDoc = parseToml(codexRaw);
    assert.ok(codexDoc.mcp_servers.tensa);
    assert.equal(codexDoc.mcp_servers['agy-subagents'], undefined);

    // ~/.local/bin/tensa symlink created.
    const binLink = join(uHome, '.local', 'bin', 'tensa');
    assert.equal(lstatSync(binLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(binLink), join(uPlugin, 'bin', 'tensa.mjs'));

    // --doctor --gemini-host warns gently when useLegacyBridgeDir=true.
    mkdirSync(uPaths.stateDir, { recursive: true });
    const docSettings = createDefaultSettings();
    docSettings.platforms['gemini-desktop'].useLegacyBridgeDir = true;
    writeFileSync(uPaths.settingsJson, JSON.stringify(docSettings, null, 2) + '\n');
    const docRes = await manage(['--doctor', '--gemini-host'], {
      home: uHome,
      paths: uPaths,
      pluginRoot: uPlugin,
      platform: 'darwin',
      ctl: fakeCtl,
      getuid: () => 501,
      probeAbi: () => 1,
      verifyHelper: () => ({ ok: true })
    });
    assert.equal(docRes.macAgentHost.useLegacyBridgeDir, true);
    assert.ok(docRes.warnings.some(w => /useLegacyBridgeDir/i.test(w)));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 3 Slice 2 regressions: .migration-tx.json crash-resume, dual-lock contention, and full 7.25.0 universal --upgrade', async () => {
  const tmp = makeTempDir();
  try {
    // 1. Crash-resumable migration via .migration-tx.json
    const { legacyDir } = createLegacyFixture(join(tmp, 'case1'));
    const newDir = join(tmp, 'tensa-crash');
    mkdirSync(join(newDir, 'state'), { recursive: true, mode: 0o700 });
    writeFileSync(join(newDir, 'state', 'state.db'), 'partial-copy-before-crash', { mode: 0o600 });
    writeFileSync(join(newDir, '.migration-tx.json'), JSON.stringify({ v: 1, legacyDataDir: legacyDir }) + '\n', { mode: 0o600 });

    assert.equal(detectLegacyMigrationNeeded({ legacyDataDir: legacyDir, newDataDir: newDir, home: tmp }), true);
    const resumed = await migrateLegacyToTensa({ legacyDataDir: legacyDir, newDataDir: newDir, home: tmp });
    assert.equal(resumed.migrated, true);
    assert.equal(existsSync(join(newDir, '.migration-tx.json')), false);
    assert.equal(existsSync(join(newDir, 'state', 'migration.done')), true);

    // 2. Target owner.lock.db contention fails closed with migration-busy
    const { legacyDir: legacyLockSrc } = createLegacyFixture(join(tmp, 'case2'));
    const newLockDst = join(tmp, 'tensa-lock');
    mkdirSync(join(newLockDst, 'runtime'), { recursive: true, mode: 0o700 });
    const blocker = new DatabaseSync(join(newLockDst, 'runtime', 'owner.lock.db'));
    blocker.exec('PRAGMA journal_mode = DELETE');
    blocker.exec('BEGIN EXCLUSIVE');
    try {
      await assert.rejects(
        () => migrateLegacyToTensa({ legacyDataDir: legacyLockSrc, newDataDir: newLockDst, home: tmp }),
        err => err.code === 'migration-busy'
      );
    } finally {
      try { blocker.exec('ROLLBACK'); } catch {}
      blocker.close();
    }

    // 3. Full 7.25.0 -> 1.0.0 universal --upgrade with legacy universal-install.json & service.json
    const uHome = join(tmp, 'u725-home');
    const uLegacy = getLegacyPluginDataDir(uHome);
    const uTensa = getDefaultPluginDataDir(uHome, 'darwin');
    const uPlugin = join(tmp, 'u725-plugin');
    mkdirSync(join(uPlugin, 'dist'), { recursive: true });
    mkdirSync(join(uPlugin, 'sidecars', 'core'), { recursive: true });
    mkdirSync(join(uPlugin, 'assets'), { recursive: true });
    mkdirSync(join(uPlugin, 'skills'), { recursive: true });
    mkdirSync(join(uPlugin, 'bin'), { recursive: true });
    writeFileSync(join(uPlugin, 'dist', 'mcp-server.mjs'), '// mcp\n');
    writeFileSync(join(uPlugin, 'dist', 'db-worker.mjs'), '// db\n');
    writeFileSync(join(uPlugin, 'dist', 'mac-agent-bridge.mjs'), '// bridge\n');
    writeFileSync(join(uPlugin, 'dist', 'peercred.node'), 'fake-addon');
    writeFileSync(join(uPlugin, 'dist', 'tensa-launcher'), 'fake-tensa-launcher', { mode: 0o755 });
    writeFileSync(join(uPlugin, 'dist', 'build-manifest.json'), JSON.stringify({ buildId: 'test-b1', bridgeProtocol: 1, minSchemaVersion: 8 }));
    writeFileSync(join(uPlugin, 'sidecars', 'core', 'main.mjs'), '// daemon\n');
    writeFileSync(join(uPlugin, 'assets', 'Subagents.icns'), 'icns-bytes');
    writeFileSync(join(uPlugin, 'skills', 'universal.md'), '# Tensa skill\n');
    writeFileSync(join(uPlugin, 'bin', 'tensa.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });

    const { legacyDir: seededLegacy } = createLegacyFixture(join(tmp, 'case3'), { withEndpoint: true });
    mkdirSync(join(uLegacy, 'state'), { recursive: true, mode: 0o700 });
    mkdirSync(join(uLegacy, 'runtime', 'mac-agent-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(join(uLegacy, 'state', 'state.db'), readFileSync(join(seededLegacy, 'state', 'state.db')), { mode: 0o600 });
    writeFileSync(join(uLegacy, 'state', 'settings.json'), readFileSync(join(seededLegacy, 'state', 'settings.json')), { mode: 0o600 });
    writeFileSync(join(uLegacy, 'runtime', 'mac-agent-bridge', 'endpoint.json'), JSON.stringify({ port: 12345 }) + '\n', { mode: 0o600 });
    mkdirSync(join(uHome, 'Library', 'LaunchAgents'), { recursive: true });
    mkdirSync(join(uHome, '.codex'), { recursive: true });
    const legacyPlist = join(uHome, 'Library', 'LaunchAgents', 'local.agy-subagents.plist');
    writeFileSync(legacyPlist, '<plist><dict><key>Label</key><string>local.agy-subagents</string></dict></plist>\n');
    const claudeCfg = join(uHome, '.claude.json');
    const claudeContent = JSON.stringify({ mcpServers: { 'agy-subagents': { command: 'node', args: ['/old/mcp.mjs'] } } }, null, 2) + '\n';
    writeFileSync(claudeCfg, claudeContent);
    const legacyServiceJson = join(uLegacy, 'state', 'service.json');
    writeFileSync(legacyServiceJson, JSON.stringify({ label: 'local.agy-subagents' }) + '\n', { mode: 0o600 });
    writeFileSync(join(uLegacy, 'state', 'universal-install.json'), JSON.stringify({
      label: 'local.agy-subagents',
      clients: ['claude'],
      files: {
        [legacyPlist]: { edited: false, digest: 'old' },
        [legacyServiceJson]: { edited: false, digest: 'old' }
      }
    }, null, 2) + '\n', { mode: 0o600 });

    const loaded = new Set(['gui/501/local.agy-subagents']);
    const fakeCtl = (cmd, ...rest) => {
      if (cmd === 'print') {
        if (!loaded.has(rest[0])) throw Object.assign(new Error('not loaded'), { status: 113 });
        return 'state = waiting\n';
      }
      if (cmd === 'bootout') {
        loaded.delete(rest[0]);
        return '';
      }
      if (cmd === 'bootstrap') {
        loaded.add(`${rest[0]}/io.tensa.daemon`);
        return '';
      }
      return '';
    };

    const upRes = await manage(['--upgrade'], {
      home: uHome,
      paths: getDataPaths(uTensa, { home: uHome }),
      pluginRoot: uPlugin,
      platform: 'darwin',
      ctl: fakeCtl,
      getuid: () => 501,
      probeAbi: () => 1,
      verifyHelper: () => ({ ok: true })
    });
    assert.equal(upRes.installed, true);
    assert.equal(upRes.migration?.migrated, true);
    assert.deepEqual(upRes.clients, ['claude']);
    const newManifest = JSON.parse(readFileSync(join(uTensa, 'state', 'universal-install.json'), 'utf8'));
    assert.equal(newManifest.label, 'io.tensa.daemon');
    assert.deepEqual(newManifest.clients, ['claude']);
    const newService = JSON.parse(readFileSync(join(uTensa, 'state', 'service.json'), 'utf8'));
    assert.equal(newService.label, 'io.tensa.daemon');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('migration refuses dangling target links and leaves the link and original intact', async t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { legacyDir } = createLegacyFixture(tmp);
  for (const name of ['gemini', 'gemini/note.txt']) {
    const newDataDir = join(tmp, 'new-' + name.length);
    const link = join(newDataDir, name);
    mkdirSync(join(link, '..'), { recursive: true });
    symlinkSync('missing', link);
    await assert.rejects(migrateLegacyToTensa({ legacyDataDir: legacyDir, newDataDir, home: tmp }),
      { code: 'unsafe-migration-target' });
    assert.equal(readlinkSync(link), 'missing');
    assert.equal(readFileSync(join(legacyDir, 'gemini/note.txt'), 'utf8'), 'gemini-data');
    assert.ok(!existsSync(join(newDataDir, 'state/migration.done')));
  }
});
