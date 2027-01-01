import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import test from 'node:test';
import {
  asExecutableCommand, detectToolBin, findExecutable, fnmBinPaths, nvmBinPaths, resolveExecutableCommand,
  resolveToolCommand, userToolPaths
} from '../src/backends/base.mjs';
import { createAgyBackend, detectAgyBin, resolveAgyCommand } from '../src/backends/agy/index.mjs';
import { createClaudeBackend, detectClaudeBin, resolveClaudeCommand } from '../src/backends/claude/index.mjs';
import { createCodexBackend, detectCodexBin, resolveCodexCommand } from '../src/backends/codex/index.mjs';
import { readCodexAccountLimits } from '../src/backends/codex/app-server.mjs';
import {
  ALLOWED_MANIFEST_PLATFORMS, MAX_ARCHIVE, REQUIRED_MAC_PLATFORMS, validateReleaseManifest
} from '../src/cli/release-verifier.mjs';
import { UpdateCheckService, validateUpdateManifest } from '../src/core/update-check-service.mjs';

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'tensa-c2-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, system: [], path: '', execPath: '', env: {} };
}

function install(file, mode = 0o700) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '#!/bin/sh\n', { mode });
  return file;
}

test('user paths respect overrides, order, deduplication and absolute directories', t => {
  const { home } = sandbox(t);
  const env = {
    FNM_MULTISHELL_PATH: join(home, 'active'), FNM_DIR: join(home, '.fnm'),
    MISE_DATA_DIR: join(home, 'mise'), ASDF_DATA_DIR: join(home, 'asdf'),
    VOLTA_HOME: join(home, 'volta'), PNPM_HOME: join(home, 'pnpm'), NVM_DIR: join(home, 'nvm')
  };
  const node = install(join(env.NVM_DIR, 'versions/node/v22.1.0/bin/agy'));
  assert.deepEqual(userToolPaths('agy', home, { env }), [
    'active/bin', '.fnm/aliases/default/bin', 'Library/Application Support/fnm/aliases/default/bin',
    '.local/share/fnm/aliases/default/bin', 'mise/shims', 'asdf/shims', dirname(relative(home, node)),
    'volta/bin', '.bun/bin', 'pnpm', '.npm-global/bin'
  ].map(dir => join(home, dir, 'agy')));
  for (const invalid of ['../relative', '/invalid\0dir']) {
    const bad = Object.fromEntries(Object.keys(env).map(k => [k, invalid]));
    assert.deepEqual(userToolPaths('agy', home, { env: bad }), userToolPaths('agy', home, { env: {} }));
  }
});

test('fnm scans a bounded set of newest versions at fixed depth', t => {
  const { home, env } = sandbox(t);
  env.FNM_DIR = join(home, 'fnm');
  const root = join(env.FNM_DIR, 'node-versions');
  for (let n = 1; n <= 100; n++) mkdirSync(join(root, 'v24.' + n + '.0'), { recursive: true });
  mkdirSync(join(root, 'nested/v99.0.0'), { recursive: true });
  const bins = fnmBinPaths('agy', home, env).filter(file => file.startsWith(root));
  assert.equal(bins.length, 64);
  assert.equal(bins[0], join(root, 'v24.100.0/installation/bin/agy'));
});

for (const dir of [
  'Library/Application Support/fnm/aliases/default/bin', '.local/share/fnm/node-versions/v24.1.0/installation/bin',
  '.fnm/aliases/default/bin', '.local/share/mise/shims', '.asdf/shims', '.volta/bin', '.nvm/versions/node/v22.2.0/bin'
]) {
  test('agy resolves isolated ' + dir, t => {
    const opts = sandbox(t);
    const command = install(join(opts.home, dir, 'agy'));
    assert.equal(detectAgyBin('', opts), command);
    assert.deepEqual(resolveAgyCommand('', opts), { command, prefixArgs: [], source: 'cli' });
  });
}

