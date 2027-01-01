import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, statSync,
  symlinkSync, writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { compareReleaseVersion, safeFetchBytes, validateReleaseManifest, verifyAndExtractTarball } from '../src/cli/release-verifier.mjs';
import { acquireUpgradeLock, recoverPendingTransaction, removeStagingDir, swapVersionSymlinksAtomic } from '../src/cli/transaction.mjs';
import { checkForUpdates, probeNativeAccessibilityPostUpgrade, rollbackRelease, upgradeRelease } from '../src/cli/updater.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { assertSupportedAction, resolvePlatformCapabilities } from '../scripts/install-policy.mjs';

// These texts are checked in Chinese, whatever language the Mac is set to.
process.env.TENSA_LANG = 'zh-CN';

const root = resolve(import.meta.dirname, '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const noop = async () => {};
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-test-'));
  t.after(() => removeStagingDir(dir));
  return dir;
}

async function server(t, handler) {
  const srv = createServer(handler);
  srv.listen(0, '127.0.0.1');
  try { await once(srv, 'listening'); }
  catch (err) {
    if (err.code !== 'EPERM') throw err;
    t.diagnostic('Sandbox denied loopback listen. Running the same handler via injected fetch.');
    const baseUrl = 'http://127.0.0.1:8765';
    async function fetchImpl(url, opts) {
      assert.equal(new URL(url).origin, baseUrl);
      assert.equal(opts.redirect, 'manual');
      let status = 200, headers;
      const chunks = [];
      handler({ url: new URL(url).pathname + new URL(url).search, headers: Object.fromEntries(opts.headers) }, {
        writeHead(code, fields) { status = code; headers = fields; },
        write(data) { chunks.push(Buffer.from(data)); },
        end(data) { if (data) chunks.push(Buffer.from(data)); }
      });
      return new Response(status === 304 ? null : new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        }
      }), { status, headers });
    }
    return { baseUrl, fetchImpl };
  }
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { baseUrl: 'http://127.0.0.1:' + srv.address().port };
}

function manifest(base = 'https://github.com/example/releases/download/v1.0.0', bytes = Buffer.from('test')) {
  const assets = {};
  for (const key of ['darwin-arm64', 'darwin-x64']) {
    const file = 'tensa-v1.0.0-' + key + '.tar.gz';
    assets[key] = { file, url: base + '/' + file, sha256: hash(bytes), size: bytes.length };
  }
  return { schemaVersion: 1, epoch: 1, version: '1.0.0', tag: 'v1.0.0', buildId: 'deadbeef',
    minNode: '24.0.0', minMacOS: '14.0', hostsysAbi: 1, minSchemaVersion: 8, assets };
}

