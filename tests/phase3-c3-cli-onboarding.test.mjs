import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync as spawnSyncRaw } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runCli } from '../bin/tensa.mjs';
import { manage, parseClientConfig } from '../src/cli/manager.mjs';
import { CliError, formatCliError } from '../src/cli/errors.mjs';
import { formatDoctorResult } from '../src/cli/format.mjs';
import { swapVersionSymlinksAtomic, recoverPendingTransaction, rollbackSymlinks, removeStagingDir } from '../src/cli/transaction.mjs';
import { inspectPluginOwnership, mergeClaudeHooks, validateIntegrations } from '../src/cli/integrations.mjs';
import { rollbackRelease, upgradeRelease } from '../src/cli/updater.mjs';
import { getDataPaths, getTensaHomeDir } from '../src/shared/constants.mjs';
import { detectToolBin } from '../src/shared/executable.mjs';
import { createUstarTarGz } from '../src/shared/ustar.mjs';

const root = resolve(import.meta.dirname, '..');
function spawnSync(command, args, options) {
  const result = spawnSyncRaw(command, args, {
    timeout: command === '/bin/sh' ? 60_000 : 30_000,
    killSignal: 'SIGKILL',
    ...options
  });
  if (result.error) {
    throw new Error(`Subprocess failed: ${command} ${args.join(' ')}\n${result.error.message}\n${result.stderr ?? ''}`, { cause: result.error });
  }
  return result;
}
const read = path => readFileSync(path, 'utf8');
const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { mode: 0o700 });
};
const missing = path => assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, path);
const stream = () => ({ text: '', write(s) { this.text += s; } });

function payload(version) {
  const entries = [
    { name: 'package.json', data: JSON.stringify({ name: 'tensa', version }) },
    { name: 'dist/build-manifest.json', data: JSON.stringify({
      version, buildId: 'deadbeef', bridgeProtocol: 1, hostsysAbi: 1, minSchemaVersion: 8
    }) },
    { name: 'bin/tensa.mjs', executable: true, data: `#!/usr/bin/env node
if (process.argv[2] === 'install') {
  console.log('setup=' + process.argv.slice(2).join(' '));
  process.exitCode = Number(process.env.SETUP_EXIT || 0);
}
else console.log(JSON.stringify({ version: '${version}', buildId: 'deadbeef' }));
` },
    ...['scripts/universal.mjs', 'dist/mcp-server.mjs', 'dist/db-worker.mjs', 'dist/mac-agent-bridge.mjs',
      'sidecars/core/main.mjs', 'dist/claude-hook.mjs', 'dist/tensa-launcher', 'skills/universal.md',
      'assets/Tensa.icns'].map(name => ({ name, data: '// fixture\n', executable: true }))
  ];
  return entries;
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'tensa-c3-'));
  t.after(() => removeStagingDir(home));
  const paths = getDataPaths(join(home, 'data'), { home });
  const pluginRoot = join(home, 'plugin');
  for (const { name, data } of payload('1.2.0')) put(join(pluginRoot, name), data);
  put(join(pluginRoot, 'dist/peercred.node'), 'fixture');
  const settings = join(home, '.claude/settings.json');
  const link = join(home, '.gemini/config/plugins/tensa');
  const state = join(paths.stateDir, 'install-integrations-v1.json');
  const manifest = join(paths.stateDir, 'universal-install.json');
  const env = { PATH: '', HOME: home, TENSA_DATA_DIR: paths.root };
  let loaded = false;
  const options = {
    home, paths, env, platform: 'darwin', pluginRoot, probeAbi: () => 1,
    systemApplications: join(home, 'system-apps'),
    detectBin: (name, opts) => detectToolBin(name, { ...opts, system: [], execPath: '',
      path: opts.path.split(':').filter(dir => dir.startsWith(home + '/')).join(':') }),
    ctl(action) {
      if (action === 'print' && !loaded) throw Error('inactive');
      if (action === 'bootstrap') loaded = true;
      if (action === 'bootout') loaded = false;
      return 'sleeping';
    }
  };
  const deps = { home, env, platform: 'darwin', pluginRoot, dataPaths: paths, execLaunchctl: options.ctl,
    manage: (args, { dryRun }) => manage(args, { ...options, dryRun }) };
  async function cli(...args) {
    const stdout = stream(), stderr = stream();
    const { exitCode } = await runCli([...args, '--json'], { ...deps, stdout, stderr });
    assert.equal(stdout.text.trim().split('\n').length, 1);
    return { exitCode, data: JSON.parse(stdout.text), stderr: stderr.text };
  }
  return { home, paths, settings, link, state, manifest, options, deps, cli, pluginRoot };
}

test('wait routes through the executable with help, invalid arguments and an offline daemon', t => {
  const { options } = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [join(root, 'bin/tensa.mjs'), 'wait', ...args],
    { env: options.env, encoding: 'utf8' });
  assert.match(run('--help').stdout, /tensa wait/);
  assert.equal(run('--mode', 'none', '--json').status, 2);
  const offline = run('run_1', '--watch', '--json');
  assert.equal(offline.status, 4, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).reason, 'daemon-unavailable');
});

test('Claude hook supports dry-run, Stop opt-in, status, idempotence and exact restoration', async t => {
  const { cli, settings, state } = fixture(t);
  const original = '{"other":1, "hooks":{"UserPromptSubmit":[{"hooks":[{"command":"keep"}]}],"Stop":[]}}';
  put(settings, original);
  const hook = (action, ...args) => cli('hook', action, '--claude', ...args);
  assert.equal((await hook('install', '--dry-run')).data.dryRun, true);
  missing(state);
  assert.equal(read(settings), original);
  assert.equal((await hook('install', '--stop-hook')).exitCode, 0);
  const { hooks, other } = JSON.parse(read(settings));
  assert.equal(other, 1);
  assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, 'keep');
  assert.match(hooks.UserPromptSubmit[1].hooks[0].command, /dist\/claude-hook.mjs/);
  assert.equal(hooks.Stop[0].hooks[0].timeout, 2);
  assert.match(hooks.Stop[0].hooks[0].command, /TENSA_CLAUDE_STOP_BLOCK=1/);
  assert.deepEqual((await hook('install', '--stop-hook')).data.changes, []);
  assert.equal((await hook('status')).data.stopHook, true);
  await hook('uninstall');
  assert.equal(read(settings), original);
  missing(state);
  assert.equal((await hook('status')).data.enabled, false);
  await hook('install');
  const edited = JSON.parse(read(settings));
  edited.hooks.UserPromptSubmit.at(-1).hooks.push({ command: 'later' });
  put(settings, JSON.stringify(edited));
  await cli('uninstall');
  assert.deepEqual(JSON.parse(read(settings)).hooks.UserPromptSubmit.at(-1).hooks, [{ command: 'later' }]);
});

test('first install and empty --auto return 64 without writes, conflicts return 2', async t => {
  const { cli, home } = fixture(t);
  const before = readdirSync(home);
  for (const args of [[], ['--auto']]) {
    const result = await cli('install', ...args);
    assert.equal(result.exitCode, 64);
    assert.equal(result.data.selectionRequired, true);
    assert.equal(result.data.recommendedCommands[0], 'tensa install --auto');
  }
  for (const flag of ['--service-only', '--claude', '--antigravity'])
    assert.equal((await cli('install', '--auto', flag)).exitCode, 2);
  assert.deepEqual(readdirSync(home), before);
});

