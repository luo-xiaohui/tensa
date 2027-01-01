import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { kernelProcessInfo } from '../src/shared/peer-auth.mjs';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../src/db/schema.mjs';
import { pathToFileURL } from 'node:url';
import { runCli } from '../bin/tensa.mjs';
import { isDirectEntry } from '../src/cli/entry.mjs';
import { inspectCliPath, resolveInstallLayout } from '../src/cli/install-layout.mjs';
import { manage } from '../src/cli/manager.mjs';
import { advanceTransaction, recoverPendingTransaction, removeStagingDir, swapVersionSymlinksAtomic } from '../src/cli/transaction.mjs';
import { upgradeRelease, rollbackRelease } from '../src/cli/updater.mjs';
import { getDataPaths, getTensaHomeDir, NON_MAC_SUPPORTED_SCOPE } from '../src/shared/constants.mjs';
import { verifyLayer1CoreJs } from '../scripts/install-policy.mjs';

const root = resolve(import.meta.dirname, '..');
const read = path => readFileSync(path, 'utf8');
function put(path, text = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'w4a-'));
  t.after(() => removeStagingDir(home));
  const paths = getDataPaths(join(home, 'data'), { home });
  const tensaHome = getTensaHomeDir(home);
  const current = join(tensaHome, 'current');
  const cliLink = join(home, '.local/bin/tensa');
  const calls = [];
  const ctl = (action, ...args) => {
    calls.push([action, ...args]);
    if (action === 'print') throw Error('not loaded');
  };
  const opts = { home, paths, platform: 'darwin', ctl, env: { PATH: dirname(cliLink) }, probeAbi: () => 1 };
  return { home, paths, tensaHome, current, cliLink, calls, opts };
}
function fixture(pluginRoot, version = '1.0.0') {
  for (const file of ['bin/tensa.mjs', 'scripts/universal.mjs', 'dist/mcp-server.mjs', 'dist/db-worker.mjs', 'dist/mac-agent-bridge.mjs',
    'dist/tensa-launcher', 'skills/universal.md', 'assets/Tensa.icns', 'sidecars/core/main.mjs']) {
    put(join(pluginRoot, file), 'fixture');
  }
  chmodSync(join(pluginRoot, 'bin/tensa.mjs'), 0o755);
  chmodSync(join(pluginRoot, 'dist/tensa-launcher'), 0o755);
  put(join(pluginRoot, 'dist/build-manifest.json'), JSON.stringify({
    version, hostsysAbi: 1, bridgeProtocol: 1, buildId: 'deadbeef', minSchemaVersion: 8
  }));
  put(join(pluginRoot, 'package.json'), JSON.stringify({ version }));
  chmodSync(join(pluginRoot, 'dist/tensa-launcher'), 0o755);
  put(join(pluginRoot, 'dist/peercred.node'), 'fixture');
  if (process.platform === 'darwin') copyFileSync(join(root, 'dist/peercred.node'), join(pluginRoot, 'dist/peercred.node'));
}
function cliDeps(home, extra = {}) {
  const out = [], errors = [];
  return { home, platform: 'darwin', dataPaths: getDataPaths(join(home, 'data'), { home }),
    env: { PATH: '' }, stdout: { write: s => out.push(s) }, stderr: { write: s => errors.push(s) },
    execLaunchctl() { throw Error('not loaded'); }, out, errors, ...extra };
}

test('bundled entries run once through current, including launcher manager and renamed bundles', t => {
  const { home, current, tensaHome, cliLink } = setup(t);
  const version = join(tensaHome, 'versions/1.0.0');
  mkdirSync(version, { recursive: true });
  symlinkSync(version, current);
  mkdirSync(dirname(cliLink), { recursive: true });
  symlinkSync(join(current, 'bin/tensa.mjs'), cliLink);
  const env = { ...process.env, HOME: home, TENSA_DATA_DIR: join(home, 'data') };
  const node = (...args) => execFileSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' });
  node('scripts/package-release.mjs', '--arch', process.arch, '--out', home, '--skip-native-check');
  execFileSync('/usr/bin/tar', ['-xzf', join(home, readdirSync(home).find(n => n.endsWith('.tar.gz'))), '-C', version], { env });
  const universal = join(current, 'scripts/universal.mjs');
  assert.equal(isDirectEntry(pathToFileURL(universal), 'universal.mjs', join(version, 'scripts/universal.mjs')), true);
  assert.equal(isDirectEntry(pathToFileURL(cliLink), 'universal.mjs', cliLink), false);
  assert.equal(isDirectEntry(pathToFileURL(join(home, 'tensa.mjs')), 'tensa.mjs', join(home, 'tensa.mjs')), true);
  assert.ok(JSON.parse(node(cliLink, '--version', '--json')).version);
  assert.ok(JSON.parse(node(universal, '--print-gemini-mcp')).command);
  const renamed = join(home, 'combined.mjs');
  copyFileSync(cliLink, renamed);
  assert.equal(node(renamed, '--version'), '');
});

