import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { gunzipSync } from 'node:zlib';
import { buildUstarHeader, createUstarTarGz, splitUstarPath } from '../src/shared/ustar.mjs';
import { verifyAndExtractTarball } from '../src/cli/release-verifier.mjs';
import { createDoctorBundle, sanitizeForBundle } from '../src/cli/doctor-bundle.mjs';
import { upgradeRelease, rollbackRelease } from '../src/cli/updater.mjs';
import { removeStagingDir } from '../src/cli/transaction.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeSyntheticRelease({ version, minSchemaVersion = 8, cliCode, extraFiles = [] }) {
  const defaultCli = `#!/usr/bin/env node\nconsole.log(JSON.stringify({ version: ${JSON.stringify(version)}, buildId: 'deadbeef' }));\n`;
  const entries = [
    { name: 'package.json', data: JSON.stringify({ name: 'tensa', version }) + '\n' },
    { name: 'bin/tensa.mjs', data: cliCode ?? defaultCli, executable: true },
    {
      name: 'dist/build-manifest.json',
      data: JSON.stringify({ version, buildId: 'deadbeef', bridgeProtocol: 1, hostsysAbi: 1, minSchemaVersion }) + '\n'
    },
    ...extraFiles
  ];
  const gz = createUstarTarGz(entries);
  const sha = createHash('sha256').update(gz).digest('hex');
  return { gz, sha };
}