function clients(home) {
  mkdirSync(join(home, 'Applications/Antigravity.app'), { recursive: true });
  put(join(home, '.claude/local/claude'), '#!/bin/sh\n');
  put(join(home, '.asdf/shims/codex'), '#!/bin/sh\n');
}

test('auto detects three clients, keeps legacy manifest separate and enables hooks only on request', async t => {
  const { home, cli, link, settings, manifest, state, pluginRoot } = fixture(t);
  clients(home);
  const result = await cli('install', '--auto');
  assert.deepEqual(result.data.clients, ['claude','codex','antigravity']);
  assert.deepEqual(JSON.parse(read(manifest)).clients, ['claude','codex']);
  assert.equal(JSON.parse(read(state)).antigravity.ownership, 'created');
  assert.equal(readlinkSync(link), pluginRoot);
  missing(settings);
  assert.deepEqual((await cli('install', '--auto')).data.changes, []);
  await cli('install', '--auto', '--claude-hook');
  assert.ok(JSON.parse(read(settings)).hooks.UserPromptSubmit);
  assert.deepEqual((await cli('install', '--auto', '--claude-hook')).data.changes, []);
  const doctor = (await cli('doctor')).data;
  assert.ok(doctor.configs.antigravity.registered && doctor.configs.claudeHook.registered);
  await cli('install', '--auto', '--no-claude-hook');
  missing(settings);
  await cli('uninstall');
  missing(link);
  missing(state);
});

test('Antigravity alone installs launcher without skills, preserves borrowed links and refuses conflicts', async t => {
  const { home, cli, link, state, pluginRoot } = fixture(t);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(pluginRoot, link);
  const install = () => cli('install', '--antigravity', '--force');
  assert.equal((await install()).exitCode, 0);
  assert.equal(JSON.parse(read(state)).antigravity.ownership, 'borrowed');
  assert.ok(existsSync(join(home, 'Applications/Tensa.app/Contents/Info.plist')));
  for (const dir of ['.claude','.agents']) missing(join(home, dir, 'skills/tensa/SKILL.md'));
  await cli('uninstall');
  assert.equal(readlinkSync(link), pluginRoot);
  rmSync(link);
  mkdirSync(link);
  for (const git of [false, true]) {
    if (git) mkdirSync(join(link, '.git'));
    assert.equal((await install()).data.code, 'plugin-conflict');
    assert.ok(statSync(link).isDirectory());
  }
  rmSync(link, { recursive: true });
  symlinkSync(home, link);
  assert.equal((await install()).data.code, 'plugin-conflict');
  assert.equal(readlinkSync(link), home);
});

test('release routes exclude external targets even when forced', async t => {
  const { home, link, deps, cli } = fixture(t);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(home, link);
  const calls = [];
  deps.upgradeRelease = deps.rollbackRelease = opts => { calls.push(opts); return { ok: true }; };
  await cli('upgrade', '--force', '--version', 'latest');
  await cli('rollback');
  assert.equal(calls.length, 2);
  for (const call of calls) assert.equal(call.pluginLinkPath, undefined);
});

test('invalid JSON reports only coordinates, force backs up exact bytes and excludes unselected clients', async t => {
  const { home, cli } = fixture(t);
  assert.deepEqual(parseClientConfig('\uFEFF \n  '), {});
  assert.deepEqual(parseClientConfig('\uFEFF {"ok":true} '), { ok: true });
  const config = join(home, '.claude.json');
  const desktop = join(home, 'Library/Application Support/Claude/claude_desktop_config.json');
  // A replacement character would make this valid JSON and silently lose bytes.
  const damaged = Buffer.concat([Buffer.from('{\n"private-value": "'), Buffer.from([255]), Buffer.from('"}')]);
  put(config, damaged);
  put(desktop, 'broken');
  const failed = await cli('install', '--claude');
  assert.equal(failed.data.code, 'config-json-invalid');
  assert.equal(failed.data.line, 2);
  assert.ok(failed.data.column > 1);
  assert.doesNotMatch(JSON.stringify(failed), /private-value|\bat .*\.mjs:/);
  assert.match(failed.data.error, /tensa install --claude --force/);
  assert.deepEqual(readFileSync(config), damaged);
  const fixed = await cli('install', '--claude', '--force');
  const [{ backupPath }] = fixed.data.repairedConfigs;
  assert.match(backupPath, /\.claude\.json\.corrupted\.\d+-[a-f0-9]{8}\.bak$/);
  assert.equal(statSync(backupPath).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(backupPath), damaged);
  assert.ok(JSON.parse(read(config)).mcpServers.tensa);
  assert.equal(read(desktop), 'broken');
  assert.equal((await cli('uninstall')).exitCode, 0);
  missing(config);
  assert.deepEqual(readFileSync(backupPath), damaged);
  symlinkSync(desktop, config);
  assert.equal((await cli('install', '--claude', '--force')).exitCode, 1);
  assert.equal(read(desktop), 'broken');
});

test('doctor prints all diagnostic groups and plain badges for NO_COLOR and redirected output', () => {
  const report = { source: 'managed', registrationRoot: '/tmp/home/current', paths: { claude: '/bin/claude', Antigravity: 'app' },
    configs: { antigravity: { registered: true } }, runtime: { unreachable: true },
    macAgentHost: { hostMode: 'auto', endpoint: 'present', deployed: true, probe: { status: 'passive' } },
    nativeHelper: { ok: false, reason: 'missing' }, checks: [{ id: 'service-health', required: true, status: 'fail' }] };
  for (const opts of [{ isTTY: true, env: { NO_COLOR: '1' } }, { isTTY: false }]) {
    const text = formatDoctorResult(report, { home: '/tmp/home', ...opts });
    for (const part of ['安装模式', '~/current', '/bin/claude', 'codex', 'agy', 'Antigravity', 'antigravity', 'claudeHook',
      'macAgentHost', 'mode=auto', 'endpoint=present', 'bridge=', 'probe=passive', 'nativeHelper', 'missing',
      'sidecar', 'nativePanel', 'nativeWake', '[UNREACHABLE]', '检查项', 'tensa install --auto']) assert.ok(text.includes(part), part);
    assert.doesNotMatch(text, /\x1b/);
  }
});

test('CLI errors hide stack by default and print redacted frames only to debug stderr', t => {
  const { options } = fixture(t);
  const stderr = stream();
  const err = new CliError('EACCES', 'private');
  assert.match(formatCliError(err, { stderr, env: {} }), /权限/);
  assert.equal(stderr.text, '');
  formatCliError(err, { stderr, debug: true });
  assert.match(stderr.text, /\bat /);
  assert.doesNotMatch(stderr.text, /private|file:\/\//);
  // Reject before the command dispatcher enters its local try/catch.
  const preload = "process.on('newListener', name => { if (name === 'SIGINT') throw Error('fixture failure') })";
  for (const debug of ['0','1']) {
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
      join(root, 'bin/tensa.mjs'), 'wait', 'run_1', '--json'],
      { env: { ...options.env, TENSA_DEBUG: debug }, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).error, 'fixture failure');
    if (debug === '1') assert.match(result.stderr, /\bat /);
    else assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stderr, /file:\/\/|newListener/);
  }
});

function archive(home, version, hook = true) {
  const entries = payload(version).filter(item => hook || item.name !== 'dist/claude-hook.mjs')
    .map(item => hook === 'wakes' && item.name === 'dist/claude-hook.mjs' ? { ...item, data: '// TENSA_CLAUDE_REWAKE' } : item);
  if (hook === 'codex') entries.push({ name: 'dist/codex-hook.mjs', data: '// fixture' });
  if (process.platform === 'darwin') entries.push({ name: 'dist/peercred.node', executable: true,
    data: readFileSync(join(root, 'dist/peercred.node')) });
  const bytes = createUstarTarGz(entries);
  const path = join(home, version + '.tar.gz');
  put(path, bytes);
  return ['--from', path, '--sha256', createHash('sha256').update(bytes).digest('hex')];
}