test('managed registration, PATH shadowing, foreign CLI protection and forced uninstall backups', async t => {
  const { home, opts, current, tensaHome, cliLink, paths } = setup(t);
  const pluginRoot = join(tensaHome, 'versions/1.0.0');
  fixture(pluginRoot);
  symlinkSync(pluginRoot, current);
  opts.pluginRoot = pluginRoot;
  const foreign = join(home, 'bin/tensa');
  put(foreign, 'foreign');
  chmodSync(foreign, 0o755);
  opts.env.PATH = dirname(foreign) + ':' + dirname(cliLink);
  assert.equal(inspectCliPath({ home, env: { PATH: dirname(cliLink) + '-other' } }).pathConfigured, false);
  const installed = await manage(['--install', '--claude'], opts);
  assert.equal(installed.shadowedBy, foreign);
  assert.equal(installed.registrationRoot, current);
  assert.equal(installed.source, 'managed');
  assert.equal(readlinkSync(cliLink), join(current, 'bin/tensa.mjs'));
  for (const path of ['Library/LaunchAgents/io.tensa.daemon.plist', '.claude.json', 'Applications/Tensa.app/Contents/Info.plist']) {
    assert.ok(read(join(home, path)).includes(current));
    assert.ok(!read(join(home, path)).includes(pluginRoot));
  }
  assert.equal((await manage(['--upgrade'], opts)).registrationRoot, current);
  rmSync(cliLink);
  symlinkSync(foreign, cliLink);
  const edited = join(home, '.claude/skills/tensa/SKILL.md');
  put(edited, 'user edit');
  await assert.rejects(manage(['--uninstall'], opts), /conflict/);
  const removed = await manage(['--uninstall', '--force'], opts);
  assert.ok(readdirSync(removed.backupDir).some(n => read(join(removed.backupDir, n)) === 'user edit'));
  assert.equal(readlinkSync(cliLink), foreign);
  put(join(paths.stateDir, 'universal-install.json'), '{');
  const doctor = await manage(['--doctor', '--strict'], opts);
  assert.match(doctor.manifestError, /universal-install/);
  assert.equal(doctor.exitCode, 1);
  assert.equal(doctor.shadowedBy, foreign);
  const deps = cliDeps(home, { pluginRoot, env: opts.env });
  await runCli(['status', '--json'], deps);
  assert.equal(JSON.parse(deps.out[0]).shadowedBy, foreign);
});

test('unpacked installs give guidance, Git checkout blocks online upgrade before network or writes', async t => {
  const { home, opts, tensaHome } = setup(t);
  const pluginRoot = join(home, 'Downloads/tensa');
  fixture(pluginRoot);
  assert.match((await manage(['--install', '--service-only'], { ...opts, pluginRoot })).installHint, /install.sh/);
  rmSync(join(pluginRoot, 'bin/tensa.mjs'));
  assert.ok(verifyLayer1CoreJs({ pluginRoot }).missing.includes('bin/tensa.mjs'));
  const checkout = join(home, '.gemini/config/plugins/tensa');
  mkdirSync(join(checkout, '.git'), { recursive: true });
  assert.equal(resolveInstallLayout({ home, pluginRoot: checkout }).source, 'development');
  await assert.rejects(upgradeRelease({ home, force: true, fetchImpl: assert.fail }), { code: 'plugin-git-checkout' });
  assert.equal(existsSync(tensaHome), false);
});

test('dry runs preserve action and refuse pending journals without locking or recovering', async t => {
  const { home, opts, tensaHome, paths } = setup(t);
  const pluginRoot = join(home, 'source');
  fixture(pluginRoot);
  for (const action of ['install', 'upgrade']) {
    const deps = cliDeps(home, { manage: (args, params) => manage(args, { ...opts, pluginRoot, dryRun: params.dryRun }) });
    const result = await runCli([action, '--dry-run', '--json'], deps);
    assert.equal(result.data.action, action);
    assert.equal(!!result.data.selectionRequired, action === 'install');
  }
  assert.equal(existsSync(paths.root), false);
  assert.equal((await rollbackRelease({ home, dryRun: true })).code, 'no-previous-version');
  assert.equal(existsSync(tensaHome), false);
  const journal = join(tensaHome, 'transaction.json');
  put(journal, '{pending');
  const before = statSync(tensaHome).mtimeMs;
  for (const result of [await upgradeRelease({ home, dryRun: true }), await rollbackRelease({ home, dryRun: true }),
    await manage(['--install'], { ...opts, dryRun: true })]) {
    assert.equal(result.code, 'pending-transaction');
    assert.equal(result.recoveryRequired, true);
  }
  assert.equal(read(journal), '{pending');
  assert.equal(statSync(tensaHome).mtimeMs, before);
  assert.deepEqual(readdirSync(tensaHome), ['transaction.json']);
});

test('link transaction preserves foreign CLI even under force and rolls verified service forward', t => {
  const { current, tensaHome, cliLink } = setup(t);
  const targetVersionDir = join(tensaHome, 'versions/1.0.0');
  fixture(targetVersionDir);
  put(cliLink, 'external');
  symlinkSync('old', current);
  const opts = { tensaHome, cliLink, targetVersionDir, version: '1.0.0' };
  assert.ok(swapVersionSymlinksAtomic(opts).cliWarning);
  recoverPendingTransaction(tensaHome);
  assert.equal(read(cliLink), 'external');
  const swap = () => swapVersionSymlinksAtomic({ ...opts, force: true });
  assert.equal(swap().phase, 'links-swapped');
  recoverPendingTransaction(tensaHome);
  assert.equal(read(cliLink), 'external');
  assert.equal(readlinkSync(current), 'old');
  const tx = swap();
  advanceTransaction(tensaHome, tx, 'db-applied');
  advanceTransaction(tensaHome, tx, 'service-verified');
  assert.equal(recoverPendingTransaction(tensaHome).phase, 'committed');
  assert.equal(readlinkSync(current), targetVersionDir);
  assert.equal(read(cliLink), 'external');
  assert.equal(recoverPendingTransaction(tensaHome), null);
});