test('strict release contract, epoch transition and portable actions', () => {
  assert.ok(compareReleaseVersion('1.0.0', '7.25.0') > 0);
  assert.ok(compareReleaseVersion({ epoch: 1, version: '1.9.1' }, { epoch: 1, version: '1.10.0' }) < 0);
  assert.equal(compareReleaseVersion('1.0.0', '1.0.0'), 0);
  // SemVer 2.0 prerelease ordering
  assert.ok(compareReleaseVersion('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  assert.ok(compareReleaseVersion('1.0.0-alpha.1', '1.0.0-beta') < 0);
  assert.ok(compareReleaseVersion('1.0.0-beta', '1.0.0-rc.1') < 0);
  assert.ok(compareReleaseVersion('1.0.0-rc.1', '1.0.0') < 0);
  assert.ok(compareReleaseVersion('1.0.0-2', '1.0.0-10') < 0);
  assert.ok(compareReleaseVersion('1.0.0-10', '1.0.0-alpha') < 0);
  assert.equal(compareReleaseVersion('1.0.0-rc.1', '1.0.0-rc.1'), 0);
  validateReleaseManifest(manifest());
  for (const [key, value] of Object.entries({ schemaVersion: 2, epoch: 0, version: '1.0', tag: 'v2',
    buildId: 'x', minNode: 'x', minMacOS: null, hostsysAbi: -1, minSchemaVersion: '8', assets: {} })) {
    assert.throws(() => validateReleaseManifest({ ...manifest(), [key]: value }));
  }
  const linux = resolvePlatformCapabilities('linux');
  assert.throws(() => assertSupportedAction('--rollback', linux), { code: 'unsupported-platform' });
  for (const name of ['--status', '--update-check']) assertSupportedAction(name, linux);
});

test('200, 24h cache, forced 304 ETag, 403/429 and offline', async t => {
  let requests = 0, status = 200, conditional;
  const { baseUrl, fetchImpl } = await server(t, (req, res) => {
    requests++;
    conditional = req.headers['if-none-match'];
    res.writeHead(status, { ETag: '"one"' });
    res.end(JSON.stringify(manifest()));
  });
  const opts = { baseUrl, fetchImpl, cachePath: join(temp(t), 'cache'), currentVersion: '7.25.0' };
  assert.equal((await checkForUpdates(opts)).updateAvailable, true);
  assert.equal((await checkForUpdates({ ...opts, currentVersion: '1.0.0' })).updateAvailable, false);
  assert.equal(requests, 1);
  status = 304;
  opts.force = true;
  assert.equal((await checkForUpdates(opts)).updateAvailable, true);
  assert.equal(conditional, '"one"');
  const cache = JSON.parse(readFileSync(opts.cachePath));
  writeFileSync(opts.cachePath, JSON.stringify({ ...cache, checkedAt: Date.now() - 86400001 }));
  assert.equal((await checkForUpdates({ ...opts, force: false })).ok, true);
  assert.equal(requests, 3);
  for (status of [403, 429]) {
    assert.deepEqual(await checkForUpdates(opts), { ok: false, offline: true, rateLimited: true, updateAvailable: false });
  }
  assert.equal((await checkForUpdates({ ...opts, fetchImpl: async () => { throw Error('offline'); } })).offline, true);
});

test('manual redirects strip credentials, block cross-host escape and enforce streaming limits', async t => {
  const seen = [];
  const { baseUrl: base, fetchImpl } = await server(t, (req, res) => {
    seen.push([req.headers.cookie, req.headers.authorization]);
    if (req.url === '/start') res.writeHead(302, { location: '/escape' });
    if (req.url === '/escape') res.writeHead(302, { location: 'https://github.com.evil.invalid/x' });
    if (req.url === '/release-manifest.json') { res.write('a'.repeat(65536)); res.write('x'); }
    res.end();
  });
  const opts = { fetchImpl, allowLoopback: true, headers: { Authorization: 'secret', Cookie: 'secret' } };
  await assert.rejects(safeFetchBytes(base + '/start', opts), /Unsafe/);
  assert.deepEqual(seen, [[undefined, undefined], [undefined, undefined]]);
  await assert.rejects(safeFetchBytes(base + '/release-manifest.json', opts), /size limit/);
  for (const url of [base, 'https://user@github.com/foo', 'http://github.com/foo']) {
    await assert.rejects(safeFetchBytes(url), /Unsafe/);
  }
});

// Construct headers directly so tar cannot sanitize hostile names before the test.
function archive(entries) {
  const buffers = [];
  for (const [name, content = '', type = '0', mode = 0o644] of entries) {
    const data = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name);
    h.write(mode.toString(8).padStart(7, '0'), 100);
    h.write(data.length.toString(8).padStart(11, '0'), 124);
    h.fill(32, 148, 156);
    h.write(type, 156);
    if (type === '2' || type === '1') h.write('../../outside', 157);
    h.write('ustar\0' + '00', 257);
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0'), 148);
    h[154] = 0;
    buffers.push(h, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...buffers, Buffer.alloc(1024)]));
}

test('SHA256, second checksum, Tar Slip, absolute, links, devices, modes, collisions and limits', t => {
  const dir = temp(t), tarballPath = join(dir, 'test.tar.gz'), stagingDir = join(dir, 'stage');
  function extract(entries, opts) {
    const bytes = archive(entries);
    writeFileSync(tarballPath, bytes);
    return verifyAndExtractTarball({ tarballPath, stagingDir, expectedSha256: hash(bytes), ...opts });
  }
  const good = [['test', 'hello']];
  assert.throws(() => extract(good, { expectedSha256: '0'.repeat(64) }), /SHA256/);
  assert.throws(() => extract(good, { checksumsText: '0'.repeat(64) + '  test.tar.gz' }), /SHA256/);
  for (const entries of [[['../slip']], [['/tmp/slip']], [['a/../slip']], [['A/x'], ['a/y']],
    [['same'], ['same']], [['file', '', '0', 0o4755]], [['file', '', '0', 0o2755]],
    ...['1','2','3','4','6','x'].map(type => [['link', '', type], ['link/file']])]) {
    assert.throws(() => extract(entries), /Unsafe|Conflicting/);
  }
  assert.throws(() => extract(good, { maxTotalBytes: 3 }), /expansion/);
  assert.throws(() => extract([['a'], ['b']], { maxFiles: 1 }), /Too many/);
  assert.equal(existsSync(stagingDir), false);
  assert.equal(extract(good), stagingDir);
  assert.equal(statSync(stagingDir).mode & 0o777, 0o700);
});