test('install.sh accepts explicit setup only after verification and rejects conflicting switches', t => {
  const { home } = fixture(t);
  const run = (...args) => spawnSync('/bin/sh', [join(root, 'install.sh'), ...args], {
    env: { HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin' }, encoding: 'utf8'
  });
  assert.equal(run('--auto', '--skip-setup').status, 2);
  if (process.platform !== 'darwin') return assert.equal(run('--auto').status, 69);
  const [, path, , sha] = archive(home, '1.2.0');
  const result = run('--tarball', path, '--sha256', sha, '--auto');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /setup=install --auto/);
});

test('clean HOME auto → doctor → real version upgrade → rollback → uninstall preserves third-party bytes', async t => {
  const { home, options, deps, cli, link, settings, manifest, state, paths } = fixture(t);
  const current = join(getTensaHomeDir(home), 'current');
  const first = archive(home, '1.2.0');
  const second = archive(home, '1.2.1');
  const release = { home, dataDir: paths.root, probeNativeAx: false };
  await upgradeRelease({ ...release, fromTarball: first[1], expectedSha256: first[3], applyServiceUpgrade: async () => true });
  options.pluginRoot = deps.pluginRoot = current;
  release.applyServiceUpgrade = () => manage(['--upgrade'], options);
  deps.upgradeRelease = args => upgradeRelease({ ...args, ...release });
  deps.rollbackRelease = args => rollbackRelease({ ...args, ...release });
  clients(home);
  const originals = new Map([
    [join(home, '.claude.json'), '\uFEFF { "other": true }\n'],
    [join(home, '.codex/config.toml'), '# keep\n[other]\nx = true\n'],
    [settings, '{"hooks":{},"other": 2}']
  ]);
  for (const [path, bytes] of originals) put(path, bytes);
  const installed = await cli('install', '--auto', '--claude-hook');
  assert.equal(installed.exitCode, 0, installed.data.error);
  assert.equal(readlinkSync(link), current);
  assert.deepEqual((await cli('doctor')).data.modified, []);
  const up = await cli('upgrade', ...second);
  assert.equal(up.exitCode, 0, up.data.error);
  assert.match(readlinkSync(current), /versions\/1\.2\.1$/);
  const back = await cli('rollback');
  assert.equal(back.exitCode, 0, back.data.error);
  assert.match(readlinkSync(current), /versions\/1\.2\.0$/);
  assert.equal(readlinkSync(link), current);
  const owned = Object.keys(JSON.parse(read(manifest)).files);
  const removed = await cli('uninstall');
  assert.equal(removed.exitCode, 0, removed.data.error);
  for (const path of [link, state, manifest, join(home, '.local/bin/tensa'), join(home, 'Applications/Tensa.app'), ...owned])
    if (!originals.has(path)) missing(path);
  for (const [path, bytes] of originals) assert.equal(read(path), bytes);
});

test('bootstrap failure rolls back hooks, plugin and repaired config without losing original bytes', async t => {
  const { home, settings, state, link, manifest, options, cli } = fixture(t);
  const config = join(home, '.claude.json');
  const damaged = Buffer.from([123, 10, 255, 125]);
  put(config, damaged);
  put(settings, '{"keep":1}');
  options.ctl = () => { throw Error('bootstrap failed'); };
  const result = await cli('install', '--claude', '--antigravity', '--claude-stop-hook', '--force');
  assert.equal(result.exitCode, 1);
  assert.equal(result.data.rollback.restored, true);
  assert.deepEqual(readFileSync(config), damaged);
  assert.equal(read(settings), '{"keep":1}');
  for (const path of [state, link, manifest]) missing(path);
});

test('a changed plugin target is preserved at activation and uninstall', async t => {
  const { home, cli, link, paths } = fixture(t);
  assert.equal((await cli('install', '--antigravity')).exitCode, 0);
  rmSync(link);
  symlinkSync(home, link);
  const [, fromTarball, , expectedSha256] = archive(home, '1.2.1');
  await assert.rejects(upgradeRelease({
    home, dataDir: paths.root, fromTarball, expectedSha256, pluginLinkPath: link,
    force: true, applyServiceUpgrade: assert.fail
  }), { code: 'plugin-conflict' });
  assert.equal(readlinkSync(link), home);
  assert.equal((await cli('uninstall')).exitCode, 0);
  assert.equal(readlinkSync(link), home);
});

for (const pinned of [false, true]) test('legacy delegation preserves ' + (pinned ? 'a pinned version' : 'an external plugin'), t => {
  const { home, link, pluginRoot } = fixture(t);
  const base = getTensaHomeDir(home);
  const old = join(base, 'versions/1.1.1');
  put(join(old, 'bin/tensa.mjs'), 'process.exit(42)');
  symlinkSync(old, join(base, 'current'));
  put(join(home, 'Library/LaunchAgents/io.tensa.daemon.plist'), 'fixture');
  mkdirSync(dirname(link), { recursive: true });
  const target = pinned ? join(base, 'versions/1.0.0') : pluginRoot;
  put(join(target, 'mine'), 'keep');
  symlinkSync(target, link);
  const ino = lstatSync(link).ino, targetIno = statSync(target).ino;
  const result = spawnSync('/bin/sh', [join(root, 'install.sh'), '--tarball', ...archive(home, '1.2.0').slice(1)], {
    env: { HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin' }, encoding: 'utf8'
  });
  if (process.platform === 'darwin') {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /已保留 Antigravity 外部软链/);
  } else assert.equal(result.status, 69);
  assert.equal(readlinkSync(link), target);
  assert.equal(lstatSync(link).ino, ino);
  assert.equal(statSync(target).ino, targetIno);
  assert.equal(read(join(target, 'mine')), 'keep');
});

test('missing plugin identity preserves a recreated current link even on forced uninstall', async t => {
  for (const flags of [[], ['--force']]) {
    for (const fields of [['dev'], ['ino'], ['dev', 'ino']]) {
      const f = fixture(t);
      const { currentDir } = await releases(f).upgrade('1.2.0');
      f.options.pluginRoot = f.deps.pluginRoot = currentDir;
      assert.equal((await f.cli('install', '--antigravity')).exitCode, 0);
      const state = JSON.parse(read(f.state));
      assert.equal(state.antigravity.ownership, 'created');
      for (const key of fields) delete state.antigravity[key];
      put(f.state, JSON.stringify(state));
      rmSync(f.link);
      symlinkSync(currentDir, f.link);
      const ino = lstatSync(f.link).ino;
      assert.equal(inspectPluginOwnership(f.link, getTensaHomeDir(f.home), currentDir, state.antigravity).ownership, 'borrowed');
      assert.equal((await f.cli('uninstall', ...flags)).exitCode, 0);
      assert.equal(lstatSync(f.link).ino, ino);
      assert.equal(readlinkSync(f.link), currentDir);
    }
  }
});