test('install migrates 7.25 before bootstrap and keeps legacy plist on migration failure', async t => {
  for (const fail of [true, false]) {
    const { home, opts, paths } = setup(t);
    opts.pluginRoot = join(home, 'plugin');
    fixture(opts.pluginRoot);
    const legacyAgent = join(home, 'Library/LaunchAgents/local.agy-subagents.plist');
    put(legacyAgent, 'legacy');
    const legacyDb = join(paths.legacyDataDir, 'state/state.db');
    put(legacyDb);
    const db = new DatabaseSync(legacyDb);
    db.exec("CREATE TABLE history(value); INSERT INTO history VALUES ('7.25')");
    db.close();
    const events = [];
    let loaded = true;
    opts.ctl = (action, target, agent) => {
      if (action === 'print') {
        if (loaded && target.endsWith('local.agy-subagents')) return 'idle';
        throw Error('not loaded');
      }
      if (action === 'bootout') { loaded = false; events.push('stop'); }
      if (action === 'bootstrap') {
        if (agent === legacyAgent) { events.push('restore'); return; }
        assert.ok(existsSync(legacyAgent));
        assert.equal(existsSync(paths.migrationSentinel), false, 'sentinel must stay deferred until install succeeds');
        assert.ok(existsSync(join(paths.root, '.migration-tx.json')));
        const migrated = new DatabaseSync(paths.stateDb, { readOnly: true });
        try { assert.equal(migrated.prepare('SELECT value FROM history').get().value, '7.25'); }
        finally { migrated.close(); }
        events.push('start');
      }
    };
    if (fail) put(paths.runtimeDir, 'block lock directory');
    const install = manage(['--install', '--service-only'], opts);
    if (fail) {
      await assert.rejects(install);
      assert.deepEqual(events, ['stop', 'restore']);
      assert.ok(existsSync(legacyAgent));
      assert.equal(existsSync(paths.stateDb), false);
    } else {
      assert.equal((await install).migration.migrated, true);
      assert.ok(existsSync(paths.migrationSentinel), 'sentinel written after install completes');
      assert.equal(existsSync(join(paths.root, '.migration-tx.json')), false);
      assert.deepEqual(events, ['stop', 'start']);
      assert.equal(existsSync(legacyAgent), false);
    }
  }
});

test('update-check --force keeps ETag and distinguishes not found, invalid and offline', async t => {
  const { home } = setup(t);
  const assets = {};
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    const file = 'tensa-v1.0.0-' + arch + '.tar.gz';
    assets[arch] = { file, url: 'https://github.com/example/releases/' + file, sha256: 'a'.repeat(64), size: 1 };
  }
  const manifest = { schemaVersion: 1, epoch: 1, version: '1.0.0', tag: 'v1.0.0', buildId: 'deadbeef',
    minNode: '24.0.0', minMacOS: '14.0', hostsysAbi: 1, minSchemaVersion: 8, assets };
  const seen = [];
  const deps = cliDeps(home, { fetchImpl: async (_, { headers }) => {
    seen.push(headers.get('if-none-match'));
    return seen.length === 1 ? Response.json(manifest, { headers: { etag: 'abc' } }) : new Response(null, { status: 304 });
  } });
  for (const flags of [[], [], ['--force']]) assert.equal((await runCli(['update-check', ...flags], deps)).exitCode, 0);
  assert.deepEqual(seen, [null, 'abc']);
  for (const [errorCode, fetchImpl] of [['release-not-found', async () => new Response('', { status: 404 })],
    ['invalid-manifest', async () => Response.json({})], ['network-offline', async () => { throw Error('offline'); }]]) {
    const result = await runCli(['update-check', '--force'], { ...deps, fetchImpl });
    assert.equal(result.data.errorCode, errorCode);
  }
});

test('CLI rejects orphan SHA, shows rollback, prints doctor before bundle failure and shares scope', async t => {
  const { home } = setup(t);
  const deps = cliDeps(home, { manage: async () => ({ problems: ['diagnosis'] }),
    createDoctorBundle() { throw Error('no space'); } });
  assert.equal((await runCli(['upgrade', '--sha256', '0'.repeat(64)], deps)).exitCode, 2);
  assert.equal((await runCli(['doctor', '--bundle'], deps)).exitCode, 1);
  assert.match(deps.out.at(-1), /diagnosis/);
  assert.match(deps.errors.at(-1), /no space/);
  deps.manage = async () => { throw Object.assign(Error('failed'), { rollback: { status: 'rolled-back' } }); };
  await runCli(['upgrade', '--force'], deps);
  assert.match(deps.errors.at(-1), /rolled-back/);
  assert.ok(NON_MAC_SUPPORTED_SCOPE.includes('status'));
  assert.deepEqual((await runCli(['status'], { ...deps, platform: 'linux' })).data.supportedScope, NON_MAC_SUPPORTED_SCOPE);
});