function payload(dir, version, extra = '', { minSchemaVersion = 8, universal = 'export {};', probeLog } = {}) {
  const log = probeLog ? "echo probe >> '" + probeLog.replaceAll("'", "'\\''") + "'\n" : '';
  const manifestObj = { version, buildId: 'deadbeef', bridgeProtocol: 1, hostsysAbi: 1 };
  if (minSchemaVersion !== null) manifestObj.minSchemaVersion = minSchemaVersion;
  const entries = [['package.json', JSON.stringify({ version })], ['bin/tensa.mjs', 'export {};', '0', 0o755], ['scripts/universal.mjs', universal], ['dist/mcp-server.mjs', extra || 'export {};'], ['dist/db-worker.mjs', 'export {};'], ['sidecars/core/main.mjs', 'export {};'],
    ['dist/mac-agent-bridge.mjs', 'export {};'], ['dist/build-manifest.json', JSON.stringify(manifestObj)], ['dist/tensa-launcher', '#!/bin/sh\n', '0', 0o755],
    ['dist/gemini-native-driver', '#!/bin/sh\n' + log + '[ "$1" = probe ] && echo \'{ "ok": true, "axTrusted": false }\'\n', '0', 0o755]];
  if (process.platform === 'darwin') {
    const addon = join(dir, 'peercred.node');
    if (!existsSync(addon)) {
      // Also exercises L2 after a clean js-only build.
      execFileSync('/usr/bin/cc', ['-shared', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8',
        '-I' + resolve(dirname(process.execPath), '../include/node'), '-x', 'c', '-', '-o', addon], {
        input: '#include <node_api.h>\nNAPI_MODULE_INIT(){napi_value v; napi_create_int32(env,1,&v); napi_set_named_property(env,exports,"hostsysAbi",v); return exports;}'
      });
    }
    entries.push(['dist/peercred.node', readFileSync(addon)]);
  }
  return archive(entries);
}

test('upgrade and rollback probe AX only for explicit Gemini intent', async t => {
  const dir = temp(t);
  const fromTarball = join(dir, 'offline.tar.gz');
  const marker = join(dir, 'ax-calls');
  const settings = createDefaultSettings();
  const defaults = settings.platforms['gemini-desktop'];
  const settingsPath = join(dir, 'state', 'settings.json');
  mkdirSync(dirname(settingsPath), { recursive: true });
  const opts = { tensaHome: join(dir, 'home'), pluginLinkPath: join(dir, 'plugin'),
    fromTarball, dataDir: dir, applyServiceUpgrade: noop };
  const calls = () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n').length : 0;
  async function upgrade(version, options) {
    const bytes = payload(dir, version, '', { probeLog: marker });
    writeFileSync(fromTarball, bytes);
    return upgradeRelease({ ...opts, ...options, expectedSha256: hash(bytes) });
  }
  await upgrade('1.0.0', { probeNativeAx: false });
  let patch = 0;
  for (const [label, config, options, intent] of [
    ['default', {}, {}, false],
    ['legacy auto', { desktopDriver: 'auto' }, {}, false],
    ['legacy cua', { desktopDriver: 'cua' }, {}, false],
    ['builtin', { hostMode: 'builtin' }, {}, true],
    ['explicit host', {}, { geminiHost: true }, true],
    ['disabled', { enabled: false, hostMode: 'builtin' }, { geminiHost: true }, false],
    ['hard off', { hostMode: 'builtin' }, { probeNativeAx: false }, false]
  ]) {
    settings.platforms['gemini-desktop'] = { ...defaults, ...config };
    writeFileSync(settingsPath, JSON.stringify(settings));
    for (const action of ['upgrade', 'rollback']) {
      const before = calls();
      const result = action === 'upgrade'
        ? await upgrade('1.0.' + ++patch, options)
        : await rollbackRelease({ ...opts, ...options });
      const expected = intent && process.platform === 'darwin';
      assert.equal(result.ok, true, label + ' ' + action);
      assert.equal(calls() - before, Number(expected), label + ' ' + action);
      assert.equal(Boolean(result.accessibilityWarning), expected, label + ' ' + action);
    }
  }
});