test('Claude prefers its local install over system, PATH and shims', t => {
  const opts = sandbox(t);
  const command = install(join(opts.home, '.claude/local/claude'));
  opts.system = [install(join(opts.home, 'system/claude'))];
  opts.path = dirname(install(join(opts.home, 'path/claude')));
  install(join(opts.home, '.asdf/shims/claude'));
  assert.equal(detectClaudeBin(opts), command);
  assert.deepEqual(resolveClaudeCommand(opts), { command, prefixArgs: [], source: 'cli' });
  assert.equal(detectToolBin('claude', { ...opts, configured: '~/path/claude' }), join(opts.path, 'claude'));
});

test('Codex prefers current nvm over stale adjacent CLI and preserves non-nvm adjacency', t => {
  const opts = sandbox(t);
  const root = opts.env.NVM_DIR = join(opts.home, 'custom');
  const old = install(join(root, 'versions/node/v24.9.0/bin/codex'));
  const command = install(join(root, 'versions/node/v24.10.0/bin/codex'));
  opts.execPath = join(dirname(old), 'node');
  opts.path = dirname(old);
  install(join(opts.home, '.local/bin/codex'));
  assert.deepEqual(nvmBinPaths('codex', opts.home, opts.env), [command, old]);
  assert.equal(detectCodexBin(opts), command);
  assert.deepEqual(resolveCodexCommand(opts), { command, prefixArgs: [], source: 'cli' });
  opts.execPath = join(opts.home, 'runtime/node');
  const adjacent = install(join(opts.home, 'runtime/codex'));
  assert.equal(resolveToolCommand('codex', opts).command, adjacent);
});

test('PATH ignores relative entries, directories, non-executables and bad symlinks, preserving shim path', t => {
  const { home } = sandbox(t);
  const target = install(join(home, 'real/tool'));
  mkdirSync(join(home, 'folder/tool'), { recursive: true });
  install(join(home, 'plain/tool'), 0o600);
  for (const dir of ['broken', 'cycle', 'shim']) {
    mkdirSync(join(home, dir));
    symlinkSync(dir === 'shim' ? target : dir === 'cycle' ? 'tool' : 'missing', join(home, dir, 'tool'));
  }
  const invalid = ['', relative(process.cwd(), dirname(target)), ...['folder', 'plain', 'broken', 'cycle']
    .map(dir => join(home, dir))].join(delimiter);
  assert.equal(resolveExecutableCommand('tool', { path: invalid }), null);
  assert.equal(findExecutable('tool', [], invalid), '');
  const command = join(home, 'shim/tool');
  const path = [invalid, dirname(command), dirname(target)].join(delimiter);
  assert.deepEqual(resolveExecutableCommand('tool', { path }), { command, prefixArgs: [] });
  assert.equal(findExecutable('tool', [], path), command);
  assert.equal(resolveExecutableCommand('tool', { path, extra: [target] }).command, command);
});

test('backend probes, models, ACP and Codex quota spawn a Node entry with prefix arguments intact', async t => {
  const { home } = sandbox(t);
  const entry = join(home, 'mock cli.mjs');
  writeFileSync(entry, `
    import { createInterface } from 'node:readline';
    const [marker, action, flag] = process.argv.slice(2);
    if (marker !== 'literal $value') process.exit(1);
    if (action === '--version') console.log('3.0.0');
    else if (action === 'models') console.log('mock-high');
    else if (['acp', 'app-server'].includes(action) && flag === '--stdio') {
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id == null) continue;
        const result = action === 'acp' ? { protocolVersion: 1, agentCapabilities: {} }
          : method === 'account/read' ? { account: { type: 'apikey' } } : {};
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      }
    } else process.exit(2);
  `);
  const bin = { command: process.execPath, prefixArgs: [entry, 'literal $value'] };
  const agy = createAgyBackend({ agyBin: bin });
  for (const backend of [agy, createClaudeBackend({ claudeBin: bin }), createCodexBackend({ codexBin: bin })]) {
    const info = await backend.probe();
    assert.equal(info.version, '3.0.0', info.error);
    assert.equal(info.bin, bin.command);
    if (backend === agy) assert.equal(info.acp.available, true, info.acp.error);
  }
  assert.ok((await agy.getModels()).some(m => m.id === 'mock-high'));
  assert.equal((await readCodexAccountLimits({ codexBin: bin })).mode, 'apikey');
});

