#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { buildId } from './build-info.mjs';
import { verifyLayer1CoreJs, verifyLayer2MacNative, verifyLayer3GeminiDriver } from './install-policy.mjs';
import { DEFAULT_RELEASE_REPO, PLUGIN_VERSION, RELEASE_EPOCH } from '../src/shared/constants.mjs';
import { CURRENT_SCHEMA_VERSION } from '../src/db/schema.mjs';
import { validateReleaseManifest } from '../src/cli/release-verifier.mjs';
import { createUstarTarGz } from '../src/shared/ustar.mjs';

const root = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: {
  arch: { type: 'string', default: process.arch },
  out: { type: 'string', default: 'release' },
  repo: { type: 'string', default: DEFAULT_RELEASE_REPO },
  'skip-native-check': { type: 'boolean' }
} });
const { arch, out, repo } = values;
if (!['arm64', 'x64'].includes(arch) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid arch or repo');
const sha256 = data => createHash('sha256').update(data).digest('hex');
const read = name => readFileSync(join(root, name));
if (!existsSync(join(root, 'dist/codex-hook.mjs'))) throw Error('Missing dist/codex-hook.mjs. Rebuild first.');
if (!existsSync(join(root, 'dist/claude-hook.mjs'))) throw Error('Missing dist/claude-hook.mjs. Rebuild first.');
const info = JSON.parse(read('dist/build-manifest.json'));
const pluginRoot = root;
const l1 = verifyLayer1CoreJs({ pluginRoot });
if (!existsSync(join(root, 'dist/updater.mjs')) || !l1.ok || info.buildId !== buildId(root) || info.version !== PLUGIN_VERSION) throw Error('L1 failed. Rebuild first.');
if (!values['skip-native-check']) {
  if (process.platform !== 'darwin' || process.arch !== arch || info.hostsysAbi !== 1 ||
      !verifyLayer2MacNative({ pluginRoot }).ok) throw Error('L2 native check failed');
  for (const [binary, id] of [['tensa-launcher', 'launcher'],
    ['gemini-native-driver', 'gemini-native-driver'], ['gemini-ax-reader', 'gemini-ax-reader']]) {
    const path = join(root, 'dist', binary);
    execFileSync('/usr/bin/lipo', [path, '-verify_arch', arch === 'arm64' ? 'arm64' : 'x86_64']);
    execFileSync('/usr/bin/codesign', ['--verify', '-R', '=identifier "io.tensa.' + id + '"', path]);
  }
  for (const name of ['peercred.node', 'tensa-launcher', 'gemini-native-driver', 'gemini-ax-reader']) {
    if (read('dist/' + name).includes(root)) throw Error('Release gate failed: dist/' + name + ' names the folder it was built in');
  }
  const l3 = verifyLayer3GeminiDriver({ pluginRoot, required: true });
  if (!l3.ok || !l3.axReader.exists) throw Error('L3 native check failed');
  for (const [binary, source] of [['gemini-native-driver', 'gemini-native-driver'], ['gemini-ax-reader', 'ax-thinking-reader']]) {
    const stamp = JSON.parse(read('dist/' + binary + '.stamp.json'));
    if (stamp.sourceSha256 !== sha256(read('src/backends/gemini-desktop/' + source + '.swift')) ||
        stamp.binarySha256 !== sha256(read('dist/' + binary)) ||
        stamp.signing?.identifier !== 'io.tensa.' + binary || stamp.flags?.[0] !== '-Onone') {
      throw Error('Invalid native stamp for ' + binary);
    }
  }
}

// Canonical file-only ustar, independent of uid, mtimes, xattrs and tar implementation.
process.env.COPYFILE_DISABLE = '1';
const entries = [];
function append(name, data, executable) {
  entries.push({ name, data, executable: Boolean(executable) });
}

const excluded = new Set(['src', 'tests', 'docs', 'node_modules', 'package-lock.json', '__pycache__']);
const runtimeScripts = new Set(['universal.mjs', 'install-policy.mjs', 'run-node.sh', 'run-pre-tool-hook.sh']);
const distFiles = new Set([
  'build-manifest.json', 'updater.mjs', 'db-worker.mjs', 'mcp-server.mjs', 'mac-agent-bridge.mjs',
  'claude-hook.mjs', 'codex-hook.mjs', 'hook-guard.mjs', 'pre-tool-hook.mjs', 'native-ui.js', 'ui', 'peercred.node',
  'tensa-launcher', 'gemini-native-driver', 'gemini-ax-reader',
  'gemini-native-driver.stamp.json', 'gemini-ax-reader.stamp.json'
]);
async function collect(name) {
  const stat = lstatSync(join(root, name));
  if (stat.isDirectory()) {
    for (const child of readdirSync(join(root, name)).sort()) {
      if ((child.startsWith('.') && child !== '.claude-plugin') || excluded.has(child) || child.includes('.tmp.')) continue;
      if (name === 'scripts' && !runtimeScripts.has(child)) continue;
      if (name === 'dist' && !distFiles.has(child)) continue;
      await collect(name + '/' + child);
    }
    return;
  }
  if (!stat.isFile()) throw Error('Unexpected release entry: ' + name);
  let data = read(name);
  if (/^(scripts|bin)\/.*\.mjs$/.test(name)) {
    // Ship a self-contained manager including smol-toml and the source-only imports.
    const result = await build({
      absWorkingDir: root, entryPoints: [name], bundle: true, write: false, format: 'esm',
      platform: 'node', target: 'node24', metafile: true,
      define: { __SUBAGENTS_BUILD_ID__: JSON.stringify(info.buildId) }
    });
    if (name === 'bin/tensa.mjs') {
      const inputs = Object.keys(result.metafile?.inputs || {}).map(p => p.replaceAll('\\', '/'));
      if (!inputs.some(p => p.endsWith('src/cli/manager.mjs'))) {
        throw Error('Release gate failed: bin/tensa.mjs bundle must import src/cli/manager.mjs');
      }
      if (inputs.some(p => p.endsWith('scripts/universal.mjs'))) {
        throw Error('Release gate failed: bin/tensa.mjs bundle must never inline scripts/universal.mjs');
      }
    }
    data = result.outputFiles[0].contents;
    // esbuild discards the shell commands as JS comments. Restore them after bundling.
    if (name === 'bin/tensa.mjs') {
      const header = read(name).toString().split('\n\n', 1)[0];
      if (!header.startsWith('#!/bin/sh\n') || !header.includes('exec /bin/sh')) throw Error('Missing CLI launcher');
      data = Buffer.from(header + '\n\n' + result.outputFiles[0].text.replace(/^#![^\n]*\n/, ''));
    }
  }
  append(name, data, stat.mode & 0o111);
}
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'package.json', 'plugin.json', 'hooks.json', 'mcp_config.json', 'bin', 'dist',
  'sidecars/core', 'scripts', 'rules', 'skills', 'assets']) {
  await collect(name);
}
const bytes = createUstarTarGz(entries, { level: 9 });
const version = PLUGIN_VERSION, tag = 'v' + version, platform = 'darwin-' + arch;
const file = 'tensa-' + tag + '-' + platform + '.tar.gz';
const asset = { file, url: 'https://github.com/' + repo + '/releases/download/' + tag + '/' + file,
  sha256: sha256(bytes), size: bytes.length };
const manifest = validateReleaseManifest({
  schemaVersion: 1, epoch: RELEASE_EPOCH, version, tag, buildId: info.buildId,
  minNode: '24.2.0', minMacOS: '14.0', hostsysAbi: 1, minSchemaVersion: CURRENT_SCHEMA_VERSION,
  assets: { [platform]: asset }
}, { fragmentArch: arch });
mkdirSync(out, { recursive: true });
writeFileSync(join(out, file), bytes);
writeFileSync(join(out, 'checksums.sha256'), asset.sha256 + '  ' + file + '\n');
writeFileSync(join(out, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(file, info.buildId, asset.sha256);