test('offline upgrade, immutable versions, digest conflict, failed service recovery and rollback', async t => {
  const dir = temp(t), tensaHome = join(dir, 'home'), pluginLinkPath = join(dir, 'plugin');
  const fromTarball = join(dir, 'offline.tar.gz');
  const opts = { tensaHome, pluginLinkPath, fromTarball, dataDir: dir, applyServiceUpgrade: noop,
    fetchImpl: () => assert.fail('offline upgrade attempted HTTP') };
  function stage(version, extra) {
    const bytes = payload(dir, version, extra);
    writeFileSync(fromTarball, bytes);
    opts.expectedSha256 = hash(bytes);
  }
  stage('1.0.0');
  assert.equal((await upgradeRelease({ ...opts, dryRun: true })).dryRun, true);
  assert.equal(existsSync(join(tensaHome, 'current')), false);
  const one = await upgradeRelease({ ...opts, probeNativeAx: probeNativeAccessibilityPostUpgrade });
  assert.match(one.accessibilityWarning, /辅助功能.*node（Tensa 的后台进程）/);
  assert.equal(realpathSync(pluginLinkPath), realpathSync(one.targetVersionDir));
  assert.equal(statSync(one.targetVersionDir).mode & 0o777, 0o555);
  assert.equal(statSync(join(one.currentDir, 'dist/mcp-server.mjs')).mode & 0o222, 0);
  stage('1.0.0', 'changed');
  await assert.rejects(upgradeRelease(opts), /digest/);
  stage('1.0.1');
  const calls = [];
  await assert.rejects(upgradeRelease({ ...opts, applyServiceUpgrade: async ({ version }) => {
    calls.push(version);
    if (version === '1.0.1') throw Error('broken service');
  } }), /broken service/);
  assert.deepEqual(calls, ['1.0.1', '1.0.0']);
  assert.equal(readlinkSync(one.currentDir), one.targetVersionDir);
  assert.equal(existsSync(join(tensaHome, 'transaction.json')), false);
  const two = await upgradeRelease(opts);
  assert.equal(readlinkSync(join(tensaHome, 'previous')), one.targetVersionDir);
  const dbPath = join(dir, 'state.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA user_version=9');
  db.close();
  const rollback = { tensaHome, dbPath, applyServiceUpgrade: noop };
  await assert.rejects(rollbackRelease(rollback), { code: 'schema-downgrade-blocked' });
  assert.equal(readlinkSync(one.currentDir), two.targetVersionDir);
  const restoreDbBackup = join(dir, 'saved.db');
  const saved = new DatabaseSync(restoreDbBackup);
  saved.exec('PRAGMA user_version=8');
  saved.close();
  await assert.rejects(rollbackRelease({ ...rollback, restoreDbBackup, applyServiceUpgrade: async ({ restoring }) => {
    if (!restoring) throw Error('rollback service failed');
  } }), /rollback service failed/);
  assert.equal(readlinkSync(one.currentDir), two.targetVersionDir);
  await assert.rejects(rollbackRelease(rollback), { code: 'schema-downgrade-blocked' });
  await rollbackRelease({ ...rollback, restoreDbBackup });
  assert.equal(readlinkSync(one.currentDir), one.targetVersionDir);
  assert.equal(readlinkSync(join(tensaHome, 'previous')), two.targetVersionDir);
  const restored = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 8);
  restored.close();
});

test('online pinned release verifies manifest, checksums and payload', async t => {
  const dir = temp(t), bytes = payload(dir, '1.0.0');
  let tamper = true;
  const { baseUrl, fetchImpl } = await server(t, (req, res) => {
    const obj = manifest(baseUrl, bytes);
    for (const asset of Object.values(obj.assets)) asset.url += '?sig=privateSignature';
    if (req.url === '/release-manifest.json') return res.end(JSON.stringify(obj));
    if (req.url === '/checksums.sha256') return res.end(Object.values(obj.assets).map(a => a.sha256 + '  ' + a.file).join('\n'));
    assert.match(req.url, /\.tar\.gz\?sig=privateSignature$/);
    res.end(tamper ? Buffer.alloc(bytes.length) : bytes);
  });
  const opts = { baseUrl, fetchImpl, tensaHome: join(dir, 'home'), dataDir: dir, applyServiceUpgrade: noop };
  const cachePath = join(dir, 'update-cache.json');
  const status = await checkForUpdates({ baseUrl, fetchImpl, cachePath });
  assert.equal(status.ok, true);
  assert.doesNotMatch(JSON.stringify(status) + readFileSync(cachePath, 'utf8'), /privateSignature/);
  await assert.rejects(upgradeRelease({ ...opts, version: '1.0.1' }), /version mismatch/);
  await assert.rejects(upgradeRelease(opts), /SHA256/);
  assert.equal(existsSync(join(opts.tensaHome, 'current')), false);
  tamper = false;
  assert.equal((await upgradeRelease({ ...opts, version: '1.0.0' })).ok, true);
});