test('release dry run, forced repair, WAL downgrade gate, rollback integrity, health and accessibility', async t => {
  const { home, paths, tensaHome, current } = setup(t);
  const fromTarball = join(home, 'payload.tar.gz');
  const opts = { home, dataDir: paths.root, fromTarball, applyServiceUpgrade: async () => ({ ok: true }) };
  function stage(version) {
    const dir = join(home, version);
    fixture(dir, version);
    execFileSync('/usr/bin/tar', ['--format=ustar', '-czf', fromTarball, '-C', dir, 'bin', 'scripts', 'dist', 'sidecars', 'package.json'],
      { env: { ...process.env, HOME: home, COPYFILE_DISABLE: '1' } });
    opts.expectedSha256 = createHash('sha256').update(readFileSync(fromTarball)).digest('hex');
  }
  stage('1.0.0');
  assert.ok((await upgradeRelease({ ...opts, dryRun: true })).ok);
  assert.ok(!existsSync(tensaHome));
  const one = await upgradeRelease(opts);
  const empty = await rollbackRelease(opts);
  assert.equal(empty.code, 'no-previous-version');
  assert.deepEqual(empty.installedVersions, ['1.0.0']);
  assert.equal((await rollbackRelease({ ...opts, toVersion: '0.8.0' })).code, 'version-not-installed');
  assert.equal((await rollbackRelease({ ...opts, toVersion: '1.0.0' })).code, 'already-current');
  stage('1.0.1');
  const two = await upgradeRelease(opts);
  const file = join(one.targetVersionDir, 'bin/tensa.mjs');
  chmodSync(file, 0o600);
  put(file, 'damaged');
  await assert.rejects(rollbackRelease(opts), { code: 'integrity-check-failed' });
  stage('1.0.0');
  await assert.rejects(upgradeRelease({ ...opts, force: true, expectedSha256: '0'.repeat(64) }), /SHA256/);
  mkdirSync(paths.stateDir, { recursive: true });
  const db = new DatabaseSync(paths.stateDb);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=9');
  const times = () => [paths.stateDir, paths.stateDb, paths.stateDb + '-shm', paths.stateDb + '-wal']
    .map(path => statSync(path, { bigint: true }).mtimeNs);
  try {
    const before = times();
    for (const dryRun of [true, false]) {
      await assert.rejects(upgradeRelease({ ...opts, version: '1.0.0', dryRun, force: true }), { code: 'schema-downgrade-blocked' });
    }
    assert.deepEqual(times(), before);
    db.exec('PRAGMA user_version=8');
  } finally { db.close(); }
  const repaired = await upgradeRelease({ ...opts, force: true });
  assert.equal(read(join(repaired.versionBackup, 'bin/tensa.mjs')), 'damaged');
  assert.equal(read(file), 'fixture');
  const calls = [];
  await assert.rejects(rollbackRelease({ ...opts, verifyServiceHealth: ({ restoring }) => {
    calls.push(restoring);
    return restoring;
  } }), /health/);
  assert.deepEqual(calls, [false, true]);
  assert.equal(readlinkSync(current), one.targetVersionDir);
  const result = await rollbackRelease({ ...opts, env: { ...process.env, TENSA_LANG: 'zh-CN' }, probeNativeAx: async () => ({ ok: true, axTrusted: false }) });
  assert.equal(readlinkSync(current), two.targetVersionDir);
  assert.match(result.accessibilityWarning, /辅助功能/);
});

test('database backup captures final drained writes and survives successful rollback', async t => {
  const { home, paths, current, tensaHome } = setup(t);
  const target = join(tensaHome, 'versions/1.0.0');
  fixture(target);
  put(join(target, '.tensa-release.json'), JSON.stringify({ sha256: 'a'.repeat(64), minSchemaVersion: 8 }));
  symlinkSync(join(tensaHome, 'versions/1.0.1'), current);
  symlinkSync(target, join(tensaHome, 'previous'));
  mkdirSync(paths.stateDir, { recursive: true });
  const saved = join(home, 'saved.db');
  const sql = (path, statement) => {
    const db = new DatabaseSync(path);
    try { db.exec(statement); } finally { db.close(); }
  };
  const last = path => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare('SELECT MAX(value) AS value FROM history').get().value; }
    finally { db.close(); }
  };
  sql(saved, 'PRAGMA user_version=8; CREATE TABLE history(value); INSERT INTO history VALUES(1)');
  sql(paths.stateDb, 'PRAGMA user_version=9; CREATE TABLE history(value); INSERT INTO history VALUES(2)');
  const events = [];
  const journal = () => JSON.parse(read(join(tensaHome, 'transaction.json')));
  const result = await rollbackRelease({
    home, dbPath: paths.stateDb, restoreDbBackup: saved,
    stopRunningService() {
      events.push('stop');
      assert.equal(existsSync(journal().database.before), false);
      sql(paths.stateDb, 'INSERT INTO history VALUES(3)');
    },
    applyServiceUpgrade() {
      events.push('start');
      assert.equal(journal().phase, 'db-applied');
      assert.equal(last(journal().database.before), 3);
      assert.equal(last(paths.stateDb), 1);
    },
    verifyServiceHealth() { events.push('health'); return true; }
  });
  assert.deepEqual(events, ['stop', 'start', 'health']);
  assert.equal(last(result.databaseBackup), 3);
  assert.equal(statSync(result.databaseBackup).mode & 0o777, 0o600);
  assert.equal(existsSync(join(tensaHome, 'transaction.json')), false);
});

function sql(path, statement, query) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    if (statement) db.exec(statement);
    if (query) return db.prepare(query).get();
  } finally { db.close(); }
}

function legacyInstall(t) {
  const context = setup(t);
  const { home, opts, paths } = context;
  opts.pluginRoot = join(home, 'plugin');
  fixture(opts.pluginRoot);
  const agent = join(home, 'Library/LaunchAgents/local.agy-subagents.plist');
  const source = join(paths.legacyDataDir, 'state/state.db');
  const journal = join(paths.root, '.migration-tx.json');
  const manifest = join(paths.stateDir, 'universal-install.json');
  put(agent, 'legacy');
  sql(source, "PRAGMA user_version=8; CREATE TABLE sessions(session_id TEXT); INSERT INTO sessions VALUES('first')");
  let running = true;
  const events = [];
  opts.ctl = (action, service, plist) => {
    const legacy = service.endsWith('/local.agy-subagents') || plist === agent;
    if (action === 'print') {
      if (legacy && running) return 'state = waiting';
      throw Error('not loaded');
    }
    if (legacy) running = action === 'bootstrap';
    events.push((legacy ? 'old ' : 'new ') + action);
  };
  return { ...context, agent, source, journal, manifest, events };
}