test('plugin rollback and crash recovery reject replacement links and directories', t => {
  const { home, link } = fixture(t);
  const tensaHome = getTensaHomeDir(home);
  const targetVersionDir = join(tensaHome, 'versions/1.2.0');
  mkdirSync(targetVersionDir, { recursive: true });
  for (const replacement of ['external', 'same-target', 'directory']) {
    const tx = swapVersionSymlinksAtomic({ tensaHome, targetVersionDir, version: '1.2.0', pluginLinkPath: link });
    const journal = JSON.parse(read(join(tensaHome, 'transaction.json')));
    assert.equal(journal.pluginCreated, true);
    assert.equal(journal.pluginDev, lstatSync(link).dev);
    assert.equal(journal.pluginIno, lstatSync(link).ino);
    fs.renameSync(link, link + '.' + replacement);
    if (replacement === 'directory') mkdirSync(link);
    else symlinkSync(replacement === 'external' ? home : journal.expectedPlugin, link);
    const ino = lstatSync(link).ino;
    assert.throws(() => replacement === 'external' ? rollbackSymlinks({ tensaHome, tx }) :
      recoverPendingTransaction(tensaHome), { code: 'plugin-conflict' });
    assert.equal(lstatSync(link).ino, ino);
    missing(join(tensaHome, 'current'));
    rmSync(link, { recursive: true });
  }
});

function releases(f) {
  const options = { home: f.home, dataDir: f.paths.root, probeNativeAx: false, applyServiceUpgrade: () => true };
  async function upgrade(version, hook = true, overrides = {}) {
    const [, fromTarball, , expectedSha256] = archive(f.home, version, hook);
    return upgradeRelease({ ...options, fromTarball, expectedSha256, ...overrides });
  }
  return { options, upgrade };
}

test('three upgrades preserve borrowed version, skip unknown and git directories, and prune valid releases', async t => {
  const f = fixture(t);
  const { link, home, cli, state } = f;
  const { upgrade } = releases(f);
  const { currentDir, targetVersionDir } = await upgrade('1.2.0');
  const versions = dirname(targetVersionDir);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(targetVersionDir, link);
  assert.equal(inspectPluginOwnership(link, getTensaHomeDir(home)).ownership, 'borrowed');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  assert.equal((await cli('install', '--antigravity')).exitCode, 0);
  assert.equal(JSON.parse(read(state)).antigravity.ownership, 'borrowed');
  put(join(versions, '1.0.0/.tensa-release.json'), '{}');
  put(join(versions, '1.0.1/.git'), 'gitdir: external');
  put(join(versions, '1.0.2/mine'), 'keep');
  const legacy = { sha256: 'a'.repeat(64), minSchemaVersion: 8 };
  put(join(versions, '1.0.3/.tensa-release.json'), JSON.stringify(legacy));
  put(join(versions, '1.0.4/.tensa-release.json'), JSON.stringify({ ...legacy, treeSha256: 'b'.repeat(64) }));
  mkdirSync(join(versions, '1.0.5/.git'), { recursive: true });
  put(join(versions, '1.0.5/.tensa-release.json'), JSON.stringify(legacy));
  put(join(versions, '1.0.6/.tensa-release.json'), JSON.stringify(legacy));
  put(join(versions, '1.0.6/user-note.txt'), 'keep-me');
  for (const version of ['1.2.1', '1.2.2', '1.2.3']) {
    const result = await upgrade(version);
    assert.ok(existsSync(join(link, 'package.json')));
    assert.equal(readlinkSync(link), targetVersionDir);
    assert.equal(result.warnings.length, 6);
  }
  missing(join(versions, '1.2.1'));
  missing(join(versions, '1.0.3'));
  for (const name of ['1.0.0', '1.0.1', '1.0.2', '1.0.4', '1.0.5', '1.0.6']) assert.ok(existsSync(join(versions, name)));
  assert.equal(read(join(versions, '1.0.6/user-note.txt')), 'keep-me');
});

test('real downgrade and rollback suspend and restore Stop and prompt hooks, including failed activation', async t => {
  const f = fixture(t);
  const { cli, settings, state } = f;
  const { options, upgrade } = releases(f);
  await upgrade('1.1.1', false);
  const { currentDir } = await upgrade('1.2.0');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  put(settings, '{"keep":42}');
  assert.equal((await cli('hook', 'install', '--claude', '--stop-hook')).exitCode, 0);
  const active = read(settings), originalState = read(state);
  const suspended = () => {
    assert.deepEqual(JSON.parse(read(settings)), { keep: 42 });
    const hook = JSON.parse(read(state)).claudeHook;
    assert.ok(hook.suspendedForRollback && hook.stopHook);
  };
  await assert.rejects(rollbackRelease({ ...options, applyServiceUpgrade({ restoring }) {
    if (!restoring) { suspended(); throw Error('failed start'); }
    assert.equal(read(settings), active);
  } }), /failed start/);
  assert.equal(read(state), originalState);
  assert.equal((await rollbackRelease(options)).version, '1.1.1');
  suspended();
  await upgrade('1.2.0');
  assert.equal(read(settings), active);
  assert.equal(JSON.parse(read(state)).claudeHook.suspendedForRollback, undefined);
  await upgrade('1.1.1', false);
  suspended();
  await rollbackRelease(options);
  assert.equal(read(settings), active);
  await cli('hook', 'uninstall', '--claude');
  assert.equal(read(settings), '{"keep":42}');
});

test('the hook that wakes leaves with a downgrade, comes back with the upgrade and yields to the blocking one', async t => {
  const f = fixture(t);
  const { cli, settings, state } = f;
  const { options, upgrade } = releases(f);
  await upgrade('1.3.4');
  const { currentDir } = await upgrade('1.4.0', 'wakes');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  const original = '{"hooks":{"Stop":[{"hooks":[{"command":"mine"}]}]}}';
  put(settings, original);
  assert.equal((await cli('hook', 'install', '--claude')).data.wakes, true);
  const active = read(settings);
  assert.equal(JSON.parse(active).hooks.Stop[1].hooks[0].asyncRewake, true);
  assert.deepEqual((await cli('hook', 'install', '--claude')).data.changes, []);
  const stdout = stream();
  await runCli(['hook', 'status', '--claude'], { ...f.deps, stdout, stderr: stream() });
  assert.match(stdout.text, /已启用，子任务做完会自动叫醒主对话/);
  assert.equal((await rollbackRelease(options)).version, '1.3.4');
  assert.deepEqual(JSON.parse(read(settings)).hooks.Stop, [{ hooks: [{ command: 'mine' }] }]);
  assert.ok(JSON.parse(read(settings)).hooks.UserPromptSubmit, 'the hint works there too');
  assert.equal(JSON.parse(read(state)).claudeRewake, undefined);
  const resume = () => manage(['--upgrade'], f.options);
  await upgrade('1.4.0', 'wakes', { applyServiceUpgrade: async () => { await resume(); return true; } });
  assert.deepEqual(JSON.parse(read(settings)).hooks.Stop, JSON.parse(active).hooks.Stop);
  await rollbackRelease(options);
  await cli('hook', 'install', '--claude', '--stop-hook');
  // What 1.3.4 would leave behind: its own hook, and the note it does not know.
  put(state, JSON.stringify({ ...JSON.parse(read(state)), claudeRewakeSuspended: true }));
  await upgrade('1.4.0', 'wakes', { applyServiceUpgrade: async () => { await resume(); return true; } });
  const stops = JSON.parse(read(settings)).hooks.Stop.flatMap(group => group.hooks);
  assert.equal(stops.filter(hook => hook.asyncRewake).length, 0);
  assert.equal(stops.length, 2);
  await cli('hook', 'uninstall', '--claude');
  assert.deepEqual(JSON.parse(read(settings)), JSON.parse(original));
});