const mac = ['darwin-arm64', 'darwin-x64'];
const windows = ['win32-x64', 'win32-arm64'];

function asset(platform, ext = '.tar.gz') {
  const file = 'tensa-v1.2.0-' + platform + ext;
  return { file, sha256: 'af'.repeat(32), size: 1024, url: 'https://github.com/example/releases/' + file };
}

function manifest(platforms = mac) {
  return {
    schemaVersion: 1, epoch: 1, version: '1.2.0', tag: 'v1.2.0', buildId: '0123abcd',
    minNode: '24', minMacOS: '14.0', hostsysAbi: 1, minSchemaVersion: 8,
    assets: Object.fromEntries(platforms.map(p => [p, asset(p)]))
  };
}

test('release defaults require both Macs and allow either or both Windows packages in both formats', () => {
  assert.deepEqual(REQUIRED_MAC_PLATFORMS, mac);
  assert.ok(Object.isFrozen(REQUIRED_MAC_PLATFORMS));
  assert.ok(Object.isFrozen(ALLOWED_MANIFEST_PLATFORMS));
  assert.ok(Object.values(ALLOWED_MANIFEST_PLATFORMS).every(Object.isFrozen));
  for (const x64 of ['', '.zip', '.tar.gz']) {
    for (const arm64 of ['', '.zip', '.tar.gz']) {
      const obj = manifest();
      if (x64) obj.assets[windows[0]] = asset(windows[0], x64);
      if (arm64) obj.assets[windows[1]] = asset(windows[1], arm64);
      assert.equal(validateReleaseManifest(obj), obj);
    }
  }
  const obj = manifest();
  obj.assets = Object.assign(Object.create(null), obj.assets);
  assert.equal(validateReleaseManifest(obj), obj);
  assert.ok(validateReleaseManifest(manifest(windows), { requiredPlatforms: windows }));
});

test('full releases reject missing Macs, unknown keys and malformed asset containers', () => {
  for (const keys of [[], windows, ...mac.map(p => [p, ...windows]),
    ...['linux-x64', '__proto__', 'constructor'].map(p => [...mac, p])]) {
    assert.throws(() => validateReleaseManifest(manifest(keys)), /Invalid release manifest/);
  }
  for (const assets of [null, [], Object.assign(Object.create({}), manifest().assets)]) {
    assert.throws(() => validateReleaseManifest({ ...manifest(), assets }), /Invalid release manifest/);
  }
  assert.throws(() => validateReleaseManifest(manifest([]), { requiredPlatforms: [] }), /Invalid release manifest/);
});

test('every optional asset must have valid digest, size, platform filename, URL and origin', () => {
  const p = windows[1];
  const { url } = asset(p);
  for (const change of [
    { sha256: '0'.repeat(63) }, { sha256: 'z'.repeat(64) }, { size: 0 }, { size: MAX_ARCHIVE + 1 },
    { url: url.replace('github.com', 'objects.githubusercontent.com') },
    { url: url.replace('github.com', 'invalid.example') }, { url: url + '.bad' },
    asset(windows[0]), asset(p, '.exe')
  ]) {
    const obj = manifest([...mac, ...windows]);
    Object.assign(obj.assets[p], change);
    assert.throws(() => validateReleaseManifest(obj), Error, JSON.stringify(change));
  }
  for (const platform of mac) {
    const obj = manifest();
    obj.assets[platform] = asset(platform, '.zip');
    assert.throws(() => validateReleaseManifest(obj), /Invalid release asset/);
  }
});

test('fragmentArch and fragmentPlatform require exactly the selected asset', () => {
  for (const p of [...mac, ...windows]) {
    const options = { fragmentPlatform: p };
    const obj = manifest([p]);
    if (windows.includes(p)) obj.assets[p] = asset(p, '.zip');
    assert.equal(validateReleaseManifest(obj, options), obj);
    assert.throws(() => validateReleaseManifest(manifest([...mac, ...windows]), options));
    assert.throws(() => validateReleaseManifest(manifest([p]), { fragmentPlatform: 'linux-x64' }));
  }
  const arm = { fragmentArch: 'arm64' };
  assert.ok(validateReleaseManifest(manifest([mac[0]]), arm));
  assert.throws(() => validateReleaseManifest(manifest([mac[1]]), arm));
  assert.throws(() => validateReleaseManifest(manifest(), arm));
});