test('exclusive lock, stale PID and pending link transaction recovery', t => {
  const tensaHome = temp(t), targetVersionDir = join(tensaHome, 'new');
  mkdirSync(targetVersionDir);
  writeFileSync(join(tensaHome, 'upgrade.lock'), JSON.stringify({ pid: 99999999 }));
  const release = acquireUpgradeLock(tensaHome);
  assert.throws(() => acquireUpgradeLock(tensaHome), { code: 'upgrade-locked' });
  release();
  symlinkSync('old', join(tensaHome, 'current'));
  symlinkSync('older', join(tensaHome, 'previous'));
  swapVersionSymlinksAtomic({ tensaHome, version: '1.0.1', targetVersionDir });
  assert.equal(readlinkSync(join(tensaHome, 'current')), targetVersionDir);
  recoverPendingTransaction(tensaHome);
  assert.equal(readlinkSync(join(tensaHome, 'current')), 'old');
  assert.equal(readlinkSync(join(tensaHome, 'previous')), 'older');
  assert.equal(recoverPendingTransaction(tensaHome), null);
});

test('deterministic source-free release, checksums and standalone service manager', async t => {
  const out = temp(t);
  const args = ['scripts/package-release.mjs', '--arch', process.arch, '--out', out, '--skip-native-check'];
  const pack = () => execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  assert.equal(pack(), pack());
  const info = JSON.parse(readFileSync(join(out, 'release-manifest.json')));
  const asset = info.assets['darwin-' + process.arch];
  const tarballPath = join(out, asset.file);
  const names = execFileSync('/usr/bin/tar', ['-tzf', tarballPath], { encoding: 'utf8' });
  assert.doesNotMatch(names, /(^|\/)(src|tests|docs|\.git|node_modules|package-lock\.json)(\/|$)/m);
  assert.match(names, /^dist\/mcp-server.mjs$/m);
  assert.match(names, /^bin\/tensa.mjs$/m);
  assert.match(names, /^assets\/Tensa.icns$/m);
  assert.match(names, /^rules\/AGENTS.md$/m);
  assert.match(names, /^skills\/tensa\/SKILL.md$/m);
  const stagingDir = join(out, 'unpacked');
  verifyAndExtractTarball({ tarballPath, stagingDir, expectedSha256: asset.sha256,
    checksumsText: readFileSync(join(out, 'checksums.sha256'), 'utf8') });
  assert.equal(typeof (await import(join(stagingDir, 'scripts/universal.mjs'))).manage, 'function');
  assert.equal(typeof (await import(join(stagingDir, 'dist/updater.mjs'))).upgradeRelease, 'function');
  if (process.platform === 'darwin' && existsSync(join(stagingDir, 'dist/peercred.node'))) {
    assert.equal((await upgradeRelease({ fromTarball: tarballPath, tensaHome: join(out, 'home'),
      dataDir: out, applyServiceUpgrade: noop })).ok, true);
  }
});