test('reordered prompt and Stop hooks survive suspension, resume and uninstall with user order intact', async t => {
  const f = fixture(t);
  const { cli, settings, state } = f;
  const { options, upgrade } = releases(f);
  await upgrade('1.1.1', false);
  const { currentDir } = await upgrade('1.2.0');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  assert.equal((await cli('hook', 'install', '--claude', '--stop-hook')).exitCode, 0);
  const doc = JSON.parse(read(settings));
  const user = { hooks: {} };
  for (const [event, groups] of Object.entries(doc.hooks)) {
    const items = groups[0].hooks;
    items.unshift({ type: 'command', command: 'first' });
    items.push({ type: 'command', command: 'last' });
    if (event === 'Stop') items.reverse();
    groups.unshift({ hooks: [{ type: 'command', command: 'other' }] });
    user.hooks[event] = [groups[0], { hooks: [items[0], items[2]] }];
  }
  const duplicate = structuredClone(doc);
  const stop = duplicate.hooks.Stop[1].hooks;
  stop.push(stop[1]);
  put(settings, JSON.stringify(duplicate));
  const original = read(state);
  assert.equal((await cli('hook', 'uninstall', '--claude')).data.code, 'file-conflict');
  await assert.rejects(rollbackRelease(options), { code: 'file-conflict' });
  assert.equal(read(state), original);
  assert.deepEqual(JSON.parse(read(settings)), duplicate);
  put(settings, JSON.stringify(doc));
  await rollbackRelease(options);
  assert.deepEqual(JSON.parse(read(settings)), user);
  await upgrade('1.2.0');
  const restored = JSON.parse(read(settings));
  for (const [event, groups] of Object.entries(restored.hooks)) {
    assert.deepEqual(groups.pop(), { hooks: [doc.hooks[event][1].hooks[1]] });
  }
  assert.deepEqual(restored, user);
  put(settings, JSON.stringify(doc));
  assert.equal((await cli('hook', 'uninstall', '--claude')).exitCode, 0);
  assert.deepEqual(JSON.parse(read(settings)), user);
  missing(state);
});

test('repair uses 0600 and detects raw byte, inode and symlink changes after backup fsync', async t => {
  for (const change of ['none', 'bytes', 'inode', 'symlink']) {
    const { home, cli } = fixture(t);
    const config = join(home, '.claude.json');
    const bytes = Buffer.from([123, 255]);
    put(config, bytes);
    fs.chmodSync(config, 0o400);
    const sync = fs.fsyncSync;
    let changed = false;
    fs.fsyncSync = fd => {
      sync(fd);
      if (changed || !fs.fstatSync(fd).isDirectory() || !readdirSync(home).some(n => n.endsWith('.bak'))) return;
      changed = true;
      if (change === 'bytes') {
        fs.chmodSync(config, 0o600);
        writeFileSync(config, Buffer.from([123, 254]));
      } else if (change !== 'none') {
        fs.renameSync(config, config + '.old');
        if (change === 'inode') put(config, bytes);
        else symlinkSync(config + '.old', config);
      }
    };
    syncBuiltinESMExports();
    try {
      const result = await cli('install', '--claude', '--force');
      assert.equal(result.exitCode, change === 'none' ? 0 : 1, JSON.stringify(result));
    } finally { fs.fsyncSync = sync; syncBuiltinESMExports(); }
    assert.ok(changed);
    const backup = join(home, readdirSync(home).find(n => n.endsWith('.bak')));
    assert.equal(statSync(backup).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(backup), bytes);
    if (change !== 'none') assert.deepEqual(readFileSync(config), change === 'bytes' ? Buffer.from([123, 254]) : bytes);
    if (change === 'symlink') assert.ok(lstatSync(config).isSymbolicLink());
  }
});