test('legacy KeepAlive requires L3 on migration unless --no-gemini-host overrides it', async t => {
  const { opts, agent, events, paths } = legacyInstall(t);
  put(agent, '<key>KeepAlive</key><true/>');
  const install = (...flags) => manage(['--install', '--service-only', ...flags], opts);
  await assert.rejects(install(), { code: 'build-missing', message: /gemini-native-driver/ });
  assert.deepEqual(events, ['old bootout', 'old bootstrap']);
  assert.ok((await install('--no-gemini-host')).migration.migrated);
  assert.notEqual(JSON.parse(read(join(paths.stateDir, 'service.json'))).keepAlive, true);
});

test('--no-gemini-host also overrides migrated builtin settings for L3', async t => {
  const { opts, paths } = legacyInstall(t);
  put(join(paths.legacyDataDir, 'state/settings.json'), JSON.stringify({
    platforms: { 'gemini-desktop': { hostMode: 'builtin' } }
  }));
  const result = await manage(['--install', '--service-only', '--no-gemini-host'], opts);
  assert.ok(result.migration.migrated);
  assert.notEqual(JSON.parse(read(join(paths.stateDir, 'service.json'))).keepAlive, true);
});

test('migrating a builtin Gemini host rechecks L3 and restores the legacy service on failure', async t => {
  const { opts, paths, agent, source, journal, events } = legacyInstall(t);
  const settings = join(paths.legacyDataDir, 'state/settings.json');
  const original = JSON.stringify({ platforms: { 'gemini-desktop': { hostMode: 'builtin' } } });
  put(settings, original);
  const install = () => manage(['--install', '--service-only'], opts);
  await assert.rejects(install(), { code: 'build-missing', message: /gemini-native-driver/ });
  assert.deepEqual(events, ['old bootout', 'old bootstrap']);
  assert.equal(read(agent), 'legacy');
  assert.equal(read(settings), original);
  assert.equal(sql(source, '', 'SELECT session_id FROM sessions').session_id, 'first');
  assert.equal(existsSync(paths.migrationSentinel), false);
  assert.ok(existsSync(journal));

  const helper = join(opts.pluginRoot, 'dist/gemini-native-driver');
  put(helper, '#!/bin/sh\nexit 0\n');
  chmodSync(helper, 0o755);
  // The restored builtin policy requests a resident service. Simulate launchd scheduling it.
  const ctl = opts.ctl;
  opts.ctl = (action, ...args) => action === 'print' && events.at(-1) === 'new bootstrap'
    ? 'scheduled' : ctl(action, ...args);
  sql(source, "INSERT INTO sessions VALUES('after restart')");
  assert.ok((await install()).migration.migrated);
  assert.equal(sql(paths.stateDb, '', 'SELECT count(*) AS n FROM sessions').n, 2);
  assert.equal(JSON.parse(read(paths.settingsJson)).platforms['gemini-desktop'].hostMode, 'builtin');
  assert.ok(existsSync(paths.migrationSentinel) && !existsSync(journal));
});

test('schema 8 empty WAL is replaceable, nonempty sessions preserve the legacy plist', async t => {
  for (const occupied of [false, true]) {
    const { home, paths, opts, agent, events } = legacyInstall(t);
    const seed = join(home, 'seed.db');
    const db = new DatabaseSync(seed);
    try {
      db.exec('PRAGMA journal_mode=WAL');
      runMigrations(db);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8);
      if (occupied) db.exec("INSERT INTO sessions(session_id,backend,role,title,conversation_id,cwd,effective_cwd,model,effort,permission,backend_session_id,start_fingerprint_json,worktree_path,status,turn_count,created_at,updated_at) VALUES('local','codex','reviewer','test','c','/','/','m','high','read-only','b','{}','','idle',1,1,1)");
      mkdirSync(paths.stateDir, { recursive: true });
      for (const suffix of ['', '-wal', '-shm']) copyFileSync(seed + suffix, paths.stateDb + suffix);
    } finally { db.close(); }
    assert.ok(statSync(paths.stateDb + '-wal').size);
    const install = manage(['--install', '--service-only'], opts);
    if (occupied) {
      await assert.rejects(install, { code: 'target-already-initialized' });
      assert.equal(read(agent), 'legacy');
      assert.deepEqual(events, []);
    } else {
      assert.ok((await install).migration.migrated);
      for (const suffix of ['-wal', '-shm']) assert.ok(!existsSync(paths.stateDb + suffix));
      assert.equal(sql(paths.stateDb, '', 'PRAGMA integrity_check').integrity_check, 'ok');
    }
    assert.equal(sql(paths.stateDb, '', 'SELECT session_id FROM sessions').session_id, occupied ? 'local' : 'first');
  }
});

test('both install and upgrade replay a partial database with a legacy manifest, rejecting foreign labels', async t => {
  for (const action of ['--install', '--upgrade']) {
    const { opts, paths, manifest, journal, events } = legacyInstall(t);
    put(journal, JSON.stringify({ v: 1, legacyDataDir: paths.legacyDataDir }));
    put(paths.stateDb, 'partial');
    const prior = label => put(manifest, JSON.stringify({ label, clients: [], files: {} }));
    prior('foreign');
    await assert.rejects(manage([action], opts), /Another service/);
    prior('local.agy-subagents');
    assert.ok((await manage([action], opts)).migration.migrated);
    assert.equal(JSON.parse(read(manifest)).label, 'io.tensa.daemon');
    assert.ok(existsSync(paths.migrationSentinel) && !existsSync(journal));
    assert.deepEqual(events, ['old bootout', 'new bootstrap']);
  }
});

