import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from '../bin/tensa.mjs';
import { createDoctorBundle, sanitizeForBundle } from '../src/cli/doctor-bundle.mjs';
import {
  formatUpgradeResult,
  shouldUseColor
} from '../src/cli/format.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeStream(isTTY = false) {
  let buf = '';
  return {
    isTTY,
    write(chunk) {
      buf += String(chunk);
      return true;
    },
    read() {
      return buf;
    }
  };
}

function makeDeps(overrides = {}) {
  const stdout = makeStream(Boolean(overrides.isTTY));
  const stderr = makeStream(false);
  return {
    stdout,
    stderr,
    isTTY: Boolean(overrides.isTTY),
    env: {},
    platform: 'darwin',
    home: '/Users/alice-dev',
    pluginRoot: ROOT,
    version: '1.0.0',
    buildId: 'build-test-123',
    ...overrides
  };
}

test('bin/tensa.mjs has 0755 permissions and a shell launcher that execs run-node.sh', () => {
  const binPath = join(ROOT, 'bin', 'tensa.mjs');
  const st = statSync(binPath);
  assert.equal(st.mode & 0o777, 0o755);
  const header = readFileSync(binPath, 'utf8').split('\n\n', 1)[0];
  assert.match(header, /^#!\/bin\/sh\n/);
  assert.match(header, /exec \/bin\/sh .*scripts\/run-node\.sh" "\$script" "\$@"/);
});

test('CLI help, --version/-v, and exit code 2 for unknown command or invalid args', async () => {
  const d1 = makeDeps();
  const rHelp = await runCli(['help'], d1);
  assert.equal(rHelp.exitCode, 0);
  assert.match(d1.stdout.read(), /Tensa CLI/);
  assert.match(d1.stdout.read(), /update-check/);

  const d2 = makeDeps();
  const rVer = await runCli(['--version'], d2);
  assert.equal(rVer.exitCode, 0);
  assert.match(d2.stdout.read(), /1\.0\.0/);

  const d3 = makeDeps();
  const rVerJson = await runCli(['-v', '--json'], d3);
  assert.equal(rVerJson.exitCode, 0);
  const parsedVer = JSON.parse(d3.stdout.read());
  assert.equal(parsedVer.version, '1.0.0');
  assert.equal(parsedVer.buildId, 'build-test-123');

  const d4 = makeDeps();
  const rUnknown = await runCli(['nonexistent-cmd'], d4);
  assert.equal(rUnknown.exitCode, 2);
  assert.match(d4.stderr.read(), /Unknown command/);

  const d5 = makeDeps();
  const rBadFlag = await runCli(['status', '--bogus-flag'], d5);
  assert.equal(rBadFlag.exitCode, 2);

  const d6 = makeDeps();
  const rMissingVal = await runCli(['upgrade', '--version'], d6);
  assert.equal(rMissingVal.exitCode, 2);

  const d7 = makeDeps();
  const rBadSha = await runCli(['upgrade', '--from', '/tmp/a.tgz', '--sha256', 'not-hex'], d7);
  assert.equal(rBadSha.exitCode, 2);
});

test('CLI install routing, exit code 64 on selectionRequired, and --json single-object contract', async () => {
  let capturedArgs = null;
  const d1 = makeDeps({
    manage: async args => {
      capturedArgs = args;
      return {
        selectionRequired: true,
        exitCode: 64,
        detectedClients: ['claude', 'codex'],
        recommendedCommands: ['tensa install --claude --codex'],
        message: 'No clients selected for initial install.'
      };
    }
  });
  const rSel = await runCli(['install'], d1);
  assert.equal(rSel.exitCode, 64);
  assert.deepEqual(capturedArgs, ['--install']);
  assert.match(d1.stdout.read(), /claude, codex/);

  const d2 = makeDeps({
    manage: async args => {
      capturedArgs = args;
      return { installed: true, clients: ['claude'], serviceLoaded: true, changes: ['/tmp/x'] };
    }
  });
  const rJson = await runCli(['install', '--claude', '--dry-run', '--json'], d2);
  assert.equal(rJson.exitCode, 0);
  assert.deepEqual(capturedArgs, ['--install', '--claude']);
  const obj = JSON.parse(d2.stdout.read());
  assert.equal(obj.dryRun, true);
  assert.deepEqual(obj.clients, ['claude']);
});

test('CLI update-check, upgrade (local vs release), rollback, open, settings, uninstall routing', async () => {
  const calls = [];
  const depsBase = {
    manage: async args => {
      calls.push({ fn: 'manage', args });
      return { ok: true, installed: true, changes: [], requested: true };
    },
    checkForUpdates: async opts => {
      calls.push({ fn: 'checkForUpdates', opts });
      return { ok: true, offline: false, updateAvailable: true, currentVersion: '1.0.0', latestVersion: '1.1.0' };
    },
    upgradeRelease: async opts => {
      calls.push({ fn: 'upgradeRelease', opts });
      return {
        ok: true,
        version: opts.version || '1.1.0',
        currentDir: '/Users/alice-dev/.local/share/tensa/current',
        accessibilityWarning: '在「系统设置 → 隐私与安全性 → 辅助功能」中，将 gemini-native-driver 的开关关闭再打开一次。'
      };
    },
    rollbackRelease: async opts => {
      calls.push({ fn: 'rollbackRelease', opts });
      return { ok: true, dryRun: Boolean(opts.dryRun), version: opts.toVersion || '1.0.0' };
    }
  };

  // update-check
  const dCheck = makeDeps(depsBase);
  assert.equal((await runCli(['update-check'], dCheck)).exitCode, 0);
  assert.match(dCheck.stdout.read(), /1\.1\.0/);

  // upgrade without --version/--from -> local manage(['--upgrade', '--gemini-host'])
  const dLocalUp = makeDeps(depsBase);
  assert.equal((await runCli(['upgrade', '--gemini-host'], dLocalUp)).exitCode, 0);
  assert.deepEqual(calls.at(-1), { fn: 'manage', args: ['--upgrade', '--gemini-host'] });

  // upgrade with --version -> upgradeRelease + accessibilityWarning rendered prominently
  const dRelUp = makeDeps({ ...depsBase, env: { TENSA_LANG: 'zh-CN' } });
  assert.equal((await runCli(['upgrade', '--version', '1.1.0'], dRelUp)).exitCode, 0);
  assert.equal(calls.at(-1).fn, 'upgradeRelease');
  assert.equal(calls.at(-1).opts.version, '1.1.0');
  assert.match(dRelUp.stdout.read(), /辅助功能权限刷新指引/);
  assert.match(dRelUp.stdout.read(), /gemini-native-driver/);

  // upgrade with --from + --sha256
  const validSha = 'a'.repeat(64);
  const dTarUp = makeDeps(depsBase);
  assert.equal((await runCli(['upgrade', '--from', '/tmp/pkg.tar.gz', '--sha256', validSha, '--json'], dTarUp)).exitCode, 0);
  assert.equal(calls.at(-1).fn, 'upgradeRelease');
  assert.equal(calls.at(-1).opts.fromTarball, '/tmp/pkg.tar.gz');
  assert.equal(calls.at(-1).opts.expectedSha256, validSha);
  assert.equal(JSON.parse(dTarUp.stdout.read()).ok, true);

  // rollback
  const dRb = makeDeps(depsBase);
  assert.equal((await runCli(['rollback', '--to', '1.0.0', '--restore-db-backup', '/tmp/b.db', '--dry-run'], dRb)).exitCode, 0);
  assert.equal(calls.at(-1).fn, 'rollbackRelease');
  assert.equal(calls.at(-1).opts.toVersion, '1.0.0');
  assert.equal(calls.at(-1).opts.restoreDbBackup, '/tmp/b.db');
  assert.equal(calls.at(-1).opts.dryRun, true);

  // open / settings / uninstall
  for (const cmd of ['open', 'settings', 'uninstall']) {
    const d = makeDeps(depsBase);
    assert.equal((await runCli([cmd], d)).exitCode, 0);
    assert.deepEqual(calls.at(-1), { fn: 'manage', args: [`--${cmd}`] });
  }
});

test('CLI doctor --strict exit code 1 and NO_COLOR / non-TTY color suppression', async () => {
  const dStrict = makeDeps({
    manage: async () => ({
      platform: 'darwin',
      platformSupported: true,
      serviceState: { status: 'unreachable', detail: 'down' },
      checks: [{ id: 'service-health', required: true, status: 'fail', detail: 'down' }],
      problems: ['service down'],
      warnings: [],
      exitCode: 1
    })
  });
  const r = await runCli(['doctor', '--strict'], dStrict);
  assert.equal(r.exitCode, 1);
  assert.match(dStrict.stdout.read(), /service down/);
  assert.doesNotMatch(dStrict.stdout.read(), /\x1b\[/);

  // Color enabled when TTY and no NO_COLOR, disabled when NO_COLOR=1
  assert.equal(shouldUseColor({ env: {}, isTTY: true }), true);
  assert.equal(shouldUseColor({ env: { NO_COLOR: '1' }, isTTY: true }), false);
  assert.equal(shouldUseColor({ env: {}, isTTY: false }), false);

  const colored = formatUpgradeResult({ ok: true, version: '1.0.0' }, { env: {}, isTTY: true });
  const plain = formatUpgradeResult({ ok: true, version: '1.0.0' }, { env: { NO_COLOR: '1' }, isTTY: true });
  assert.match(colored, /\x1b\[/);
  assert.doesNotMatch(plain, /\x1b\[/);
});

test('CLI non-macOS (linux) graceful degradation: exit 69 for macOS actions, exit 0 for readable commands', async () => {
  for (const cmd of ['install', 'upgrade', 'rollback', 'uninstall', 'open', 'settings']) {
    const d = makeDeps({ platform: 'linux' });
    const r = await runCli([cmd], d);
    assert.equal(r.exitCode, 69, `${cmd} must exit 69 on linux`);
    assert.match(d.stderr.read(), /linux/);

    const dJson = makeDeps({ platform: 'linux' });
    const rJson = await runCli([cmd, '--json'], dJson);
    assert.equal(rJson.exitCode, 69);
    const obj = JSON.parse(dJson.stdout.read());
    assert.equal(obj.platformSupported, false);
    assert.equal(obj.exitCode, 69);
  }

  // status on linux returns exact contract and exits 0
  const dStatus = makeDeps({ platform: 'linux' });
  const rStatus = await runCli(['status', '--json'], dStatus);
  assert.equal(rStatus.exitCode, 0);
  const { cliPath, pathConfigured, binDir, shellHint, shadowedBy, registrationRoot, source, installHint, ...status } = JSON.parse(dStatus.stdout.read());
  assert.equal(cliPath, '/Users/alice-dev/.local/bin/tensa');
  assert.equal(pathConfigured, false);
  assert.deepEqual(status, {
    platform: 'linux',
    platformSupported: false,
    status: 'unsupported-platform',
    supportedScope: ['js-build', 'portable-tests', 'doctor', 'status', 'update-check']
  });

  // doctor (without --strict) on linux exits 0
  const dDoc = makeDeps({ platform: 'linux' });
  const rDoc = await runCli(['doctor', '--json'], dDoc);
  assert.equal(rDoc.exitCode, 0);
  assert.equal(JSON.parse(dDoc.stdout.read()).platformSupported, false);

  // update-check on linux exits 0
  const dUpd = makeDeps({
    platform: 'linux',
    checkForUpdates: async () => ({ ok: true, offline: false, updateAvailable: false, currentVersion: '1.0.0', latestVersion: '1.0.0' })
  });
  assert.equal((await runCli(['update-check'], dUpd)).exitCode, 0);
});

test('CLI status on macOS is strictly read-only and aggregates probeOwnerHealth without waking daemon', async () => {
  let manageCalled = false;
  let launchctlCalls = [];
  const d = makeDeps({
    platform: 'darwin',
    manage: async () => {
      manageCalled = true;
      throw new Error('manage should not be called by status');
    },
    execLaunchctl: (sub, service) => {
      launchctlCalls.push([sub, service]);
      return 'state = waiting\nruns = 3\n';
    },
    probeOwnerHealth: async opts => {
      assert.equal(opts.serviceLoaded, true);
      return {
        status: 'sleeping',
        pid: 0,
        detail: 'On-demand LaunchAgent is loaded and sleeping.'
      };
    }
  });

  const r = await runCli(['status', '--json'], d);
  assert.equal(r.exitCode, 0);
  assert.equal(manageCalled, false);
  assert.equal(launchctlCalls.length, 1);
  assert.equal(launchctlCalls[0][0], 'print');
  const obj = JSON.parse(d.stdout.read());
  assert.equal(obj.status, 'sleeping');
  assert.equal(obj.platformSupported, true);
});

test('createDoctorBundle produces 0600 tar.gz with exact 6 files, zero symlinks, and zero secret/PII leakage', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tensa-bundle-test-'));
  const extractDir = join(workDir, 'extracted');
  mkdirSync(extractDir, { recursive: true });

  try {
    const fakeHome = join(workDir, 'home-alice');
    const pluginRoot = join(workDir, 'plugin');
    const dataRoot = join(workDir, 'data');
    const stateDir = join(dataRoot, 'state');
    const runtimeDir = join(dataRoot, 'runtime');
    const blobsDir = join(stateDir, 'blobs');
    const worktreesDir = join(dataRoot, 'worktrees', 'wt-secret-99');
    const runsDir = join(runtimeDir, 'runs');

    for (const dir of [fakeHome, join(pluginRoot, 'dist'), stateDir, runtimeDir, blobsDir, worktreesDir, runsDir]) {
      mkdirSync(dir, { recursive: true });
    }

    const fakeBearer = 'eyFakeBearerSecretToken1234567890';
    const fakeApiKey = 'sk-proj-FakeSecretApiKey1234567890abcd';
    const fakeRunToken = 'rt_secret_value_9988776655';
    const fakeSaltValue = 'salt_secret_hex_deadbeef123456';
    const fakeLauncherPath = join(fakeHome, 'Apps', 'PrivateLauncher.app');
    const fakeTzPath = join(fakeHome, 'private-tz-file');
    writeFileSync(fakeTzPath, 'UTC\n');

    // Forbidden files that must NEVER enter the bundle
    writeFileSync(join(stateDir, 'state.db'), 'SQLITE_SECRET_PROMPT_DATA_DO_NOT_LEAK');
    writeFileSync(join(stateDir, 'codex-account-salt'), fakeSaltValue);
    writeFileSync(join(blobsDir, 'blob1.txt'), 'SECRET_BLOB_PAYLOAD');
    writeFileSync(join(worktreesDir, 'code.js'), 'SECRET_USER_SOURCE_CODE');
    writeFileSync(join(runsDir, 'run-1.json'), '{"prompt":"SECRET_PROMPT"}');
    // Symlink inside runtimeDir that must never be packed
    symlinkSync(join(stateDir, 'state.db'), join(runtimeDir, 'sneaky-link.log'));

    // 1. build-manifest.json
    writeFileSync(join(pluginRoot, 'dist', 'build-manifest.json'), JSON.stringify({
      version: '1.0.0',
      buildId: 'b-100',
      bridgeProtocol: 1,
      hostsysAbi: 1
    }, null, 2));

    // 2. settings.json with sensitive fields
    writeFileSync(join(stateDir, 'settings.json'), JSON.stringify({
      global: {
        visionFolders: [join(fakeHome, 'SecretShots'), '/Users/alice-dev/PrivatePics'],
        relayFolders: ['/home/bob-dev/RelaySecret']
      },
      platforms: {
        agy: {
          bin: '/Users/alice-dev/custom/bin/agy-private'
        },
        'gemini-desktop': {
          hostMode: 'builtin',
          launchGuards: {
            launcherAppPath: fakeLauncherPath,
            timezoneFile: fakeTzPath,
            requireTunPrefix: 'utun9-corp-secret'
          }
        }
      },
      apiKey: fakeApiKey
    }, null, 2));

    // 3. universal-install.json with original backups and raw paths
    writeFileSync(join(stateDir, 'universal-install.json'), JSON.stringify({
      label: 'local.agy-subagents',
      clients: ['claude', 'codex'],
      files: {
        '/Users/alice-dev/.claude.json': {
          edited: false,
          digest: 'abc123',
          original: '/Users/alice-dev/backups/original-claude-secret.json',
          originalHash: 'fff'
        },
        '/Users/alice-dev/.codex/config.toml': {
          edited: true,
          digest: 'def456',
          original: null
        }
      }
    }, null, 2));

    // 4. daemon.log with 230 lines (verify tail 200 lines & full redaction)
    const logLines = [];
    for (let i = 1; i <= 225; i++) {
      logLines.push(`line-${i} ok`);
    }
    logLines.push(`line-226 Authorization: Bearer ${fakeBearer}`);
    logLines.push(`line-227 key=${fakeApiKey} _run_token=${fakeRunToken}`);
    logLines.push(`line-228 home=${fakeHome}/worktrees/wt-secret-99/task.md`);
    logLines.push(`line-229 other=/Users/alice-dev/docs and /home/bob-dev/src`);
    logLines.push(`line-230 codex-account-salt=${fakeSaltValue}`);
    writeFileSync(join(runtimeDir, 'daemon.log'), logLines.join('\n') + '\n');

    const doctorReport = {
      platform: 'darwin',
      platformSupported: true,
      homeHint: fakeHome,
      tokenLeak: `Bearer ${fakeBearer}`,
      nested: { _run_token: fakeRunToken, worktree: 'worktrees/wt-secret-99' }
    };

    const stderr = makeStream(false);
    const outPath = join(workDir, 'diag.tar.gz');
    const bundle = createDoctorBundle({
      outputPath: outPath,
      doctorReport,
      pluginRoot,
      dataPaths: {
        root: dataRoot,
        stateDir,
        runtimeDir,
        settingsJson: join(stateDir, 'settings.json'),
        stateDb: join(stateDir, 'state.db'),
        codexAccountSalt: join(stateDir, 'codex-account-salt')
      },
      home: fakeHome,
      platform: 'darwin',
      env: { ...process.env, TENSA_LANG: 'zh-CN' },
      execLaunchctl: () => [
        'gui/501/local.agy-subagents = {',
        '  state = running',
        '  pid = 4242',
        '  runs = 7',
        '  last exit code = 0',
        '  environment = { SECRET_TOKEN => ' + fakeApiKey + ' }',
        '}'
      ].join('\n'),
      stderr
    });

    // Verify metadata & 0600 permissions
    assert.equal(bundle.path, outPath);
    assert.equal(bundle.mode, '0600');
    assert.ok(bundle.sizeBytes > 0);
    assert.equal(statSync(outPath).mode & 0o777, 0o600);
    assert.deepEqual(bundle.files, [
      'doctor.json',
      'build-manifest.json',
      'settings.redacted.json',
      'universal-install.redacted.json',
      'daemon.tail.log',
      'system.json'
    ]);

    // Preview on stderr mentions files, redaction count, and no-DB/prompt/code promise
    const preview = stderr.read();
    assert.match(preview, /doctor\.json/);
    assert.match(preview, /脱敏命中/);
    assert.match(preview, /绝不包含数据库/);

    // Verify tar entries: exactly 6 regular files, no symlinks
    const tarList = execFileSync('/usr/bin/tar', ['-tzf', outPath], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean);
    assert.deepEqual(tarList.sort(), [...bundle.files].sort());

    const tarVerbose = execFileSync('/usr/bin/tar', ['-tvzf', outPath], { encoding: 'utf8' });
    for (const line of tarVerbose.trim().split('\n')) {
      assert.ok(!line.startsWith('l'), `Bundle must not contain symlinks: ${line}`);
    }

    // Extract and inspect all 6 files for ZERO sensitive leakage
    execFileSync('/usr/bin/tar', ['-xzf', outPath, '-C', extractDir]);
    const forbiddenSubstrings = [
      fakeBearer,
      fakeApiKey,
      fakeRunToken,
      fakeSaltValue,
      'codex-account-salt',
      fakeHome,
      'alice-dev',
      'bob-dev',
      'wt-secret-99',
      'utun9-corp-secret',
      'PrivateLauncher.app',
      'private-tz-file',
      'SecretShots',
      'PrivatePics',
      'RelaySecret',
      'agy-private',
      'original-claude-secret.json',
      'SQLITE_SECRET_PROMPT_DATA_DO_NOT_LEAK',
      'SECRET_BLOB_PAYLOAD',
      'SECRET_USER_SOURCE_CODE',
      'SECRET_PROMPT'
    ];

    for (const file of bundle.files) {
      const content = readFileSync(join(extractDir, file), 'utf8');
      for (const secret of forbiddenSubstrings) {
        assert.ok(!content.includes(secret), `Leaked "${secret}" in ${file}`);
      }
    }

    // Detailed structural checks on extracted files
    const settingsRedacted = JSON.parse(readFileSync(join(extractDir, 'settings.redacted.json'), 'utf8'));
    assert.deepEqual(settingsRedacted.global.visionFolders, { count: 2 });
    assert.deepEqual(settingsRedacted.global.relayFolders, { count: 1 });
    assert.equal(settingsRedacted.platforms.agy.bin, '<CUSTOM_PATH>');
    assert.deepEqual(settingsRedacted.platforms['gemini-desktop'].launchGuards.launcherAppPath, {
      configured: true,
      exists: false
    });
    assert.deepEqual(settingsRedacted.platforms['gemini-desktop'].launchGuards.timezoneFile, {
      configured: true,
      exists: true
    });
    assert.equal(settingsRedacted.platforms['gemini-desktop'].launchGuards.requireTunPrefix, '<TUN_PREFIX>');
    assert.equal(settingsRedacted.apiKey, '[REDACTED]');

    const universalRedacted = JSON.parse(readFileSync(join(extractDir, 'universal-install.redacted.json'), 'utf8'));
    assert.equal(universalRedacted.label, 'local.agy-subagents');
    assert.deepEqual(universalRedacted.clients, ['claude', 'codex']);
    assert.equal(universalRedacted.managedFiles.total, 2);
    assert.equal(universalRedacted.managedFiles.editedCount, 1);

    const tailLines = readFileSync(join(extractDir, 'daemon.tail.log'), 'utf8').trim().split('\n');
    assert.equal(tailLines.length, 200);
    assert.equal(tailLines[0], 'line-31 ok');
    assert.match(tailLines.at(-1), /\[REDACTED\]/);

    const systemJson = JSON.parse(readFileSync(join(extractDir, 'system.json'), 'utf8'));
    assert.deepEqual(systemJson.launchctl, { state: 'running', pid: 4242, runs: 7, lastExitCode: 0 });

    // Direct sanitizeForBundle unit check
    const sanitized = sanitizeForBundle(
      { p: '/Users/charlie-dev/proj/worktrees/wt-42/file.js', t: `Bearer ${fakeBearer}` },
      { home: '/Users/charlie-dev' }
    );
    assert.equal(sanitized.p, '<HOME>/proj/<WORKTREE>/file.js');
    assert.equal(sanitized.t, 'Bearer [REDACTED]');

    // Also test CLI `doctor --bundle <path> --json` keeps stdout strictly single JSON
    const dBundleCli = makeDeps({
      manage: async () => ({ platform: 'darwin', platformSupported: true, checks: [], problems: [], warnings: [] }),
      pluginRoot,
      dataPaths: {
        root: dataRoot,
        stateDir,
        runtimeDir,
        settingsJson: join(stateDir, 'settings.json')
      },
      home: fakeHome,
      execLaunchctl: () => 'state = waiting\n'
    });
    const outPath2 = join(workDir, 'cli-diag.tar.gz');
    const rCliBundle = await runCli(['doctor', '--bundle', outPath2, '--json'], dBundleCli);
    assert.equal(rCliBundle.exitCode, 0);
    const cliJson = JSON.parse(dBundleCli.stdout.read());
    assert.equal(cliJson.bundle.path, outPath2);
    assert.equal(cliJson.bundle.mode, '0600');
    assert.match(dBundleCli.stderr.read(), /tensa doctor --bundle/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Stage 3 Slice 3 regressions: io.tensa.daemon default label, separate CLI cache, home/geminiHost forwarding, depth>16 redaction', async () => {
  const captured = [];
  const d = makeDeps({
    manage: async (args, opts) => { captured.push({ fn: 'manage', args, opts }); return { installed: true }; },
    checkForUpdates: async opts => { captured.push({ fn: 'checkForUpdates', opts }); return { ok: true, updateAvailable: false }; },
    upgradeRelease: async opts => { captured.push({ fn: 'upgradeRelease', opts }); return { ok: true, version: '1.1.0' }; },
    rollbackRelease: async opts => { captured.push({ fn: 'rollbackRelease', opts }); return { ok: true, version: '1.0.0' }; }
  });
  await runCli(['install', '--service-only', '--dry-run'], d);
  assert.equal(captured.at(-1).opts.label, 'io.tensa.daemon');
  assert.deepEqual(captured.at(-1).args, ['--install', '--service-only']);

  await runCli(['update-check'], d);
  assert.match(captured.at(-1).opts.cachePath, /cli-update-check\.json$/);

  await runCli(['upgrade', '--version', '1.1.0', '--gemini-host'], d);
  assert.equal(captured.at(-1).opts.geminiHost, true);
  assert.equal(captured.at(-1).opts.home, d.home);

  await runCli(['rollback', '--to', '1.0.0', '--gemini-host'], d);
  assert.equal(captured.at(-1).opts.geminiHost, true);
  assert.equal(captured.at(-1).opts.home, d.home);

  // Depth > 16 returns [REDACTED:MAX_DEPTH] and email/generic token scrubbed
  let deep = { leak: 'sk-1234567890abcdef123456' };
  for (let i = 0; i < 18; i++) deep = { nested: deep };
  const deepSanitized = sanitizeForBundle(deep, { home: '/Users/alice' });
  assert.doesNotMatch(JSON.stringify(deepSanitized), /sk-1234567890/);
  assert.match(JSON.stringify(deepSanitized), /\[REDACTED:MAX_DEPTH\]/);

  const logSanitized = sanitizeForBundle('user=alice@example.com token=gh_secret_value_12345', { home: '/Users/alice' });
  assert.doesNotMatch(logSanitized, /alice@example\.com/);
  assert.doesNotMatch(logSanitized, /gh_secret_value_12345/);
  assert.match(logSanitized, /\[REDACTED_EMAIL\]/);
  assert.match(logSanitized, /\[REDACTED\]/);

  // doctorReport.paths.geminiLauncher must be redacted in doctor.json
  const launcherWork = mkdtempSync(join(tmpdir(), 'tensa-launcher-redact-'));
  try {
    const outPath = join(launcherWork, 'diag.tar.gz');
    createDoctorBundle({
      outputPath: outPath,
      doctorReport: { paths: { geminiLauncher: '/Users/alice/Applications/CustomLauncher/MyPrivateGemini.app' } },
      pluginRoot: ROOT,
      dataPaths: {
        root: join(launcherWork, 'data'),
        stateDir: join(launcherWork, 'data', 'state'),
        runtimeDir: join(launcherWork, 'data', 'runtime'),
        settingsJson: join(launcherWork, 'data', 'state', 'settings.json')
      },
      home: '/Users/alice',
      execLaunchctl: () => '',
      stderr: { write() {} }
    });
    const ex = join(launcherWork, 'ex');
    mkdirSync(ex, { recursive: true });
    execFileSync('/usr/bin/tar', ['-xzf', outPath, '-C', ex]);
    const docTxt = readFileSync(join(ex, 'doctor.json'), 'utf8');
    assert.ok(!docTxt.includes('MyPrivateGemini.app'));
    assert.ok(docTxt.includes('<CUSTOM_LAUNCHER>'));
  } finally {
    rmSync(launcherWork, { recursive: true, force: true });
  }

  // Invoking bin/tensa.mjs via a symlink (like ~/.local/bin/tensa) must execute main entry
  const linkDir = mkdtempSync(join(tmpdir(), 'tensa-cli-link-'));
  try {
    const linkPath = join(linkDir, 'tensa');
    symlinkSync(join(ROOT, 'bin', 'tensa.mjs'), linkPath);
    const out = execFileSync(linkPath, ['--version', '--json'], { encoding: 'utf8', timeout: 5000 });
    const parsed = JSON.parse(out);
    assert.equal(parsed.version, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
  } finally {
    rmSync(linkDir, { recursive: true, force: true });
  }
});