test('auto and incremental installs inherit resident host until explicit opt-out', async t => {
  const { home, cli, pluginRoot } = fixture(t);
  clients(home);
  const helper = join(pluginRoot, 'dist/gemini-native-driver');
  put(helper, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(helper, 0o755);
  const plist = join(home, 'Library/LaunchAgents/io.tensa.daemon.plist');
  for (const flag of ['--gemini-host', '--auto', '--claude', '--no-gemini-host']) {
    const result = await cli('install', flag);
    assert.equal(result.exitCode, 0, result.data.error);
    assert.equal(read(plist).includes('<key>KeepAlive</key><true/>'), flag !== '--no-gemini-host');
  }
});

test('JSON help is colorless on TTY and all hook actions require macOS', async t => {
  const { deps, options } = fixture(t);
  for (const args of [['help', '--json'], ['--json', 'help', 'install']]) {
    const stdout = stream();
    assert.equal((await runCli(args, { ...deps, stdout, isTTY: true })).exitCode, 0);
    assert.doesNotMatch(JSON.parse(stdout.text).help, /\x1b/);
  }
  for (const action of ['install', 'status', 'uninstall'])
    await assert.rejects(manage(['--hook-' + action], { ...options, platform: 'linux' }), { exitCode: 69 });
});

test('Doctor preserves unknown readiness and hides HOME and third-party command data', async t => {
  const { options, paths, home } = fixture(t);
  const owner = { pid: 1357, standalone: true, startUs: 10, webPort: 8080, ownerEpoch: 3 };
  put(paths.daemonJson, JSON.stringify(owner));
  put(join(home, '.claude.json'), JSON.stringify({ mcpServers: { tensa: { command: 'secret-command', args: ['secret-arg'] } } }));
  const node = join(home, 'gone/node'), server = join(home, 'gone/server.mjs');
  put(join(home, '.codex/config.toml'), '[mcp_servers.tensa]\ncommand = ' + JSON.stringify(node) +
    '\nargs = ' + JSON.stringify([server, 'secret-extra']) + '\n[mcp_servers.other]\ncommand = "/secret-other"');
  const report = await manage(['--doctor'], { ...options, ctl: () => 'pid = 1357', pidInfo: () => owner,
    fetchImpl: async () => Response.json({ ...owner, status: 'ok', isOwner: true, buildId: 'deadbeef',
      readiness: { sidecar: true, nativePanel: false } }) });
  assert.equal(report.runtime.nativeWake, null);
  report.missing = [join(home, 'missing')];
  report.warnings.push(join(home, 'warning'));
  const text = formatDoctorResult(report, { home });
  assert.match(text, /sidecar \[OK\].*nativePanel \[OFF\].*nativeWake \[UNKNOWN\]/);
  assert.ok(text.includes('~/missing') && text.includes('~/warning'));
  assert.ok(!text.includes(home));
  assert.ok(report.problems.some(p => p.includes(node)) && report.problems.some(p => p.includes(server)));
  assert.ok(text.includes('~/gone/node') && text.includes('~/gone/server.mjs'));
  assert.doesNotMatch(text + JSON.stringify(report.problems), /secret-command|secret-arg|secret-extra|secret-other/);
});

test('hook ownership preserves same-command groups, matcher groups and unrelated edits', () => {
  const command = 'example';
  const group = mergeClaudeHooks({}, { command }).settings.hooks.UserPromptSubmit[0];
  const doc = { hooks: { UserPromptSubmit: [group, { matcher: 'mine', ...group }, structuredClone(group)] } };
  const installed = mergeClaudeHooks(doc, { command });
  assert.equal(installed.state.instances.UserPromptSubmit.baseline, 2);
  installed.settings.other = true;
  const removed = mergeClaudeHooks(installed.settings, { prior: installed.state, remove: true });
  assert.deepEqual(removed.settings, { ...doc, other: true });
});

test('invalid integration recovery evidence never deletes settings', async t => {
  const { settings, state, cli } = fixture(t);
  put(settings, '{"mine":1}');
  await cli('hook', 'install', '--claude');
  const active = read(settings), original = read(state);
  for (const field of ['original', 'originalHash', 'enabled', 'stopHook', 'present', 'hadHooks']) {
    const manifest = JSON.parse(original);
    delete manifest.claudeHook[field];
    put(state, JSON.stringify(manifest));
    assert.equal((await cli('hook', 'uninstall', '--claude')).data.code, 'invalid-manifest');
    assert.equal(read(settings), active);
  }
});

test('service activation detects a user replacement even when the service reports success', async t => {
  const f = fixture(t);
  const { link, cli, home } = f;
  const { upgrade } = releases(f);
  const { currentDir, targetVersionDir } = await upgrade('1.2.0');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  assert.equal((await cli('install', '--antigravity')).exitCode, 0);
  const attempts = [];
  await assert.rejects(upgrade('1.2.1', true, { applyServiceUpgrade({ restoring }) {
    attempts.push(restoring);
    if (!restoring) {
      rmSync(link);
      symlinkSync(home, link);
    }
    return true;
  } }), { code: 'plugin-conflict' });
  assert.deepEqual(attempts, [false, true]);
  assert.equal(readlinkSync(link), home);
  assert.equal(readlinkSync(currentDir), targetVersionDir);
  missing(join(getTensaHomeDir(home), 'transaction.json'));
});

test('new manager resumes a suspended hook when a legacy CLI has already switched current', async t => {
  const f = fixture(t);
  const { cli, settings, state } = f;
  const { upgrade, options } = releases(f);
  await upgrade('1.1.1', false);
  const { currentDir, targetVersionDir } = await upgrade('1.2.0');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  assert.equal((await cli('install', '--claude', '--claude-stop-hook')).exitCode, 0);
  const original = read(settings);
  await rollbackRelease(options);
  assert.ok(JSON.parse(read(state)).claudeHook.suspendedForRollback);
  rmSync(currentDir);
  symlinkSync(targetVersionDir, currentDir);
  await manage(['--upgrade'], f.options);
  assert.equal(read(settings), original);
  assert.equal(JSON.parse(read(state)).claudeHook.suspendedForRollback, undefined);
});

test('both folded CLI reference tables list install switches and wait and hook commands', () => {
  for (const name of ['README.md', 'README.zh-CN.md']) {
    const details = read(join(root, name)).match(/<details>[\s\S]*?<\/details>/g).find(s => s.includes('| `install` |'));
    const install = details.split('\n').find(line => line.startsWith('| `install` |'));
    for (const flag of ['--auto', '--antigravity', '--claude-hook', '--no-claude-hook', '--claude-stop-hook', '--force'])
      assert.ok(install.includes('`' + flag + '`'), name + ' ' + flag);
    for (const command of ['wait', 'hook']) assert.ok(details.includes('| `' + command + '` |'));
  }
});

test('same-group duplicate user hooks preserve exact instance baseline across install and uninstall', () => {
  const command = "TENSA_MANAGED_HOOK=1 '/usr/bin/node' '/opt/tensa/dist/claude-hook.mjs'";
  const item = { type: 'command', command, timeout: 2 };
  const initial = { hooks: { UserPromptSubmit: [{ hooks: [item, item] }] } };
  const installed = mergeClaudeHooks(initial, { command });
  assert.equal(installed.state.instances.UserPromptSubmit.baseline, 2);
  const persisted = JSON.parse(JSON.stringify({ version: 1, claudeHook: installed.state }));
  assert.deepEqual(validateIntegrations(persisted).claudeHook.instances.UserPromptSubmit, { group: 1, baseline: 2 });
  const removed = mergeClaudeHooks(installed.settings, { prior: persisted.claudeHook, command, remove: true });
  assert.deepEqual(removed.settings, initial);
  assert.equal(removed.state, null);
});

test('an installation that lost its record can still be uninstalled', async t => {
  const { home, cli, link, manifest, state, options, paths } = fixture(t);
  clients(home);
  await cli('install', '--auto');
  const agents = join(home, 'Library/LaunchAgents');
  options.ctl('bootout');
  rmSync(manifest);
  rmSync(join(paths.stateDir, 'service.json'), { force: true });
  rmSync(agents, { recursive: true, force: true });
  for (const dir of ['.claude', '.codex']) rmSync(join(home, dir), { recursive: true, force: true });
  const result = await cli('uninstall');
  assert.equal(result.exitCode, 0, JSON.stringify(result.data));
  missing(link);
  missing(state);

});

test('install and doctor use LaunchAgent PATH, discard identity and show only changed apps', async t => {
  const { home, cli, deps, options, settings, pluginRoot } = fixture(t);
  clients(home);
  const shellBin = join(home, 'terminal');
  options.env.PATH = shellBin;
  options.env.TENSA_FIRST_SETUP = '1';
  options.env.CODEX_HOME = '/private/shell-only';
  put(join(shellBin, 'codex'), '#!/bin/sh\necho wrong > "$HOME/wrong"');
  put(join(home, '.asdf/shims/codex'), `#!/bin/sh
    [ -z "$CODEX_HOME" ] || exit 3
    echo "$PATH" > "$HOME/seen-path"
    echo "Not logged in" >&2; exit 1`);
  put(join(home, '.claude/local/claude'), `#!/bin/sh
    echo '{"loggedIn":true,"email":"discard@example.org","orgId":"discard-team"}'
    echo 'discard-stderr' >&2`);
  mkdirSync(join(home, 'Applications/Gemini.app'));
  const output = async (...args) => {
    const stdout = stream(), stderr = stream();
    const { exitCode } = await runCli(args, { ...deps, stdout, stderr });
    assert.equal(exitCode, 0, stderr.text);
    assert.doesNotMatch(stdout.text + stderr.text, /discard-|discard@/);
    return stdout.text;
  };
  const first = await output('install', '--auto');
  assert.doesNotMatch(first, /建议执行 export PATH/);
  delete options.env.TENSA_FIRST_SETUP;
  assert.match(first, /重开.*Claude Code.*Codex.*Antigravity/);
  assert.match(first, /系统设置.*隐私与安全性.*辅助功能.*node/);
  assert.match(first, /tensa hook install --claude/);
  assert.match(first, /下一步.*只读.*tensa open.*试跑/s);
  missing(settings);
  missing(join(home, 'wrong'));
  const plist = read(join(home, 'Library/LaunchAgents/io.tensa.daemon.plist'));
  assert.ok(plist.includes('<key>PATH</key><string>' + read(join(home, 'seen-path')).trim() + '</string>'));
  const again = await cli('install', '--auto');
  assert.deepEqual(again.data.restartApps, []);
  assert.equal(again.data.geminiAccessibility, false);
  const changed = await cli('install', '--claude-desktop');
  assert.deepEqual(changed.data.restartApps, ['claude-desktop']);
  const bundle = join(home, 'report.tar.gz');
  const doc = await cli('doctor', '--strict', '--bundle', bundle);
  assert.equal(doc.exitCode, 0, JSON.stringify(doc.data.problems));
  assert.deepEqual(doc.data.loginChecks, again.data.loginChecks);
  assert.equal(doc.data.loginChecks.claude.loggedIn, true);
  assert.equal(doc.data.loginChecks.codex.loggedIn, false);
  for (const text of [first, await output('doctor')]) {
    assert.match(text, /Claude.*已登录/);
    assert.match(text, /Codex.*未登录.*codex login/);
    assert.match(text, /Gemini.*没有找到登录记录/);
  }
  assert.doesNotMatch(JSON.stringify(doc) + gunzipSync(readFileSync(bundle)).toString(), /discard-|discard@/);
  put(join(pluginRoot, 'dist/gemini-native-driver'), '#!/bin/sh\nexit 0\n');
  const host = await cli('install', '--gemini-host');
  assert.equal(host.data.geminiAccessibility, true);
  assert.equal((await cli('install', '--gemini-host')).data.geminiAccessibility, false);
});

test('dry-run skips login, a shell-only executable is unknown to the service', async t => {
  const { home, cli, options } = fixture(t);
  options.env.PATH = join(home, 'terminal');
  put(join(home, 'terminal/claude'), '#!/bin/sh\necho called > "$HOME/called"');
  assert.equal((await cli('install', '--auto', '--dry-run')).data.loginChecks, undefined);
  const result = await cli('install', '--auto');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.data.loginChecks, { claude: { loggedIn: null } });
  missing(join(home, 'called'));
  const agent = join(home, 'Library/LaunchAgents/io.tensa.daemon.plist');
  const serviceBin = join(home, 'registered');
  put(join(serviceBin, 'claude'), `#!/bin/sh
    [ "$PATH" = "$HOME/registered" ] && echo '{"loggedIn":true}'`);
  put(agent, read(agent).replace(/<key>PATH<\/key><string>[^<]*/, '<key>PATH</key><string>' + serviceBin));
  assert.equal((await cli('doctor')).data.loginChecks.claude.loggedIn, true);
  missing(join(home, 'called'));
});