test('UpdateCheckService keeps Windows assets and rejects unsafe or mixed origins before updating cache', async () => {
  const obj = manifest([...mac, ...windows]);
  obj.assets[windows[0]] = asset(windows[0], '.zip');
  const service = new UpdateCheckService({
    paths: {}, currentVersion: '1.1.0', currentEpoch: 1, env: {}, fetchImpl: async () => Response.json(obj)
  });
  const result = await service.check();
  assert.equal(result.ok, true);
  assert.equal(result.hasUpdate, true);
  assert.deepEqual(result.latest.assets, obj.assets);
  for (const host of ['invalid.example', 'objects.githubusercontent.com']) {
    obj.assets[windows[1]].url = asset(windows[1]).url.replace('github.com', host);
    const failure = await service.check({ force: true });
    assert.equal(failure.ok, false);
    assert.deepEqual(failure.latest, result.latest);
  }
  assert.throws(() => validateUpdateManifest(manifest([...mac, '__proto__'])));
});

test('all executable candidates reject relative paths after home expansion', t => {
  const { home } = sandbox(t);
  const command = install(join(home, 'tool'));
  const rel = relative(process.cwd(), command);
  for (const candidate of [rel, './bin/tensa.mjs', '~/tool']) {
    for (const options of [{ configured: candidate }, { standard: [candidate] }, { extra: [candidate] }]) {
      const result = resolveExecutableCommand('tool', { ...options, home, path: '' });
      assert.deepEqual(result, candidate === '~/tool' ? { command, prefixArgs: [] } : null);
    }
  }
});

test('command-only objects probe successfully without mutating backend options', async t => {
  const { home } = sandbox(t);
  const command = install(join(home, 'agy'));
  writeFileSync(command, '#!/bin/sh\necho 1.5.0\n');
  const bin = Object.freeze({ command });
  assert.deepEqual(asExecutableCommand(bin), { command, prefixArgs: [] });
  for (const backend of [createAgyBackend({ agyBin: bin }), createClaudeBackend({ claudeBin: bin }),
    createCodexBackend({ codexBin: bin })]) {
    const info = await backend.probe();
    assert.equal(info.version, '1.5.0', info.error);
  }
});

test('invalid UI versions, platforms, filenames, digests and sizes preserve the last good cache', async () => {
  let obj = manifest();
  const service = new UpdateCheckService({ paths: {}, currentVersion: '1.1.0', currentEpoch: 1, env: {},
    fetchImpl: async () => Response.json(obj) });
  const good = await service.check();
  assert.equal(good.ok, true);
  for (const change of [
    { version: '1.2.0-01' }, { version: 123 }, { tag: 'v9.9.9' }, { assets: manifest(['linux-x64']).assets },
    ...[{ file: 'wrong.tar.gz' }, asset(mac[0], '.zip'), { sha256: 'a'.repeat(63) },
      { sha256: 'g'.repeat(64) }, { sha256: undefined }, { size: MAX_ARCHIVE + 1 },
      { size: 0 }, { size: 1.5 }, { size: undefined }, { url: asset(mac[1]).url }]
      .map(fields => ({ assets: { [mac[0]]: { ...asset(mac[0]), ...fields } } }))
  ]) {
    obj = { ...manifest(), ...change };
    const failure = await service.check({ force: true });
    assert.equal(failure.ok, false, JSON.stringify(change));
    assert.equal(failure.errorCode, 'invalid-manifest');
    assert.equal(failure.cached, true);
    assert.deepEqual(failure.latest, good.latest);
  }
});

test('release packaging checks the Claude hook before loading the build manifest', () => {
  const source = readFileSync(new URL('../scripts/package-release.mjs', import.meta.url), 'utf8');
  const gate = source.indexOf("if (!existsSync(join(root, 'dist/claude-hook.mjs'))) throw");
  assert.ok(gate >= 0 && gate < source.indexOf("read('dist/build-manifest.json')"));
});
