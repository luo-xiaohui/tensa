#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyUdsSocketPeer } from '../src/shared/peer-auth.mjs';
import { getDataPaths, PLUGIN_VERSION } from '../src/shared/constants.mjs';
import { removeStagingDir } from '../src/cli/transaction.mjs';

const ROOT = resolve(import.meta.dirname, '..');

const { values } = parseArgs({
  options: {
    tarball: { type: 'string' },
    arch: { type: 'string', default: process.arch },
    'skip-native-check': { type: 'boolean', default: false },
    'keep-temp': { type: 'boolean', default: false }
  }
});

function cleanEnv(fakeHome) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('TENSA_') || key.startsWith('AGY_SUBAGENTS_')) {
      delete env[key];
    }
  }
  delete env.NODE_BIN;
  env.HOME = fakeHome;
  env.NO_COLOR = '1';
  return env;
}

function runStrict(cmd, args, { env, cwd, label }) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000
  });
  if (res.error) throw new Error(`[${label}] spawn failed: ${res.error.message}`);
  assert.equal(
    res.status,
    0,
    `[${label}] expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  return res;
}

function findOrBuildTarball(baseDir) {
  if (values.tarball) {
    const abs = resolve(values.tarball);
    if (!existsSync(abs)) throw new Error(`Tarball not found: ${abs}`);
    return abs;
  }
  const outDir = join(baseDir, 'release-out');
  const pkgArgs = [join(ROOT, 'scripts/package-release.mjs'), '--arch', values.arch, '--out', outDir];
  if (values['skip-native-check']) pkgArgs.push('--skip-native-check');
  runStrict(process.execPath, pkgArgs, { cwd: ROOT, env: process.env, label: 'package-release' });
  const file = `tensa-v${PLUGIN_VERSION}-darwin-${values.arch}.tar.gz`;
  const abs = join(outDir, file);
  if (!existsSync(abs)) throw new Error(`Packaged tarball missing: ${abs}`);
  return abs;
}

// Use the real peer verifier with a private socket. A terminal shell is the
// client's parent, just as when a user runs ~/.local/bin/tensa wait.
async function smokeWait(cliLink, currentLink, env, dir) {
  const data = join(dir, 'd');
  const paths = getDataPaths(data);
  mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
  const stdout = join(dir, 'wait.out');
  const stderr = join(dir, 'wait.err');
  const sockets = new Set();
  let peer;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    const lines = createInterface({ input: socket });
    lines.on('line', async line => {
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        peer = await verifyUdsSocketPeer(socket);
        socket.write(JSON.stringify({ type: 'hello_ack', ok: peer.ok, role: peer.role, capabilities: { watchV1: true } }) + '\n');
      } else if (peer?.role === 'cli-wait' && msg.method === 'runs.watch') {
        socket.end(JSON.stringify({ id: msg.id, ok: true, result: { reason: 'snapshot' } }) + '\n');
      }
    });
  });
  const saved = process.env.TENSA_PLUGIN_ROOT;
  process.env.TENSA_PLUGIN_ROOT = currentLink;
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(paths.daemonSock, resolve));
    // The verifier rejects a Node test runner as an ancestor of a terminal.
    // Keep a standalone /bin/sh alive until its foreground command exits.
    runStrict('/bin/sh', ['-c',
      '( /bin/sleep 0.2; "$1" wait run_smoke --json >"$2" 2>"$3"; echo $? > "$4" ) </dev/null >/dev/null 2>&1 &',
      'smoke', cliLink, stdout, stderr, join(dir, 'exit')], {
      env: { HOME: env.HOME, PATH: env.PATH, TENSA_DATA_DIR: data }, cwd: dir, label: 'wait-shell'
    });
    for (let i = 0; i < 300 && !existsSync(join(dir, 'exit')); i++) await delay(50);
    assert.equal(peer?.ok, true, peer?.reason || 'wait did not authenticate');
    assert.equal(peer.role, 'cli-wait');
    assert.equal(readFileSync(join(dir, 'exit'), 'utf8').trim(), '0', readFileSync(stderr, 'utf8'));
    assert.equal(JSON.parse(readFileSync(stdout, 'utf8')).reason, 'snapshot');
  } finally {
    if (saved === undefined) delete process.env.TENSA_PLUGIN_ROOT;
    else process.env.TENSA_PLUGIN_ROOT = saved;
    for (const socket of sockets) socket.destroy();
    server.close();
  }
}

// A socket below it may have no more than 103 characters in its path.
const rawBase = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'tensa-smoke-'));
// Resolve real physical path (critical on macOS where /tmp -> /private/tmp).
const workBase = realpathSync(rawBase);

try {
  const tarballPath = findOrBuildTarball(workBase);
  const tarballBytes = readFileSync(tarballPath);
  const tarballSha = createHash('sha256').update(tarballBytes).digest('hex');

  const unpackDir = join(workBase, 'unpacked');
  const fakeHome = join(workBase, 'home');
  mkdirSync(unpackDir, { recursive: true, mode: 0o700 });
  mkdirSync(fakeHome, { recursive: true, mode: 0o700 });

  const tarBin = process.platform === 'darwin' ? '/usr/bin/tar' : 'tar';
  execFileSync(tarBin, ['--no-same-permissions', '--no-same-owner', '-xzf', tarballPath, '-C', unpackDir], {
    env: { COPYFILE_DISABLE: '1', LANG: 'en_US.UTF-8' }
  });

  // 0. Assert license/notices are shipped and no redundant dist/subagents-launcher in release tarball
  assert.ok(existsSync(join(unpackDir, 'LICENSE')), 'release archive must include LICENSE');
  assert.ok(existsSync(join(unpackDir, 'THIRD_PARTY_NOTICES.md')), 'release archive must include THIRD_PARTY_NOTICES.md');
  assert.equal(existsSync(join(unpackDir, 'dist/subagents-launcher')), false, 'release archive must not include dist/subagents-launcher');
  const buildManifest = JSON.parse(readFileSync(join(unpackDir, 'dist/build-manifest.json'), 'utf8'));

  const env = cleanEnv(fakeHome);

  // 1. Direct physical-path invocation of unpacked bin/tensa.mjs --version --json
  const vDirect = runStrict(process.execPath, [join(unpackDir, 'bin/tensa.mjs'), '--version', '--json'], {
    cwd: unpackDir,
    env,
    label: 'direct-bin-version'
  });
  assert.equal(vDirect.stderr.trim(), '', 'direct bin/tensa.mjs --version --json must emit empty stderr');
  const vDirectJson = JSON.parse(vDirect.stdout);
  assert.equal(vDirectJson.version, PLUGIN_VERSION);
  assert.equal(vDirectJson.buildId, buildManifest.buildId);

  // 2-5. macOS-only install.sh + managed symlink checks; non-macOS runs CLI checks directly from unpackDir
  let cliTarget = join(unpackDir, 'bin/tensa.mjs');
  let cliRunner = process.execPath;
  let cliPrefix = [cliTarget];
  let currentLink = unpackDir;
  if (process.platform === 'darwin') {
    const installScript = join(ROOT, 'install.sh');
    assert.ok(existsSync(installScript), 'root install.sh must exist');
    runStrict('/bin/sh', [installScript, '--tarball', tarballPath, '--sha256', tarballSha, '--skip-setup'], {
      cwd: workBase,
      env: { ...env, NODE_BIN: process.execPath },
      label: 'install.sh-offline'
    });

    currentLink = join(fakeHome, '.local/share/tensa/current');
    const cliLink = join(fakeHome, '.local/bin/tensa');
    assert.ok(lstatSync(currentLink).isSymbolicLink(), 'current symlink must be created');
    assert.ok(lstatSync(cliLink).isSymbolicLink(), '~/.local/bin/tensa symlink must be created');

    // Verify install.sh wrote rollback-compatible .tensa-release.json and froze version dir
    const releaseMeta = JSON.parse(readFileSync(join(currentLink, '.tensa-release.json'), 'utf8'));
    assert.equal(releaseMeta.sha256, tarballSha);
    assert.match(releaseMeta.treeSha256, /^[0-9a-f]{64}$/);
    assert.equal(releaseMeta.minSchemaVersion, buildManifest.minSchemaVersion);
    const versionDirReal = realpathSync(currentLink);
    assert.equal(lstatSync(versionDirReal).mode & 0o222, 0, 'installed version directory must be frozen read-only');

    // 3. CLI symlink invocation (~/.local/bin/tensa --version --json)
    env.PATH = '/usr/bin:/bin';
    assert.notEqual(spawnSync('/bin/sh', ['-c', 'command -v node'], { env }).status, 0);
    const vCli = runStrict(cliLink, ['--version', '--json'], {
      cwd: workBase,
      env,
      label: 'cli-link-version'
    });
    assert.equal(vCli.stderr.trim(), '', 'cli symlink --version --json must emit empty stderr');
    assert.equal(JSON.parse(vCli.stdout).version, PLUGIN_VERSION);

    if (!values['skip-native-check']) await smokeWait(cliLink, currentLink, env, workBase);

    // 4. current/bin/tensa.mjs --version --json
    const vCurrentBin = runStrict(process.execPath, [join(currentLink, 'bin/tensa.mjs'), '--version', '--json'], {
      cwd: workBase,
      env,
      label: 'current-bin-version'
    });
    assert.equal(vCurrentBin.stderr.trim(), '', 'current/bin/tensa.mjs --version --json must emit empty stderr');
    assert.equal(JSON.parse(vCurrentBin.stdout).version, PLUGIN_VERSION);

    // 5. current/scripts/universal.mjs --doctor (Tensa.app symlink invocation contract)
    const univDoc = runStrict(process.execPath, [join(currentLink, 'scripts/universal.mjs'), '--doctor'], {
      cwd: workBase,
      env,
      label: 'current-universal-doctor'
    });
    const univDocJson = JSON.parse(univDoc.stdout);
    assert.equal(typeof univDocJson, 'object');
    assert.equal(univDocJson.platformSupported, true);

    cliRunner = cliLink;
    cliPrefix = [];
  }

  // 6. tensa doctor --json (empty stderr, L1/L2 ok on macOS, hostsysAbi === 1, nativeHelper.ok)
  const docRes = runStrict(cliRunner, [...cliPrefix, 'doctor', '--json'], {
    cwd: workBase,
    env,
    label: 'cli-doctor-json'
  });
  assert.equal(docRes.stderr.trim(), '', 'tensa doctor --json must emit empty stderr');
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.platformSupported, process.platform === 'darwin');
  const checksById = new Map((docJson.checks || []).map(c => [c.id, c]));
  if (process.platform === 'darwin') {
    assert.equal(checksById.get('l1-core-js')?.status, 'ok', `l1-core-js check failed: ${JSON.stringify(checksById.get('l1-core-js'))}`);
  }
  if (process.platform === 'darwin' && !values['skip-native-check']) {
    assert.equal(checksById.get('l2-macos-native')?.status, 'ok', `l2-macos-native failed: ${JSON.stringify(checksById.get('l2-macos-native'))}`);
    assert.equal(buildManifest.hostsysAbi, 1);
    assert.equal(docJson.nativeHelper?.ok, true, `nativeHelper not ok: ${JSON.stringify(docJson.nativeHelper)}`);
  }

  // 7. tensa status --json (read-only, empty stderr)
  const statusRes = runStrict(cliRunner, [...cliPrefix, 'status', '--json'], {
    cwd: workBase,
    env,
    label: 'cli-status-json'
  });
  assert.equal(statusRes.stderr.trim(), '', 'tensa status --json must emit empty stderr');
  assert.equal(typeof JSON.parse(statusRes.stdout).status, 'string');

  // 8. Native Swift self-tests on macOS
  if (process.platform === 'darwin' && !values['skip-native-check']) {
    for (const bin of ['gemini-native-driver', 'gemini-ax-reader']) {
      const binPath = join(currentLink, 'dist', bin);
      const stRes = runStrict(binPath, ['--self-test'], {
        cwd: workBase,
        env,
        label: `${bin}-self-test`
      });
      const stJson = JSON.parse(stRes.stdout);
      assert.equal(stJson.ok, true, `${bin} --self-test returned ok=false: ${stRes.stdout}`);
    }
  }

  console.log(JSON.stringify({
    ok: true,
    version: PLUGIN_VERSION,
    buildId: buildManifest.buildId,
    arch: values.arch,
    tarball: tarballPath,
    sha256: tarballSha,
    nativeChecked: process.platform === 'darwin' && !values['skip-native-check']
  }, null, 2));
} finally {
  if (!values['keep-temp']) {
    removeStagingDir(workBase);
  }
}