test('ustar.mjs supports 101-255 byte prefix paths, rejects >255 bytes, zeroes uid/gid/uname/gname, and interoperates with release-verifier', t => {
  const shortSplit = splitUstarPath('dist/mcp-server.mjs');
  assert.deepEqual(shortSplit, { prefix: '', name: 'dist/mcp-server.mjs' });

  // Exact 255-byte path succeeds; 256-byte path is rejected
  const path255 = `${'a'.repeat(154)}/${'b'.repeat(100)}`;
  assert.equal(Buffer.byteLength(path255), 255);
  const split255 = splitUstarPath(path255);
  assert.equal(`${split255.prefix}/${split255.name}`, path255);

  const path256 = `${'a'.repeat(155)}/${'b'.repeat(100)}`;
  assert.equal(Buffer.byteLength(path256), 256);
  assert.throws(() => splitUstarPath(path256), /exceeds 255/);

  const longPath = `${'a'.repeat(40)}/${'b'.repeat(40)}/${'c'.repeat(40)}/file.txt`;
  assert.ok(Buffer.byteLength(longPath) > 100 && Buffer.byteLength(longPath) <= 255);
  const longSplit = splitUstarPath(longPath);
  assert.ok(longSplit.prefix.length > 0 && Buffer.byteLength(longSplit.prefix) <= 155);
  assert.ok(longSplit.name.length > 0 && Buffer.byteLength(longSplit.name) <= 100);
  assert.equal(`${longSplit.prefix}/${longSplit.name}`, longPath);

  assert.throws(() => splitUstarPath('../escape.txt'), /Unsafe/);
  assert.throws(() => splitUstarPath('/abs/path.txt'), /Invalid/);
  assert.throws(() => splitUstarPath('a'.repeat(120)), /cannot be split/);

  const header = buildUstarHeader(longPath, 5, { executable: false, mode: 0o600 });
  assert.equal(header.length, 512);
  assert.equal(header.toString('latin1', 257, 263), 'ustar\0');
  assert.equal(header.toString('latin1', 108, 115), '0000000');
  assert.equal(header.toString('latin1', 116, 123), '0000000');
  assert.equal(header.subarray(265, 329).some(Boolean), false, 'uname and gname must be empty NUL bytes');

  const gz = createUstarTarGz([
    { name: 'package.json', data: '{"version":"1.0.0"}\n' },
    { name: longPath, data: 'hello-long-path\n' }
  ]);
  const work = mkdtempSync(join(tmpdir(), 'tensa-ustar-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const tgz = join(work, 'test.tar.gz');
  writeFileSync(tgz, gz);
  const sha = createHash('sha256').update(gz).digest('hex');
  const stage = join(work, 'out');
  verifyAndExtractTarball({
    tarballPath: tgz,
    expectedSha256: sha,
    stagingDir: stage
  });
  assert.equal(readFileSync(join(stage, longPath), 'utf8'), 'hello-long-path\n');
});

test('doctor-bundle.mjs redacts Basic auth, multi-segment Cookie/Set-Cookie, multi-line PEM across 200-line boundary, zero username tar headers, and refuses overwrite', t => {
  const work = mkdtempSync(join(tmpdir(), 'tensa-doc-w4b-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Direct unit check on Basic auth, Proxy-Authorization, Cookie & Set-Cookie
  const basicSecret = 'ZmFrZVVzZXI6c3VwZXJTZWNyZXRQYXNz';
  const sessSecret = 'sess_multi_cookie_secret_987654';
  const csrfSecret = 'csrf_second_cookie_secret_123456';
  const authOut = sanitizeForBundle(
    [
      `Authorization: Basic ${basicSecret}`,
      `Proxy-Authorization: Digest username="alice", response="${basicSecret}"`,
      `Cookie: theme=dark; session=${sessSecret}; csrf=${csrfSecret}`,
      `Set-Cookie: sid=${sessSecret}; Path=/; HttpOnly; Secure`,
      `{"proxy-authorization":"Digest username=\\"alice\\", response=\\"${basicSecret}\\"","ok":true}`,
      `{"Cookie":"a=\\"val\\"; session=${sessSecret}"}`,
      `{"Cookie":["foo=${sessSecret}","session=${csrfSecret}"]}`,
      `{"nested":${JSON.stringify(JSON.stringify({ Cookie: [`a]b=${sessSecret}`, `session=${csrfSecret}`] }))}}`
    ].join('\n'),
    { home: '/Users/alice' }
  );
  assert.equal(authOut.includes(basicSecret), false, 'Basic/Digest credentials must not leak');
  assert.equal(authOut.includes(sessSecret), false, 'Multi-segment Cookie session must not leak');
  assert.equal(authOut.includes(csrfSecret), false, 'Trailing Cookie segments must not leak');

  const fakeHome = join(work, 'home-dev');
  const stateDir = join(work, 'state');
  const runtimeDir = join(work, 'runtime');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });

  writeFileSync(join(stateDir, 'universal-install.json'), '{not-valid-json');

  // Craft log where a multi-line PEM block straddles the 200-line boundary AND a truncated Bearer line sits at top
  const secretToken = 'SUPER_SECRET_BEARER_TOKEN_XYZ987654321';
  const pemSecretLine = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQSecretBodyLine';
  const lines = [];
  lines.push(`Authorization: Bearer ${secretToken}`);
  lines.push('-----BEGIN PRIVATE KEY-----');
  lines.push(pemSecretLine);
  lines.push('-----END PRIVATE KEY-----');
  for (let i = 0; i < 198; i++) lines.push(`line-${i} healthy`);
  lines.push(`Cookie: a=1; session=${sessSecret}`);
  lines.push(`Authorization: Basic ${basicSecret}`);
  lines.push(JSON.stringify({ msg: 'req', Authorization: `Digest username="alice", response="${basicSecret}"`, Cookie: [`a=${sessSecret}`, `b=${csrfSecret}`] }));
  const fullLog = lines.join('\n') + '\n';
  writeFileSync(join(runtimeDir, 'daemon.log'), fullLog);

  // Slice maxLogBytes so it starts mid-line right after "Authorization: Bearer "
  const sliceBytes = Buffer.byteLength(fullLog) - Buffer.byteLength('Authorization: Bearer ') + 1;

  const launchctlCalls = [];
  const outPath = join(work, 'bundle.tar.gz');
  const res = createDoctorBundle({
    outputPath: outPath,
    doctorReport: { ok: true },
    pluginRoot: ROOT,
    dataPaths: {
      root: work,
      stateDir,
      runtimeDir,
      settingsJson: join(stateDir, 'settings.json')
    },
    home: fakeHome,
    platform: 'darwin',
    label: 'io.tensa.daemon',
    maxLogBytes: sliceBytes,
    execLaunchctl: (sub, service) => {
      launchctlCalls.push([sub, service]);
      return 'state = running\npid = 123\n';
    },
    stderr: { write() {} }
  });

  assert.equal(launchctlCalls.length, 1);
  assert.equal(launchctlCalls[0][0], 'print');
  assert.match(launchctlCalls[0][1], /^gui\/\d+\/io\.tensa\.daemon$/);

  const rawTar = gunzipSync(readFileSync(outPath));
  const currentUser = process.env.USER || '';
  let off = 0;
  let checkedHeaders = 0;
  while (off + 512 <= rawTar.length) {
    const h = rawTar.subarray(off, off + 512);
    if (!h.some(Boolean)) break;
    assert.equal(h.toString('latin1', 257, 263), 'ustar\0');
    assert.equal(h.subarray(265, 329).some(Boolean), false, 'tar uname/gname header must be empty');
    if (currentUser.length >= 3) {
      assert.equal(h.toString('utf8').includes(currentUser), false, 'tar header must never contain local OS username');
    }
    const size = parseInt(h.toString('latin1', 124, 136).replace(/\0.*$/, '').trim(), 8);
    off += 512 + 512 * Math.ceil(size / 512);
    checkedHeaders++;
  }
  assert.equal(checkedHeaders, res.files.length);

  const extractDir = join(work, 'ex');
  mkdirSync(extractDir);
  execFileSync('/usr/bin/tar', ['-xzf', outPath, '-C', extractDir]);
  const tailContent = readFileSync(join(extractDir, 'daemon.tail.log'), 'utf8');
  for (const leaked of [secretToken, pemSecretLine, sessSecret, csrfSecret, basicSecret]) {
    assert.equal(tailContent.includes(leaked), false, `Must not leak ${leaked}`);
  }
  assert.equal(res.redactionCounts.truncatedFirstLineDropped, 1);

  const univ = JSON.parse(readFileSync(join(extractDir, 'universal-install.redacted.json'), 'utf8'));
  assert.deepEqual(univ, { present: true, parseError: true });

  assert.throws(() => createDoctorBundle({
    outputPath: outPath,
    doctorReport: { ok: true },
    pluginRoot: ROOT,
    dataPaths: { root: work, stateDir, runtimeDir, settingsJson: join(stateDir, 'settings.json') },
    home: fakeHome,
    stderr: { write() {} }
  }), err => err?.code === 'bundle-exists');
});

test('install.sh enforces fixed layout, SHA-256, strict CLI ownership, PATH shadowing, rollback on broken CLI, and full install->upgrade->rollback metadata parity', {
  skip: process.platform === 'darwin' ? false : 'install.sh installs macOS tarballs'
}, async t => {
  const script = join(ROOT, 'install.sh');
  assert.ok(existsSync(script));
  assert.equal(statSync(script).mode & 0o111, 0o111, 'install.sh must be executable');

  const syn = spawnSync('/bin/sh', ['-n', script], { encoding: 'utf8' });
  assert.equal(syn.status, 0, syn.stderr);

  const work = mkdtempSync(join(tmpdir(), 'tensa-install-sh-'));
  t.after(() => removeStagingDir(work));

  const pkg1 = makeSyntheticRelease({ version: '1.2.3', minSchemaVersion: 8 });
  const tarball = join(work, 'tensa-v1.2.3-darwin-arm64.tar.gz');
  writeFileSync(tarball, pkg1.gz);

  const fakeHome = join(work, 'home');
  mkdirSync(fakeHome, { recursive: true });
  const env = { ...process.env, HOME: fakeHome, PATH: process.env.PATH, TENSA_LANG: 'zh-CN' };
  delete env.TENSA_HOME;
  delete env.TENSA_BIN_DIR;

  // Reject unsupported --install-base / --bin-dir AND TENSA_HOME / TENSA_BIN_DIR env vars with exit 2 and zero writes
  const badBase = spawnSync('/bin/sh', [script, '--install-base', join(work, 'custom'), '--tarball', tarball, '--sha256', pkg1.sha], { env, encoding: 'utf8' });
  assert.equal(badBase.status, 2);
  assert.equal(existsSync(join(work, 'custom')), false);
  const badBin = spawnSync('/bin/sh', [script, '--bin-dir', join(work, 'custom-bin'), '--tarball', tarball, '--sha256', pkg1.sha], { env, encoding: 'utf8' });
  assert.equal(badBin.status, 2);
  for (const [k, v] of [['TENSA_HOME', join(work, 'env-home')], ['TENSA_HOME', ''], ['TENSA_BIN_DIR', join(work, 'env-bin')], ['TENSA_BIN_DIR', '']]) {
    const badEnv = spawnSync('/bin/sh', [script, '--tarball', tarball, '--sha256', pkg1.sha], { env: { ...env, [k]: v }, encoding: 'utf8' });
    assert.equal(badEnv.status, 2, `${k}=${JSON.stringify(v)} must exit 2`);
  }

  // Missing --sha256 fails with exit 2; wrong --sha256 fails with exit 1 (including under LC_ALL=C on macOS bash 3.2 /bin/sh)
  const missingSha = spawnSync('/bin/sh', [script, '--tarball', tarball, '--skip-setup'], { env, encoding: 'utf8' });
  assert.equal(missingSha.status, 2, `stdout:\n${missingSha.stdout}\nstderr:\n${missingSha.stderr}`);
  for (const extraEnv of [{}, { LC_ALL: 'C', LANG: 'C' }]) {
    const wrongSha = spawnSync('/bin/sh', [script, '--tarball', tarball, '--sha256', '0'.repeat(64), '--skip-setup'], {
      env: { ...env, ...extraEnv },
      encoding: 'utf8'
    });
    assert.equal(wrongSha.status, 1, `extraEnv=${JSON.stringify(extraEnv)} stdout:\n${wrongSha.stdout}\nstderr:\n${wrongSha.stderr}`);
    assert.match(wrongSha.stderr, /SHA-256/);
  }

  // Valid offline install writes .tensa-release.json, freezes dir, creates current & ~/.local/bin/tensa
  const okRes = spawnSync('/bin/sh', [script, '--tarball', tarball, '--sha256', pkg1.sha, '--skip-setup'], { env, encoding: 'utf8' });
  assert.equal(okRes.status, 0, `stdout:\n${okRes.stdout}\nstderr:\n${okRes.stderr}`);

  const tensaHome = join(fakeHome, '.local/share/tensa');
  const currentLink = join(tensaHome, 'current');
  const cliLink = join(fakeHome, '.local/bin/tensa');
  assert.ok(lstatSync(currentLink).isSymbolicLink());
  assert.ok(readlinkSync(currentLink).endsWith('/versions/1.2.3'));
  assert.ok(lstatSync(cliLink).isSymbolicLink());
  assert.equal(readlinkSync(cliLink), join(currentLink, 'bin/tensa.mjs'));

  const releaseMeta = JSON.parse(readFileSync(join(currentLink, '.tensa-release.json'), 'utf8'));
  assert.equal(releaseMeta.sha256, pkg1.sha);
  assert.match(releaseMeta.treeSha256, /^[0-9a-f]{64}$/);
  assert.equal(releaseMeta.minSchemaVersion, 8);
  assert.equal(lstatSync(join(tensaHome, 'versions/1.2.3')).mode & 0o222, 0, 'version dir must be frozen');

  // Re-installing same frozen version succeeds (thaws backup cleanly)
  const reinstall = spawnSync('/bin/sh', [script, '--tarball', tarball, '--sha256', pkg1.sha, '--skip-setup'], { env, encoding: 'utf8' });
  assert.equal(reinstall.status, 0, reinstall.stderr);

  // Broken CLI archive fails pre-publish smoke WITHOUT clobbering existing 1.2.3 or symlinks
  const broken = makeSyntheticRelease({
    version: '1.2.4',
    cliCode: '#!/usr/bin/env node\nprocess.exit(1);\n'
  });
  const brokenTar = join(work, 'tensa-v1.2.4-darwin-arm64.tar.gz');
  writeFileSync(brokenTar, broken.gz);
  const brokenRes = spawnSync('/bin/sh', [script, '--tarball', brokenTar, '--sha256', broken.sha, '--skip-setup'], { env, encoding: 'utf8' });
  assert.notEqual(brokenRes.status, 0);
  assert.ok(readlinkSync(currentLink).endsWith('/versions/1.2.3'), 'failed install must leave current intact');
  assert.equal(existsSync(join(tensaHome, 'versions/1.2.4')), false);

  // Strict CLI ownership: preserves foreign symlink pointing to unrelated /other/bin/tensa.mjs AND detects PATH shadowing
  const fakeHome2 = join(work, 'home2');
  const foreignProjectBin = join(work, 'other-project/bin/tensa.mjs');
  mkdirSync(join(work, 'other-project/bin'), { recursive: true });
  writeFileSync(foreignProjectBin, '#!/bin/sh\necho other\n');
  chmodSync(foreignProjectBin, 0o755);
  const binDir2 = join(fakeHome2, '.local/bin');
  mkdirSync(binDir2, { recursive: true });
  symlinkSync(foreignProjectBin, join(binDir2, 'tensa'));
  const shadowDir = join(work, 'shadow-bin');
  mkdirSync(shadowDir, { recursive: true });
  writeFileSync(join(shadowDir, 'tensa'), '#!/bin/sh\necho shadow\n');
  chmodSync(join(shadowDir, 'tensa'), 0o755);

  const env2 = { ...env, HOME: fakeHome2, PATH: `${shadowDir}:${binDir2}:${process.env.PATH}` };
  const okForeign = spawnSync('/bin/sh', [script, '--tarball', tarball, '--sha256', pkg1.sha], { env: env2, encoding: 'utf8' });
  assert.equal(okForeign.status, 0, okForeign.stderr);
  assert.match(okForeign.stderr, /保留了现有的非 Tensa 软链/);
  assert.match(okForeign.stderr, /已遮蔽/);
  assert.equal(readlinkSync(join(binDir2, 'tensa')), foreignProjectBin, 'must never overwrite foreign */bin/tensa.mjs symlink');
  assert.ok(okForeign.stdout.includes("'") && okForeign.stdout.includes('/current/bin/tensa.mjs'), 'next-step hint must shell-quote absolute path when shadowed');

  // Full end-to-end parity: install.sh 1.0.0 -> upgradeRelease 1.0.1 -> rollbackRelease -> 1.0.0!
  const e2eHome = join(work, 'e2e-home');
  mkdirSync(e2eHome, { recursive: true });
  const peercredBytes = existsSync(join(ROOT, 'dist/peercred.node')) ? readFileSync(join(ROOT, 'dist/peercred.node')) : Buffer.from('x');
  const launcherBytes = existsSync(join(ROOT, 'dist/tensa-launcher')) ? readFileSync(join(ROOT, 'dist/tensa-launcher')) : Buffer.from('#!/bin/sh\n');
  const makeFullPayload = ver => {
    const cliScript = `#!/usr/bin/env node\nconsole.log(JSON.stringify({ version: ${JSON.stringify(ver)}, buildId: 'deadbeef' }));\n`;
    return makeSyntheticRelease({
      version: ver,
      minSchemaVersion: 8,
      cliCode: cliScript,
      extraFiles: [
        { name: 'scripts/universal.mjs', data: 'export {};\n' },
        { name: 'dist/mcp-server.mjs', data: '// mcp\n' },
        { name: 'dist/db-worker.mjs', data: '// db\n' },
        { name: 'dist/mac-agent-bridge.mjs', data: '// bridge\n' },
        { name: 'sidecars/core/main.mjs', data: '// main\n' },
        { name: 'dist/peercred.node', data: peercredBytes, executable: true },
        { name: 'dist/tensa-launcher', data: launcherBytes, executable: true }
      ]
    });
  };
  const v100 = makeFullPayload('1.0.0');
  const v101 = makeFullPayload('1.0.1');
  const t100 = join(work, 'tensa-v1.0.0-darwin-arm64.tar.gz');
  const t101 = join(work, 'tensa-v1.0.1-darwin-arm64.tar.gz');
  writeFileSync(t100, v100.gz);
  writeFileSync(t101, v101.gz);

  const e2eEnv = { ...env, HOME: e2eHome };
  const inst100 = spawnSync('/bin/sh', [script, '--tarball', t100, '--sha256', v100.sha, '--skip-setup'], { env: e2eEnv, encoding: 'utf8' });
  assert.equal(inst100.status, 0, inst100.stderr);

  const e2eTensaHome = join(e2eHome, '.local/share/tensa');
  const noopService = async () => ({ ok: true, runtime: true });
  // Same-version upgrade against install.sh-installed 1.0.0 must pass digest/treeSha256 check!
  const sameUp = await upgradeRelease({
    home: e2eHome,
    tensaHome: e2eTensaHome,
    fromTarball: t100,
    expectedSha256: v100.sha,
    dataDir: join(e2eHome, 'data'),
    applyServiceUpgrade: noopService,
    probeNativeAx: false
  });
  assert.equal(sameUp.ok, true);

  // Upgrade to 1.0.1 then rollback cleanly to install.sh-installed 1.0.0
  const up101 = await upgradeRelease({
    home: e2eHome,
    tensaHome: e2eTensaHome,
    fromTarball: t101,
    expectedSha256: v101.sha,
    dataDir: join(e2eHome, 'data'),
    applyServiceUpgrade: noopService,
    probeNativeAx: false
  });
  assert.equal(up101.ok, true);
  assert.ok(readlinkSync(join(e2eTensaHome, 'current')).endsWith('/versions/1.0.1'));

  const rb100 = await rollbackRelease({
    home: e2eHome,
    tensaHome: e2eTensaHome,
    dataDir: join(e2eHome, 'data'),
    applyServiceUpgrade: noopService,
    probeNativeAx: false
  });
  assert.equal(rb100.ok, true);
  assert.ok(readlinkSync(join(e2eTensaHome, 'current')).endsWith('/versions/1.0.0'));
});

test('Wave 4B supply-chain, Swift self-test exit code, run-node 24.2 gate, and workflow gates', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '>=24.2.0');
  assert.ok(pkg.scripts['test:portable']);
  assert.ok(pkg.scripts['smoke:release']);

  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages[''].engines.node, '>=24.2.0');

  const runNode = readFileSync(join(ROOT, 'scripts/run-node.sh'), 'utf8');
  assert.match(runNode, /MIN_NODE_MINOR=2/);

  const driverSwift = readFileSync(join(ROOT, 'src/backends/gemini-desktop/gemini-native-driver.swift'), 'utf8');
  assert.match(driverSwift, /exit\(\(result\["ok"\] as\? Bool\) == true \? 0 : 1\)/);

  const pkgScript = readFileSync(join(ROOT, 'scripts/package-release.mjs'), 'utf8');
  assert.match(pkgScript, /metafile:\s*true/);
  assert.match(pkgScript, /src\/cli\/manager\.mjs/);
  assert.match(pkgScript, /scripts\/universal\.mjs/);
  assert.doesNotMatch(pkgScript, /subagents-launcher/);
  assert.match(pkgScript, /minNode:\s*'24\.2\.0'/);

  const buildScript = readFileSync(join(ROOT, 'scripts/build.mjs'), 'utf8');
  assert.doesNotMatch(buildScript, /subagents-launcher/);

  const httpTransport = readFileSync(join(ROOT, 'src/mac-agent-host/http-transport.mjs'), 'utf8');
  assert.match(httpTransport, /tensa-doctor/);
  assert.match(httpTransport, /agy-doctor/);

  const ciYml = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ciYml, /npm run test:portable/);
  assert.match(ciYml, /scripts\/smoke-release\.mjs/);
  assert.match(ciYml, /scripts\/sync-skills\.mjs --check/);

  const relYml = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(relYml, /preflight:/);
  assert.doesNotMatch(relYml, /--clobber/);
  assert.doesNotMatch(relYml, /gh release delete/);
  assert.match(relYml, /install\.sh/);
  assert.match(relYml, /scripts\/smoke-release\.mjs/);
});