test('blind-review regressions: phased DB rollback, 0600 cleanup, geminiHost/home forwarding, fail-closed minSchemaVersion, lock race', async t => {
  const dir = temp(t), tensaHome = join(dir, 'home'), fromTarball = join(dir, 'pkg.tar.gz');
  const fakeHome = join(dir, 'user-home');
  mkdirSync(fakeHome, { recursive: true });

  // Corrupt lockfile normalizes to upgrade-locked, and release() ignores ENOENT
  mkdirSync(tensaHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(tensaHome, 'upgrade.lock'), '{truncated');
  assert.throws(() => acquireUpgradeLock(tensaHome), { code: 'upgrade-locked' });
  removeStagingDir(join(tensaHome, 'upgrade.lock'));
  const rel = acquireUpgradeLock(tensaHome);
  removeStagingDir(join(tensaHome, 'upgrade.lock'));
  assert.doesNotThrow(() => rel());

  // Offline install forwards geminiHost & home and writes minSchemaVersion from build-manifest
  const v1Bytes = payload(dir, '1.0.0', '', { minSchemaVersion: 8 });
  writeFileSync(fromTarball, v1Bytes);
  const receivedApply = [];
  await upgradeRelease({
    tensaHome, fromTarball, expectedSha256: hash(v1Bytes), dataDir: dir, home: fakeHome, geminiHost: true,
    applyServiceUpgrade: async args => { receivedApply.push(args); }
  });
  assert.equal(receivedApply.at(-1).geminiHost, true);
  assert.equal(receivedApply.at(-1).home, fakeHome);

  const v2Bytes = payload(dir, '1.0.1', '', { minSchemaVersion: 9 });
  writeFileSync(fromTarball, v2Bytes);
  await upgradeRelease({
    tensaHome, fromTarball, expectedSha256: hash(v2Bytes), dataDir: dir, home: fakeHome,
    applyServiceUpgrade: noop
  });

  // Target missing minSchemaVersion fails closed on rollback
  const brokenTarget = join(tensaHome, 'versions', '0.9.0');
  mkdirSync(brokenTarget, { recursive: true });
  await assert.rejects(
    rollbackRelease({ tensaHome, toVersion: '0.9.0', dbPath: join(dir, 'state.db'), applyServiceUpgrade: noop }),
    { code: 'missing-min-schema-version' }
  );

  // Phased rollback: stopRunningService runs BEFORE DB restore, restored DB is 0600, stale -wal/-shm cleaned and pre-rollback-*.db retained
  const dbPath = join(dir, 'state.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA user_version=9');
  db.close();
  writeFileSync(`${dbPath}-wal`, 'stale-wal');
  writeFileSync(`${dbPath}-shm`, 'stale-shm');
  const backupPath = join(dir, 'backup-v8.db');
  const bdb = new DatabaseSync(backupPath);
  bdb.exec('PRAGMA user_version=8');
  bdb.close();

  const events = [];
  await rollbackRelease({
    tensaHome, dbPath, restoreDbBackup: backupPath, home: fakeHome, geminiHost: true,
    stopRunningService: async () => {
      events.push('stop');
      const check = new DatabaseSync(dbPath, { readOnly: true });
      assert.equal(check.prepare('PRAGMA user_version').get().user_version, 9, 'DB must NOT be overwritten before service stops');
      check.close();
    },
    applyServiceUpgrade: async args => {
      events.push('start');
      assert.equal(args.geminiHost, true);
      assert.equal(args.home, fakeHome);
      const check = new DatabaseSync(dbPath, { readOnly: true });
      assert.equal(check.prepare('PRAGMA user_version').get().user_version, 8, 'DB must be restored before new service starts');
      check.close();
    }
  });
  assert.deepEqual(events, ['stop', 'start']);
  assert.equal(statSync(dbPath).mode & 0o777, 0o600);
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
  const leftovers = execFileSync('/bin/ls', [tensaHome], { encoding: 'utf8' });
  assert.match(leftovers, /pre-rollback-/);
});

test('same-version rollback reloads the restored universal entry after a failed activation', async t => {
  const dir = temp(t);
  const log = join(dir, 'activations');
  const opts = { tensaHome: join(dir, 'home'), dataDir: dir, fromTarball: join(dir, 'release.tar.gz') };
  function stage(name) {
    const universal = `
      import { appendFileSync } from 'node:fs';
      export async function manage(args, { beforeServiceStart }) {
        await beforeServiceStart();
        appendFileSync(${JSON.stringify(log)}, '${name}\\n');
        if ('${name}' === 'broken') throw Error('bad activation');
        return { runtime: {} };
      }`;
    const bytes = payload(dir, '1.0.0', '', { universal });
    writeFileSync(opts.fromTarball, bytes);
    opts.expectedSha256 = hash(bytes);
  }
  stage('original');
  await upgradeRelease({ ...opts, applyServiceUpgrade: noop });
  stage('broken');
  await assert.rejects(upgradeRelease({ ...opts, replaceVersion: true }), {
    message: 'bad activation', rollback: { status: 'rolled-back', restored: true }
  });
  assert.equal(readFileSync(log, 'utf8'), 'broken\noriginal\n');
});