function onlineInstaller(t) {
  const { home } = fixture(t);
  const base = 'http://localhost:8765';
  const platform = 'darwin-' + process.arch;
  const file = 'tensa-v1.2.0-' + platform + '.tar.gz';
  const [, path, , sha256] = archive(home, '1.2.0');
  put(join(home, file), readFileSync(path));
  put(join(home, 'checksums.sha256'), sha256 + '  ' + file + '\n');
  put(join(home, 'release-manifest.json'), JSON.stringify({ schemaVersion: 1, version: '1.2.0',
    assets: { [platform]: { file, url: base + '/' + file, sha256 } } }));
  put(join(home, 'fake/curl'), `#!/bin/sh
    while [ "$2" != -o ]; do shift; done
    cp "$HOME/\${1##*/}" "$3"`);
  const run = (extra = {}, ...args) => spawnSync('/bin/sh', [join(root, 'install.sh'), ...args], {
    env: { HOME: home, SHELL: '/bin/zsh', TENSA_RELEASE_BASE_URL: base, NODE_BIN: process.execPath,
      PATH: join(home, 'fake') + ':/usr/bin:/bin:/usr/sbin:/sbin', ...extra }, encoding: 'utf8'
  });
  return { home, run, path, sha256 };
}

function verifyPathCommand(home, output, shell, file) {
  const line = output.split('\n').find(line => line.includes('>>'));
  const path = join(home, file);
  missing(path);
  put(path, '# existing configuration');
  const run = spawnSync(shell, [...(shell === '/bin/zsh' ? ['-f'] : ['--noprofile', '--norc']), '-c', line + ' && command -v tensa'], {
    env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8'
  });
  assert.equal(run.stdout.trim(), join(home, '.local/bin/tensa'), run.stderr);
  assert.match(read(path), /^# existing configuration\nexport PATH="\$HOME\/\.local\/bin:\$PATH"\n$/);
}

test('install.sh defaults to setup only on first online install, handles no clients and preserves errors',
  { skip: process.platform !== 'darwin' }, t => {
    const connected = onlineInstaller(t).run();
    assert.equal(connected.status, 0, connected.stderr);
    assert.match(connected.stdout, /setup=install --auto/);
    const { run, home } = onlineInstaller(t);
    const first = run({ SETUP_EXIT: '64' });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /setup=install --auto/);
    assert.match(first.stdout, /下一步.*install --auto/s);
    assert.match(first.stdout, />>.*\.zshrc/);
    verifyPathCommand(home, first.stdout, '/bin/zsh', '.zshrc');
    const repeat = run();
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.doesNotMatch(repeat.stdout, /setup=/);
    assert.equal(onlineInstaller(t).run({ SETUP_EXIT: '5' }).status, 5);
  });

test('install.sh leaves CI, skip-setup and offline installs alone and prints a shell-specific PATH command',
  { skip: process.platform !== 'darwin' }, t => {
    for (const mode of ['CI', 'skip', 'offline']) {
      const { run, path, sha256, home } = onlineInstaller(t);
      const args = mode === 'offline' ? ['--tarball', path, '--sha256', sha256] : mode === 'skip' ? ['--skip-setup'] : [];
      const result = run(mode === 'CI' ? { CI: 'true', SHELL: '/bin/bash' } : { SHELL: '/opt/homebrew/bin/fish' }, ...args);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /setup=/);
      assert.match(result.stdout, mode === 'CI' ? />>.*\.bash_profile/ : /fish_add_path.*\.local\/bin/);
      if (mode === 'CI') verifyPathCommand(home, result.stdout, '/bin/bash', '.bash_profile');
      missing(join(home, '.config/fish/config.fish'));
    }
  });

test('Codex hook is opt-in, synchronous, idempotent and preserves other hooks and Claude state', async t => {
  const { home, pluginRoot, state, cli, deps } = fixture(t);
  const path = join(home, '.codex/hooks.json');
  const hook = (action, ...flags) => cli('hook', action, '--codex', ...flags);
  assert.equal((await hook('status')).data.enabled, false);
  for (const flag of ['--claude','--stop-hook']) assert.equal((await hook('install', flag)).exitCode, 2);
  assert.equal((await hook('install')).data.code, 'build-missing');
  put(join(pluginRoot, 'dist/codex-hook.mjs'), '// fixture');
  await hook('install', '--dry-run');
  missing(path);
  missing(state);
  const original = '{"description":"mine", "hooks":{"PostToolUse":[{"matcher":"Bash","hooks":[{"command":"mine"}]}]}}';
  put(path, original);
  const stdout = stream();
  await runCli(['hook','install','--codex'], { ...deps, stdout, stderr: stream() });
  assert.match(stdout.text, /\/hooks.*信任/);
  const doc = JSON.parse(read(path));
  assert.deepEqual(doc.hooks.PostToolUse[0], JSON.parse(original).hooks.PostToolUse[0]);
  const [item] = doc.hooks.PostToolUse[1].hooks;
  assert.equal(item.timeout, 1);
  assert.equal(item.type, 'command');
  assert.ok(!item.async && !doc.hooks.Stop);
  assert.match(item.command, /dist\/codex-hook\.mjs/);
  assert.deepEqual((await hook('install')).data.changes, []);
  assert.equal((await hook('status')).data.enabled, true);
  await cli('hook', 'install', '--claude');
  await hook('uninstall');
  assert.equal(read(path), original);
  assert.ok(JSON.parse(read(state)).claudeHook);
  await hook('install');
  doc.hooks.PostToolUse[1].hooks.push({ command: 'later' });
  put(path, JSON.stringify(doc));
  await cli('uninstall');
  assert.deepEqual(JSON.parse(read(path)).hooks.PostToolUse[1].hooks, [{ command: 'later' }]);
  missing(state);
});