async function holdLegacyLock(t, opts, paths) {
  const legacy = getDataPaths(paths.legacyDataDir, { home: opts.home });
  put(join(legacy.runtimeDir, 'owner.epoch'), '1');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { unlinkSync } from 'node:fs';
    const lock = new DatabaseSync(process.argv[1]);
    lock.exec('BEGIN EXCLUSIVE');
    process.on('SIGINFO', () => {
      const db = new DatabaseSync(process.argv[3]);
      db.exec("INSERT INTO sessions VALUES('final drain')");
      db.close();
      unlinkSync(process.argv[2]);
      lock.close();
      process.exit(0);
    });
    console.log('ready');
    setTimeout(() => process.exit(1), 10000);
  `, legacy.ownerLockDb, legacy.daemonJson, legacy.stateDb]);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child.stdout, 'data');
  put(legacy.daemonJson, JSON.stringify({ standalone: true, pid: child.pid,
    ownerEpoch: 1, startUs: kernelProcessInfo(child.pid).startUs }));
  const ctl = opts.ctl;
  opts.ctl = (action, service, plist) => {
    const result = ctl(action, service, plist);
    if (action === 'print' && service.endsWith('/local.agy-subagents')) return 'pid = ' + child.pid;
    return result;
  };
}

test('bootstrap or CLI failure re-arms migration before legacy restart and drains again on retry', async t => {
  for (const failure of ['bootstrap', 'cli']) {
    const { home, opts, paths, agent, source, journal, cliLink, events } = legacyInstall(t);
    const appPlist = join(home, 'Applications/Subagents.app/Contents/Info.plist');
    put(appPlist, 'local.agy-subagents.launcher');
    const ctl = opts.ctl;
    opts.ctl = (...args) => {
      const result = ctl(...args);
      if (args[0] === 'bootstrap') {
        if (args[2] === agent) {
          assert.ok(existsSync(journal) && !existsSync(paths.migrationSentinel));
        } else if (failure === 'bootstrap') throw Error('bootstrap failed');
        else put(cliLink, 'concurrent edit');
      }
      return result;
    };
    const install = () => manage(['--install', '--service-only'], opts);
    await assert.rejects(install(), failure === 'bootstrap' ? /bootstrap failed/ : /CLI changed/);
    assert.equal(events.at(-1), 'old bootstrap');
    assert.ok(existsSync(appPlist));
    assert.equal(read(agent), 'legacy');
    if (failure === 'cli') {
      assert.equal(read(cliLink), 'concurrent edit');
      rmSync(cliLink);
    }
    opts.ctl = ctl;
    sql(source, "INSERT INTO sessions VALUES('after restart')");
    const drain = failure === 'bootstrap' && process.platform === 'darwin';
    if (drain) await holdLegacyLock(t, opts, paths);
    assert.ok((await install()).migration.migrated);
    assert.deepEqual(events.slice(-2), ['old bootout', 'new bootstrap']);
    assert.equal(sql(paths.stateDb, '', 'SELECT count(*) AS n FROM sessions').n, drain ? 3 : 2);
    if (drain) assert.equal(sql(paths.stateDb, '', "SELECT count(*) AS n FROM sessions WHERE session_id='final drain'").n, 1);
    assert.ok(!existsSync(agent) && !existsSync(appPlist) && !existsSync(journal));
  }
});

test('late legacy bootout failure retains the plist and rolls back the new CLI', async t => {
  const { opts, agent, cliLink, paths } = legacyInstall(t);
  put(paths.migrationSentinel, '{}');
  const ctl = opts.ctl;
  opts.ctl = (...args) => {
    if (args[0] === 'bootout' && args[1].endsWith('/local.agy-subagents')) {
      assert.ok(existsSync(cliLink));
      throw Error('bootout failed');
    }
    return ctl(...args);
  };
  await assert.rejects(manage(['--install', '--service-only'], opts), /bootout failed/);
  assert.equal(read(agent), 'legacy');
  assert.ok(!existsSync(cliLink));
});

function releaseFixture(t) {
  const context = setup(t);
  const { home, paths } = context;
  const fromTarball = join(home, 'test.tar.gz');
  const release = { home, dataDir: paths.root, fromTarball, applyServiceUpgrade: () => ({ ok: true }) };
  function stage(version, minSchemaVersion = 8, entries = ['bin', 'scripts', 'dist', 'sidecars', 'package.json'], edit) {
    const dir = join(home, 'payload', version);
    fixture(dir, version);
    const file = join(dir, 'dist/build-manifest.json');
    put(file, JSON.stringify({ ...JSON.parse(read(file)), minSchemaVersion }));
    edit?.(dir);
    execFileSync('/usr/bin/tar', ['--format=ustar', '-czf', fromTarball, '-C', dir, ...entries],
      { env: { ...process.env, HOME: home, COPYFILE_DISABLE: '1' } });
    release.expectedSha256 = createHash('sha256').update(readFileSync(fromTarball)).digest('hex');
  }
  return { ...context, stage, release };
}

test('replaceVersion swaps the same version number without forcing edited files or a foreign CLI', async t => {
  const { home, stage, release } = releaseFixture(t);
  stage('1.0.0');
  await upgradeRelease(release);
  stage('1.0.0', 8, undefined, dir => put(join(dir, 'dist/mcp-server.mjs'), 'second build'));
  await assert.rejects(upgradeRelease(release), /different digest/);
  const seen = [];
  const options = { ...release, replaceVersion: true, applyServiceUpgrade({ force }) { seen.push(force); return { ok: true }; } };
  const result = await upgradeRelease(options);
  assert.equal(read(join(result.targetVersionDir, 'dist/mcp-server.mjs')), 'second build');
  assert.deepEqual(seen, [false]);

  const cli = join(home, '.local/bin/tensa');
  rmSync(cli);
  put(cli, 'user command');
  stage('1.0.0', 8, undefined, dir => put(join(dir, 'dist/mcp-server.mjs'), 'third build'));
  assert.ok((await upgradeRelease({ ...options, expectedSha256: release.expectedSha256 })).warnings.length);
  assert.equal(read(cli), 'user command');
  assert.equal(read(join(result.targetVersionDir, 'dist/mcp-server.mjs')), 'third build');
});

test('force upgrade and recovery repair edited managed files and retain the user backup', async t => {
  const { home, opts, current, tensaHome, stage, release } = releaseFixture(t);
  stage('1.0.0');
  const first = await upgradeRelease(release);
  opts.pluginRoot = current;
  await manage(['--install', '--service-only'], opts);
  const plist = join(home, 'Library/LaunchAgents/io.tensa.daemon.plist');
  const original = read(plist);
  put(plist, 'user edited');
  stage('1.0.1');
  const calls = [];
  await assert.rejects(upgradeRelease({ ...release, force: true,
    async applyServiceUpgrade({ restoring, force }) {
      calls.push([restoring, force]);
      const report = await manage(['--upgrade', ...(force ? ['--force'] : [])], opts);
      if (!restoring) put(plist, 'replacement edit');
      return report;
    },
    verifyServiceHealth: ({ restoring }) => restoring
  }), error => {
    assert.equal(error.rollback.status, 'rolled-back');
    assert.ok(readdirSync(error.rollback.backupDir).some(n => read(join(error.rollback.backupDir, n)) === 'user edited'));
    return /health/.test(error.message);
  });
  assert.deepEqual(calls, [[false, true], [true, true]]);
  assert.equal(read(plist), original);
  assert.equal(readlinkSync(current), first.targetVersionDir);
  assert.ok(!existsSync(join(tensaHome, 'transaction.json')));
});

test('failed forward schema upgrade restores drained v8 snapshot before old service starts', async t => {
  const { stage, release, paths, tensaHome, current } = releaseFixture(t);
  stage('1.0.0');
  const first = await upgradeRelease(release);
  sql(paths.stateDb, 'PRAGMA user_version=8; CREATE TABLE history(value)');
  stage('1.0.1', 9);
  const events = [];
  await assert.rejects(upgradeRelease({ ...release,
    stopRunningService({ restoring }) {
      if (!restoring) sql(paths.stateDb, 'INSERT INTO history VALUES(42)');
    },
    applyServiceUpgrade({ restoring, version }) {
      events.push(version);
      if (!restoring) sql(paths.stateDb, 'PRAGMA user_version=9; DROP TABLE history');
      else assert.equal(sql(paths.stateDb, '', 'PRAGMA user_version').user_version, 8);
      return { ok: restoring };
    }
  }), /health/);
  assert.deepEqual(events, ['1.0.1', '1.0.0']);
  assert.equal(readlinkSync(current), first.targetVersionDir);
  const backups = readdirSync(tensaHome).filter(n => /^pre-upgrade-.*\.db$/.test(n));
  assert.equal(backups.length, 1);
  for (const file of [paths.stateDb, join(tensaHome, backups[0])]) {
    assert.equal(sql(file, '', 'SELECT value FROM history').value, 42);
  }
  assert.ok(!existsSync(join(tensaHome, 'transaction.json')));
});

test('idle rollback and manager refuse a busy owner lock without touching DB or WAL', async t => {
  const { opts, home, paths, stage, release, current, tensaHome } = releaseFixture(t);
  stage('1.0.0');
  await upgradeRelease(release);
  stage('1.0.1', 9);
  const second = await upgradeRelease(release);
  const saved = join(home, 'saved.db');
  sql(saved, 'PRAGMA user_version=8');
  mkdirSync(paths.stateDir, { recursive: true });
  const db = new DatabaseSync(paths.stateDb);
  const owner = new DatabaseSync(paths.ownerLockDb);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=9');
    owner.exec('BEGIN EXCLUSIVE');
    const snapshot = () => ['', '-wal', '-shm'].map(ext => {
      const path = paths.stateDb + ext;
      return [statSync(path, { bigint: true }).mtimeNs, readFileSync(path)];
    });
    const before = snapshot();
    await assert.rejects(rollbackRelease({ ...release, restoreDbBackup: saved, applyServiceUpgrade: assert.fail }),
      { code: 'owner-lock-unavailable' });
    assert.equal(readlinkSync(current), second.targetVersionDir);
    assert.ok(!existsSync(join(tensaHome, 'transaction.json')));
    for (const loaded of [true, false]) {
      opts.pluginRoot = current;
      await manage(['--install', '--service-only'], opts);
      await assert.rejects(manage(['--upgrade'], { ...opts, transactional: true,
        ctl: loaded ? () => 'state = waiting' : opts.ctl, beforeServiceStart: assert.fail
      }), { code: 'owner-lock-unavailable' });
    }
    assert.deepEqual(snapshot(), before);
  } finally { owner.close(); db.close(); }

  // A service-busy drain refusal before any service/DB change rolls back cleanly without leaving a stuck transaction.
  const busyRes = await manage(['--upgrade'], {
    ...opts, transactional: true,
    ctl: () => 'pid = 42',
    pidInfo: () => ({ startUs: 123 }),
    beforeServiceStart: assert.fail
  }).catch(err => err);
  assert.ok(busyRes instanceof Error);
  assert.equal(readlinkSync(current), second.targetVersionDir);
  assert.ok(!existsSync(join(tensaHome, 'transaction.json')));
});

test('dry runs inspect full archive, package and installed native artifacts without probing ABI', async t => {
  const { home, opts, release, stage, tensaHome } = releaseFixture(t);
  let probes = 0;
  const probeAbi = () => { probes++; return 1; };
  const preview = () => upgradeRelease({ ...release, dryRun: true, probeAbi });
  opts.pluginRoot = join(home, 'source');
  fixture(opts.pluginRoot);
  for (const action of ['--install', '--upgrade', '--dry-run']) {
    await manage([action, '--service-only'], { ...opts, dryRun: true, probeAbi });
  }
  stage('1.0.0', 8, ['dist/build-manifest.json']);
  await assert.rejects(preview(), /L1/);
  stage('1.0.0', 8, ['dist', 'bin', 'sidecars', 'package.json', 'bin/tensa.mjs']);
  await assert.rejects(preview(), /Conflicting tar path/);
  for (const mismatch of [{ version: '1.0.1' }, { hostsysAbi: 2 }, { buildId: 'changed' }]) {
    stage('1.0.0', 8, undefined, dir => put(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', ...mismatch })));
    await assert.rejects(preview(), /Package/);
  }
  if (process.platform === 'darwin') {
    stage('1.0.0', 8, undefined, dir => chmodSync(join(dir, 'dist/tensa-launcher'), 0o644));
    await assert.rejects(preview(), /L2/);
  }
  // Missing scripts/universal.mjs and non-executable bin/tensa.mjs must fail dry-run
  stage('1.0.0', 8, ['bin', 'dist', 'sidecars', 'package.json']);
  await assert.rejects(preview(), /scripts\/universal\.mjs/);
  stage('1.0.0', 8, undefined, dir => chmodSync(join(dir, 'bin/tensa.mjs'), 0o644));
  await assert.rejects(preview(), /not executable/);
  assert.ok(!existsSync(tensaHome));
  for (const version of ['1.0.0', '1.0.1']) {
    stage(version);
    await upgradeRelease(release);
    assert.ok((await preview()).ok);
  }
  assert.ok((await rollbackRelease({ ...release, dryRun: true, probeAbi })).ok);
  assert.equal(probes, 0);
});

test('forced uninstall tolerates a deleted MCP field and leaves absent configs absent', async t => {
  for (const missing of [true, false]) {
    const { home, opts } = setup(t);
    opts.pluginRoot = join(home, 'plugin');
    fixture(opts.pluginRoot);
    await manage(['--install', '--claude'], opts);
    const config = join(home, '.claude.json');
    if (missing) rmSync(config);
    else put(config, '{"unrelated":42}');
    assert.equal((await manage(['--uninstall', '--force'], opts)).installed, false);
    if (missing) assert.ok(!existsSync(config));
    else assert.deepEqual(JSON.parse(read(config)), { unrelated: 42 });
  }
});

test('non-force upgrade failure preserves force=false during restore; empty/populated/tx-validated DB classification', async t => {
  // 1. Non-force upgrade failure must NOT auto-grant force=true on restore
  const { stage, release } = releaseFixture(t);
  stage('1.0.0');
  await upgradeRelease(release);
  stage('1.0.1');
  const seen = [];
  await assert.rejects(upgradeRelease({
    ...release,
    force: false,
    applyServiceUpgrade({ restoring, force }) {
      seen.push([restoring, force]);
      return { ok: restoring };
    }
  }), /health/);
  assert.deepEqual(seen, [[false, false], [true, false]]);

  // 2. Zero-byte DB & empty no-tables DB are migratable; non-empty non-sessions table (incl. drafts_queue with fts_ substring) blocks overwrite; foreign tx blocks overwrite
  for (const kind of ['zero-byte', 'no-tables', 'usage-only', 'drafts-queue', 'corrupt-tx', 'foreign-tx']) {
    const { paths, opts, agent, journal } = legacyInstall(t);
    mkdirSync(paths.stateDir, { recursive: true });
    if (kind === 'zero-byte') {
      put(paths.stateDb, '');
    } else if (kind === 'no-tables') {
      const db = new DatabaseSync(paths.stateDb);
      db.exec('PRAGMA user_version=0');
      db.close();
    } else if (kind === 'drafts-queue') {
      sql(paths.stateDb, "CREATE TABLE drafts_queue(id INTEGER); INSERT INTO drafts_queue VALUES(1)");
    } else {
      sql(paths.stateDb, "CREATE TABLE sessions(session_id TEXT); CREATE TABLE usage_metrics(id INTEGER); INSERT INTO usage_metrics VALUES(1)");
      if (kind === 'corrupt-tx') put(journal, '{broken');
      if (kind === 'foreign-tx') put(journal, JSON.stringify({ v: 1, legacyDataDir: '/tmp/other-legacy' }));
    }
    const res = manage(['--install', '--service-only'], opts);
    if (kind === 'zero-byte' || kind === 'no-tables') {
      assert.ok((await res).migration.migrated, `${kind} should migrate`);
    } else {
      await assert.rejects(res, { code: 'target-already-initialized' }, `${kind} must refuse overwrite`);
      assert.equal(read(agent), 'legacy');
    }
  }
});

test('G3 upgrade and rollback preserve a foreign command and warn', async t => {
  const {home,stage,release} = releaseFixture(t);
  const cli = join(home,'.local/bin/tensa');
  put(cli,'external');
  for(const version of ['1.0.0','1.0.1']) {
    stage(version);
    const result = await upgradeRelease(release);
    assert.ok(result.warnings.some(line=>line.includes(cli)));
    assert.equal(read(cli),'external');
  }
  const result = await rollbackRelease(release);
  assert.ok(result.warnings.some(line=>line.includes(cli)));
  assert.equal(read(cli),'external');
});