test('Codex hook suspension and resume follow upgrades, rollback and failed activation', async t => {
  const f = fixture(t);
  const { cli, home, state } = f, { options, upgrade } = releases(f);
  const path = join(home, '.codex/hooks.json');
  await upgrade('1.1.1');
  const { currentDir } = await upgrade('1.2.0', 'codex');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  put(path, '{"description":"keep"}');
  assert.equal((await cli('hook', 'install', '--codex')).exitCode, 0);
  const active = read(path), before = read(state);
  await assert.rejects(rollbackRelease({ ...options, applyServiceUpgrade({ restoring }) {
    if (!restoring) throw Error('failed start');
  } }), /failed start/);
  assert.equal(read(path), active);
  assert.equal(read(state), before);
  await rollbackRelease(options);
  missing(state);
  const pending = join(dirname(state), 'codex-hook-suspended-v1.json');
  assert.ok(JSON.parse(read(pending)).codexHook.suspendedForRollback);
  assert.deepEqual(JSON.parse(read(path)), { description: 'keep' });
  await upgrade('1.2.0', 'codex');
  missing(pending);
  assert.equal(read(path), active);
  assert.equal((await cli('hook','status','--codex')).data.enabled, true);
  await cli('hook','uninstall','--codex');
  assert.equal(read(path), '{"description":"keep"}');
  missing(state);
});

test('Codex keeps the trusted hook position across reinstall and tracks the selected CODEX_HOME', async t => {
  const { cli, options, home, pluginRoot } = fixture(t);
  put(join(pluginRoot, 'dist/codex-hook.mjs'), '// fixture');
  options.env.CODEX_HOME = join(home, 'my codex');
  const path = join(options.env.CODEX_HOME, 'hooks.json');
  const hook = action => cli('hook', action, '--codex');
  assert.equal((await hook('install')).exitCode, 0);
  missing(join(home, '.codex/hooks.json'));
  const doc = JSON.parse(read(path));
  const later = { hooks: [{ type: 'command', command: 'mine' }] };
  doc.hooks.PostToolUse.push(later);
  put(path, JSON.stringify(doc));
  delete options.env.CODEX_HOME;
  assert.equal((await hook('status')).data.enabled, true);
  assert.equal((await hook('install')).exitCode, 0);
  assert.deepEqual(JSON.parse(read(path)), doc);
  await hook('uninstall');
  assert.deepEqual(JSON.parse(read(path)).hooks.PostToolUse, [later]);
});

test('Codex full uninstall with client registration removes only the managed hook and keeps unrelated bytes', async t => {
  const { cli, home, pluginRoot, state } = fixture(t);
  const path = join(home, '.codex/hooks.json');
  put(join(pluginRoot, 'dist/codex-hook.mjs'), '// fixture');
  const original = '{"hooks":{"PostToolUse":[], "Stop":[{"hooks":[{"command":"keep"}]}]}}';
  put(path, original);
  assert.equal((await cli('install', '--codex')).exitCode, 0);
  assert.equal(read(path), original);
  assert.equal((await cli('hook', 'install', '--codex')).exitCode, 0);
  assert.equal((await cli('uninstall')).exitCode, 0);
  assert.equal(read(path), original);
  missing(state);
});

test('review: malformed Claude Stop is a file conflict when installing rewake', () => {
  assert.throws(() => mergeClaudeHooks({ hooks: { Stop: {} } }, { wakes: true }),
    { code: 'file-conflict', message: 'Invalid Claude hooks' });
});

test('review: 1.3.4 planState cannot lose Codex-only suspension or obstruct rollback', async t => {
  const f = fixture(t), { home, cli, state } = f;
  const { options, upgrade } = releases(f);
  await upgrade('1.3.4');
  const { currentDir } = await upgrade('1.4.0', 'codex');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  const path = join(home, '.codex/hooks.json');
  assert.equal((await cli('hook','install','--codex')).exitCode, 0);
  const active = read(path), manifest = read(state);
  function legacyManager() {
    // v1.3.4 manager.planState deletes the file when it has no integration it knows.
    if (existsSync(state)) {
      const v1 = JSON.parse(read(state));
      if (!v1.claudeHook && !v1.antigravity) rmSync(state);
    }
    return true;
  }
  await assert.rejects(rollbackRelease({ ...options, applyServiceUpgrade({ restoring }) {
    if (!restoring) { legacyManager(); throw Error('old launch failed'); }
  } }), err => err.rollback?.status === 'rolled-back');
  assert.equal(read(state), manifest);
  assert.equal(read(path), active);
  await rollbackRelease({ ...options, applyServiceUpgrade: legacyManager });
  missing(state);
  await upgrade('1.4.0', 'codex');
  assert.equal(read(path), active);
  assert.equal(read(state), manifest);
  await cli('hook', 'uninstall', '--codex');
  missing(path);
});

test('review: restoring rewake is journaled once before activation and reversible after health failure', async t => {
  const f = fixture(t), { cli, home, settings, state } = f;
  const { options, upgrade } = releases(f);
  await upgrade('1.3.4');
  const { currentDir } = await upgrade('1.4.0', 'wakes');
  f.options.pluginRoot = f.deps.pluginRoot = currentDir;
  await cli('hook','install','--claude');
  await rollbackRelease(options);
  const original = read(settings), manifest = read(state);
  let files;
  await assert.rejects(upgrade('1.4.0', 'wakes', {
    async applyServiceUpgrade({ restoring }) {
      if (!restoring) {
        files = JSON.parse(read(join(getTensaHomeDir(home), 'transaction.json'))).integrationFiles;
        await manage(['--upgrade'], f.options);
      }
      return true;
    },
    verifyServiceHealth: ({ restoring }) => restoring
  }), err => err.rollback?.status === 'rolled-back');
  assert.equal(read(settings), original);
  assert.equal(read(state), manifest);
  for (const path of [settings, state]) {
    assert.equal(files.filter(file => fs.realpathSync(file.path) === fs.realpathSync(path)).length, 1, path);
  }
  await upgrade('1.4.0', 'wakes');
  assert.equal(JSON.parse(read(settings)).hooks.Stop.flatMap(g => g.hooks).filter(h => h.asyncRewake).length, 1);
});

test('review: legacy upgrader delegates suspended hooks to new manager, which extends the recovery journal', async t => {
  const f = fixture(t);
  const { cli, home, pluginRoot, state, settings, options } = f;
  const journal = join(getTensaHomeDir(home), 'transaction.json');
  put(join(pluginRoot, 'dist/claude-hook.mjs'), '// TENSA_CLAUDE_REWAKE');
  await cli('hook', 'install', '--claude');
  const original = JSON.parse(read(settings)), manifest = JSON.parse(read(state));
  delete original.hooks.Stop;
  delete manifest.claudeRewake;
  manifest.claudeRewakeSuspended = true;
  put(settings, JSON.stringify(original, null, 2) + '\n');
  put(state, JSON.stringify(manifest, null, 2) + '\n');
  const before = [read(settings), read(state)];
  let snapshot;
  await assert.rejects(manage(['--upgrade'], { ...options, transactional: true,
    async beforeServiceStart() {
      // The old updater publishes this phase immediately before the new service starts.
      put(journal, JSON.stringify({ phase: 'db-applied', integrationFiles: [] }));
    },
    ctl(action) {
      if (action === 'bootstrap') {
        snapshot = JSON.parse(read(journal)).integrationFiles;
        throw Error('simulated failure');
      }
      throw Error('inactive');
    }
  }), /simulated failure/);
  assert.deepEqual([read(settings), read(state)], before);
  assert.equal(snapshot.length, 2);
  for (const item of snapshot) assert.equal(item.before, read(item.path));
});
