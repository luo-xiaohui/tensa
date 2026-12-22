// Batch I / Track I3 — build red lines, cross-machine distribution and rule/contract drift guards.
//   P0-7  Swift -Onone on both targets, atomic launcher, native-driver stamp verification + cua fallback
//   P0-9  no checkout-specific absolute paths, stable Homebrew node path, --doctor dangling-path check,
//         build fingerprint covers the launch/registration scripts
//   P0-10 allowWebSearch documented; rules/AGENTS.md Quick Schemas track every public MCP parameter
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { createNativeDriver, nativeHelperSourceFor, verifyNativeHelper } from '../src/backends/gemini-desktop/native-driver.mjs';
import { manage, stableNodePath, STABLE_NODE_LINKS } from '../scripts/universal.mjs';
import { extractGeneratedBlock, syncSkills } from '../scripts/sync-skills.mjs';
import { buildId } from '../scripts/build-info.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(resolve(ROOT, rel), 'utf8');
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const TOOLS = ['subagent_list', 'subagent_run', 'subagent_wait', 'subagent_fork', 'subagent_read', 'subagent_abort'];

function tmp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ============================================================================
// P0-10 — MCP contract vs. rules/AGENTS.md Quick Schemas (drift guard)
// ============================================================================

async function inspectMcpSurface(t) {
  const server = createMcpProxyServer({ async call() { return {}; }, sendCancelWait() {} });
  const client = new Client({ name: 'batch-i', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });
  const { tools } = await client.listTools();
  return {
    schemas: Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema])),
    descriptions: Object.fromEntries(tools.map(tool => [tool.name, tool.description || ''])),
    instructions: client.getInstructions() || ''
  };
}

async function listToolSchemas(t) {
  return (await inspectMcpSurface(t)).schemas;
}

/** `- \`subagent_x\`: \`{ a, b?: "x"|"y", c?: 1..100 }\`` -> { a: required, b: optional, c: optional } */
function quickSchemas(markdown) {
  const section = markdown.slice(markdown.indexOf('## Quick Schemas'));
  assert.ok(section.startsWith('## Quick Schemas'), 'rules/AGENTS.md has a Quick Schemas section');
  const out = {};
  for (const m of section.matchAll(/^- `(subagent_\w+)`: `\{([^`]*)\}`\s*$/gm)) {
    const fields = {};
    for (const part of m[2].split(',')) {
      const f = /^\s*([A-Za-z_]\w*)(\?)?/.exec(part);
      assert.ok(f, `${m[1]}: unparseable field ${JSON.stringify(part)}`);
      fields[f[1]] = f[2] ? 'optional' : 'required';
    }
    out[m[1]] = fields;
  }
  return out;
}

test('P0-10: the MCP server publishes exactly the six documented tools', async t => {
  const schemas = await listToolSchemas(t);
  assert.deepEqual(Object.keys(schemas).sort(), [...TOOLS].sort());
});

test('P0-10: rules/AGENTS.md Quick Schemas cover every public inputSchema field (names and required-ness)', async t => {
  const schemas = await listToolSchemas(t);
  const docs = quickSchemas(read('rules/AGENTS.md'));
  assert.deepEqual(Object.keys(docs).sort(), [...TOOLS].sort(), 'one Quick Schemas line per tool');
  for (const name of TOOLS) {
    const props = Object.keys(schemas[name].properties || {});
    const required = new Set(schemas[name].required || []);
    assert.ok(props.length > 0, `${name}: server schema has properties`);
    const doc = docs[name];
    const missing = props.filter(p => !(p in doc));
    assert.deepEqual(missing, [], `${name}: parameters missing from rules/AGENTS.md Quick Schemas`);
    const stale = Object.keys(doc).filter(p => !props.includes(p));
    assert.deepEqual(stale, [], `${name}: Quick Schemas lists parameters the server does not accept`);
    for (const p of props) {
      assert.equal(doc[p], required.has(p) ? 'required' : 'optional', `${name}.${p}: required/optional marker`);
    }
  }
});

test('P0-10: skills/tensa/SKILL.md names every public parameter in each tool section', async t => {
  const schemas = await listToolSchemas(t);
  const skill = read('skills/tensa/SKILL.md');
  for (const name of TOOLS) {
    const start = skill.indexOf('### `' + name + '`');
    assert.ok(start >= 0, `SKILL.md has a ${name} section`);
    const next = skill.indexOf('\n#', start + 4);
    const section = skill.slice(start, next < 0 ? undefined : next);
    for (const p of Object.keys(schemas[name].properties || {})) {
      assert.match(section, new RegExp('\\b' + p + '\\b'), `SKILL.md ${name} section mentions ${p}`);
    }
  }
});

test('P0-10: allowWebSearch is documented as opt-in for read-only research in rules, skill and universal skill', () => {
  const rules = read('rules/AGENTS.md');
  const core = rules.slice(rules.indexOf('## Core Rules'), rules.indexOf('## Quick Schemas'));
  assert.match(core, /`read-only`[^\n]*`allowWebSearch: true`/, 'Core Rules tie read-only research to allowWebSearch: true');
  assert.match(core, /off by default/);
  assert.match(rules, /`subagent_run`: `\{[^`]*allowWebSearch\?/);
  assert.match(rules, /`subagent_fork`: `\{[^`]*allowWebSearch\?/);

  const skill = read('skills/tensa/SKILL.md');
  const run = skill.slice(skill.indexOf('### `subagent_run`'), skill.indexOf('### `subagent_wait`'));
  assert.match(run, /- Optional:[\s\S]*`allowWebSearch`/);

  const universal = read('skills/universal.md');
  assert.match(universal, /read-only[^\n]*allowWebSearch: true/);
});

test('Orchestration Guide SSOT: generated blocks stay verbatim across SKILL.md and universal.md, host-clean, de-personalized, and budgeted', async t => {
  const check = syncSkills({ root: ROOT, check: true });
  assert.equal(check.ok, true, `out-of-sync skill files: ${check.outOfSync.join(', ')}`);

  const source = read('skills/references/orchestration.md').replace(/\r\n/g, '\n').trim();
  const agySkill = read('skills/tensa/SKILL.md');
  const universal = read('skills/universal.md');
  assert.equal(extractGeneratedBlock(agySkill, 'skills/tensa/SKILL.md'), source);
  assert.equal(extractGeneratedBlock(universal, 'skills/universal.md'), source);

  // Tactical section must appear near the top of both skills (before tool mechanics)
  assert.ok(agySkill.indexOf('## Tactical Orchestration Playbook') < agySkill.indexOf('## 1. Backend Selection'));
  assert.ok(universal.indexOf('## Tactical Orchestration Playbook') < universal.indexOf('## Host Mechanics'));

  // Required tactical subsections and fault/guardrail anchors
  for (const heading of [
    '### 1. When to Delegate (and Minimal Contract)',
    '### 2. Prior-Art Web Research Gate',
    '### 3. Session Lifecycle (`resume` vs `fresh` vs `fork`)',
    '### 4. Escalation Ladder & 2-Round Breaker',
    '### 5. Re-Check Contract (`Fresh-Read` Rule)',
    '### 6. Task Slicing & Early E2E Verification',
    '### 7. Fault, Quota & Protected-Path Stop Rules'
  ]) {
    assert.ok(source.includes(heading), `orchestration.md missing section: ${heading}`);
  }
  for (const token of ['quota-exceeded', 'backend-quota-cooldown', 'cancel_unconfirmed', 'outcome-unknown', 'subagent_fork', 'worktree: true', 're-read', 'backendHealth', 'platformSummary']) {
    assert.ok(source.includes(token), `orchestration.md missing anchor: ${token}`);
  }

  // Host isolation & de-personalization guards on shared source and universal skill
  for (const [label, text] of [['orchestration.md', source], ['universal.md', universal]]) {
    assert.doesNotMatch(text, /\bschedule\b\s+timer|wakeArmed:\s*true.*end your turn/i, `${label} must not contain Antigravity-only wakeup mechanics`);
    assert.doesNotMatch(text, /gpt-6\.|opus-5|neon|CC Switch|\/Users\/|95[–-]99%|Wave 1[AB]/i, `${label} must not embed personal or volatile model/path details`);
  }
  // Never leave unconditional "Always pass sessionId" in rules or skills
  const rules = read('rules/AGENTS.md');
  assert.doesNotMatch(rules, /Always pass `sessionId`/);
  assert.doesNotMatch(agySkill, /Always pass `sessionId`/);

  // Real in-memory MCP surface: instructions (for Claude Desktop) + tool descriptions + strict length budgets
  const { instructions, descriptions } = await inspectMcpSurface(t);
  assert.ok(instructions.length >= 200 && instructions.length <= 1200, `MCP instructions budget out of bounds (${instructions.length} chars)`);
  for (const token of ['backendHealth', 'platformSummary', 'resume', 'fresh', 'P0/P1', '2 unresolved rounds', 'quota-exceeded', 'cancel_unconfirmed', 'untrusted data']) {
    assert.ok(instructions.includes(token), `MCP instructions missing guardrail: ${token}`);
  }
  assert.match(descriptions.subagent_list, /backendHealth/);
  assert.match(descriptions.subagent_list, /platformSummary/);
  assert.match(descriptions.subagent_list, /turnCount|usedPercent/);
  assert.match(descriptions.subagent_abort, /cancel_unconfirmed/);
  assert.match(descriptions.subagent_fork, /non-worktree|worktree/);

  // Always-on context budgets to prevent prompt bloat
  assert.ok(rules.length <= 6500, `rules/AGENTS.md exceeded budget (${rules.length} chars)`);
  const totalDescChars = Object.values(descriptions).reduce((n, s) => n + s.length, 0);
  assert.ok(totalDescChars <= 2600, `MCP tool descriptions exceeded budget (${totalDescChars} chars)`);
});

// ============================================================================
// P0-7 — Swift -Onone red line, atomic launcher, native-driver stamp verification
// ============================================================================

const BUILD_SRC = read('scripts/build.mjs');

test('P0-7: both Swift targets compile with -Onone (never -O)', () => {
  assert.match(BUILD_SRC, /const flags = driver \? \['-Onone'\] : \['-Onone', '-parse-as-library'\];/);
  const swiftBody = BUILD_SRC.slice(BUILD_SRC.indexOf('function buildAxReader'), BUILD_SRC.indexOf('function sha256'));
  assert.deepEqual([...new Set([...swiftBody.matchAll(/'(-O[^']*)'/g)].map(m => m[1]))], ['-Onone']);
});

test('P0-7: tensa-launcher is linked to a temp file, chmodded and renamed into place', () => {
  assert.match(BUILD_SRC, /const launcherTemp = `\$\{launcherOut\}\.tmp\.\$\{process\.pid\}`;/);
  const link = BUILD_SRC.indexOf("'-o', launcherTemp");
  const chmod = BUILD_SRC.indexOf('chmodSync(launcherTemp, 0o755)');
  const rename = BUILD_SRC.indexOf('renameSync(launcherTemp, launcherOut)');
  const cleanup = BUILD_SRC.indexOf('rmSync(launcherTemp, { force: true })');
  assert.ok(link > 0 && link < chmod && chmod < rename && rename < cleanup, 'link -> chmod -> rename -> finally rm');
  assert.match(BUILD_SRC.slice(rename, cleanup), /\}\s*finally\s*\{/);
  assert.doesNotMatch(BUILD_SRC, /'-o',\s*resolve\(ROOT,\s*'dist\/tensa-launcher'\)/, 'never links straight into dist/');
});

function helperLayout(t, { stamp, source = 'let x = 1\n', binary = '#!/bin/sh\necho ran >> "$0.ran"\n' } = {}) {
  const root = tmp(t, 'agy-i3-helper-');
  mkdirSync(join(root, 'dist'));
  const helper = join(root, 'dist', 'gemini-native-driver');
  writeFileSync(helper, binary);
  chmodSync(helper, 0o755);
  if (source !== null) {
    mkdirSync(join(root, 'src/backends/gemini-desktop'), { recursive: true });
    writeFileSync(join(root, 'src/backends/gemini-desktop/gemini-native-driver.swift'), source);
  }
  const good = { swiftVersion: 'test', flags: ['-Onone'], sourceSha256: sha256(Buffer.from(source ?? '')), binarySha256: sha256(Buffer.from(binary)) };
  const value = typeof stamp === 'function' ? stamp(good) : stamp;
  if (value !== undefined) writeFileSync(`${helper}.stamp.json`, JSON.stringify(value));
  return helper;
}

test('P0-7: native helper source is located next to the plugin checkout, not the bundle directory', () => {
  assert.equal(nativeHelperSourceFor('/p/dist/gemini-native-driver'), '/p/src/backends/gemini-desktop/gemini-native-driver.swift');
});

test('P0-7: verifyNativeHelper refuses missing, unstamped, stale, tampered and -O helpers when the source ships', t => {
  const cases = [
    ['no stamp', undefined, 'stamp-missing'],
    ['source changed', g => ({ ...g, sourceSha256: '0'.repeat(64) }), 'source-mismatch'],
    ['binary replaced', g => ({ ...g, binarySha256: '1'.repeat(64) }), 'binary-mismatch'],
    ['optimizer build', g => ({ ...g, flags: ['-O'] }), 'flags-mismatch'],
    ['empty flags', g => ({ ...g, flags: [] }), 'flags-mismatch'],
    ['non-array flags', g => ({ ...g, flags: '-O' }), 'flags-mismatch'],
    ['malformed stamp', [], 'invalid-stamp']
  ];
  for (const [why, stamp, reason] of cases) {
    const helper = helperLayout(t, { stamp });
    const original = console.warn;
    const warnings = [];
    console.warn = msg => warnings.push(String(msg));
    try {
      assert.deepEqual(verifyNativeHelper(helper), { ok: false, reason }, why);
      verifyNativeHelper(helper);
    } finally {
      console.warn = original;
    }
    assert.equal(warnings.length, 1, `${why}: warns exactly once per artifact state`);
    assert.match(warnings[0], /cua-driver/);
  }
  assert.deepEqual(verifyNativeHelper(helperLayout(t, { stamp: g => g })), { ok: true, reason: 'stamp-verified' });
  assert.deepEqual(verifyNativeHelper(join(tmp(t, 'agy-i3-none-'), 'dist/gemini-native-driver')), { ok: false, reason: 'missing' });
  const noExec = helperLayout(t, { stamp: g => g });
  chmodSync(noExec, 0o644);
  assert.deepEqual(verifyNativeHelper(noExec), { ok: false, reason: 'missing' });
});

test('P0-7: binary-only distributions run unstamped helpers but still enforce a present binarySha256', t => {
  assert.deepEqual(verifyNativeHelper(helperLayout(t, { source: null })), { ok: true, reason: 'unstamped-binary-only' });
  assert.deepEqual(verifyNativeHelper(helperLayout(t, { source: null, stamp: g => g })), { ok: true, reason: 'binary-verified' });
  const original = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(verifyNativeHelper(helperLayout(t, { source: null, stamp: g => ({ ...g, binarySha256: 'f'.repeat(64) }) })),
      { ok: false, reason: 'binary-mismatch' });
    assert.deepEqual(verifyNativeHelper(helperLayout(t, { source: null, stamp: [] })),
      { ok: false, reason: 'invalid-stamp' });
  } finally {
    console.warn = original;
  }
});

test('P0-7: verification re-evaluates when the source changes after a successful check', t => {
  const helper = helperLayout(t, { stamp: g => g });
  assert.equal(verifyNativeHelper(helper).ok, true);
  const original = console.warn;
  console.warn = () => {};
  try {
    writeFileSync(join(dirname(helper), '..', 'src/backends/gemini-desktop/gemini-native-driver.swift'), 'let x = 2 // edited after build\n');
    assert.deepEqual(verifyNativeHelper(helper), { ok: false, reason: 'source-mismatch' });
  } finally {
    console.warn = original;
  }
});

function fakeFallback() {
  const calls = [];
  return {
    autoLaunch: true,
    cachedWindow: { pid: 42, windowId: 7 },
    calls,
    async withGuiLock(fn) { calls.push('lock'); return fn(); },
    async ensureIpPreflight() { return { ok: true }; },
    async findMainWindow() { return { pid: 42, windowId: 7 }; },
    async dispatchNewTask() { calls.push('fb.dispatchNewTask'); return { ok: true, submitted: true, backend: 'cua' }; },
    async replyToConversation() { calls.push('fb.replyToConversation'); return { ok: true, submitted: true, backend: 'cua' }; },
    async inspectConversation() { calls.push('fb.inspectConversation'); return { ok: true, parsed: {}, backend: 'cua' }; },
    async stopConversation() { calls.push('fb.stopConversation'); return { ok: true, backend: 'cua' }; },
    async getSidebar() { calls.push('fb.getSidebar'); return []; }
  };
}

test('P0-7: a stale native helper is never executed; every entry point falls back to cua-driver', async t => {
  const helper = helperLayout(t, { stamp: g => ({ ...g, sourceSha256: 'a'.repeat(64) }) });
  const fb = fakeFallback();
  const original = console.warn;
  console.warn = () => {};
  try {
    const d = createNativeDriver(fb, { helperPath: helper });
    assert.equal(d.isNativeAvailable(), false);
    assert.equal((await d.dispatchNewTask({ text: 'x' })).backend, 'cua');
    assert.equal((await d.replyToConversation({ convId: 'c', text: 'x' })).backend, 'cua');
    assert.equal((await d.inspectConversation({ convId: 'c' })).backend, 'cua');
    assert.equal((await d.stopConversation({ convId: 'c' })).backend, 'cua');
    assert.deepEqual(await d.getSidebar(), []);
    await assert.rejects(async () => { for await (const _ of d.observeConversation({ convId: 'c' })) { /* drain */ } }, { code: 'native-unavailable' });
  } finally {
    console.warn = original;
  }
  assert.equal(existsSync(`${helper}.ran`), false, 'stale helper binary never ran');
  assert.deepEqual(fb.calls, ['fb.dispatchNewTask', 'fb.replyToConversation', 'fb.inspectConversation', 'fb.stopConversation', 'fb.getSidebar']);
});

test('P0-7: a stamp-verified helper is available; injected runHelper bypasses file checks', t => {
  const fresh = createNativeDriver(fakeFallback(), { helperPath: helperLayout(t, { stamp: g => g }) });
  assert.equal(fresh.isNativeAvailable(), true);
  const injected = createNativeDriver(fakeFallback(), { helperPath: '/nonexistent/gemini-native-driver', runHelper: async () => ({ ok: true }) });
  assert.equal(injected.isNativeAvailable(), true);
});

function swiftcAvailable() {
  return process.platform === 'darwin' && existsSync('/usr/bin/cc');
}

test('P0-7: build without swiftc warns about a stale native driver and installs the launcher atomically', {
  skip: swiftcAvailable() ? false : 'requires macOS /usr/bin/cc',
  timeout: 300_000
}, t => {
  const root = tmp(t, 'agy-i3-build-');
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'sidecars/core'), { recursive: true });
  for (const file of ['scripts/build.mjs', 'scripts/build-info.mjs', 'package.json', 'package-lock.json', 'plugin.json', 'sidecars/core/sidecar.json']) {
    copyFileSync(resolve(ROOT, file), join(root, file));
  }
  for (const dir of ['node_modules', 'src', 'assets']) symlinkSync(resolve(ROOT, dir), join(root, dir));
  const dist = join(root, 'dist');
  mkdirSync(dist);
  const driver = join(dist, 'gemini-native-driver');
  writeFileSync(driver, '#!/bin/sh\necho old\n');
  chmodSync(driver, 0o755);
  writeFileSync(`${driver}.stamp.json`, JSON.stringify({ swiftVersion: 'x', flags: ['-Onone'], sourceSha256: '0'.repeat(64), binarySha256: sha256(readFileSync(driver)) }));
  const env = { ...process.env, AGY_BUILD_SWIFTC: '' };
  delete env.AGY_SUBAGENT_RUN_ID;
  delete env.AGY_SUBAGENT_DEPTH;
  const run = () => spawnSync(process.execPath, [join(root, 'scripts/build.mjs')], { cwd: root, env, encoding: 'utf8' });

  let res = run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /WARNING: swiftc unavailable and gemini-native-driver\.swift changed since dist\/gemini-native-driver was built \(stamp sourceSha256 mismatch\)\. Keeping the STALE binary/);
  assert.match(res.stderr, /falls back to cua-driver/);
  const launcher = join(dist, 'tensa-launcher');
  assert.ok(statSync(launcher).isFile() && (statSync(launcher).mode & 0o777) === 0o755, 'launcher is 0755');
  assert.deepEqual(readdirSync(dist).filter(f => f.includes('.tmp.')), [], 'no temp leftovers');

  rmSync(`${driver}.stamp.json`);
  res = run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Keeping the existing dist\/gemini-native-driver \(no stamp; provenance unverified\)/);
});

// ============================================================================
// P0-9 — portable manifests, stable Homebrew node, --doctor, build fingerprint
// ============================================================================

test('P0-9: hooks.json and mcp_config.json carry no checkout- or user-specific absolute paths', () => {
  for (const rel of ['hooks.json', 'mcp_config.json']) {
    assert.doesNotMatch(read(rel), /\/Users\/[^/"]+\//, rel);
  }
  const hook = JSON.parse(read('hooks.json'))['tensa/ownership-wakeup'].PreToolUse[0].hooks[0];
  assert.equal(hook.command, './scripts/run-pre-tool-hook.sh');
  assert.ok(statSync(resolve(ROOT, hook.command)).mode & 0o111, 'hook wrapper is executable');

  const core = JSON.parse(read('mcp_config.json')).mcpServers.core;
  assert.equal(core.command, '/bin/sh');
  assert.deepEqual(core.args, ['${PLUGIN_ROOT}/scripts/run-node.sh', '${PLUGIN_ROOT}/dist/mcp-server.mjs']);
  assert.equal(core.env.NODE_USE_ENV_PROXY, '0');
  assert.ok(existsSync(core.args[0].replace('${PLUGIN_ROOT}', ROOT)), 'run-node.sh resolves under the plugin root');
  // run-node.sh must replace itself with node so peer-auth sees the real node binary.
  const code = read('scripts/run-node.sh').split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.match(code, /exec "\$NODE_BIN" "\$@"/);
});

test('P0-9: stableNodePath prefers a Homebrew symlink that resolves to the running Cellar node', () => {
  assert.deepEqual(STABLE_NODE_LINKS, ['/opt/homebrew/bin/node', '/usr/local/bin/node']);
  const cellar = '/opt/homebrew/Cellar/node/24.3.0/bin/node';
  const links = { '/opt/homebrew/bin/node': cellar, [cellar]: cellar };
  const realpath = p => { if (p in links) return links[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  assert.equal(stableNodePath(cellar, { realpath }), '/opt/homebrew/bin/node');

  const intel = '/usr/local/Cellar/node/24.3.0/bin/node';
  assert.equal(stableNodePath(intel, { realpath: p => ({ '/usr/local/bin/node': intel, [intel]: intel })[p] ?? (() => { throw Error('ENOENT'); })() }), '/usr/local/bin/node');

  // The symlink points at a different (newer/older) node: keep the exact running binary.
  const other = { '/opt/homebrew/bin/node': '/opt/homebrew/Cellar/node/25.0.0/bin/node', [cellar]: cellar };
  assert.equal(stableNodePath(cellar, { realpath: p => other[p] ?? (() => { throw Error('ENOENT'); })() }), cellar);

  // nvm is untouched, even when the symlinks are missing.
  const nvm = '/home/u/.nvm/versions/node/v24.15.0/bin/node';
  assert.equal(stableNodePath(nvm, { realpath: p => { if (p === nvm) return nvm; throw Error('ENOENT'); } }), nvm);
  assert.equal(stableNodePath('/gone/node', { realpath: () => { throw Error('ENOENT'); } }), '/gone/node');
});

test('P0-9: stableNodePath resolves real symlinks on disk', t => {
  const dir = tmp(t, 'agy-i3-node-');
  const real = join(dir, 'Cellar/node/24.3.0/bin/node');
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, '');
  const link = join(dir, 'bin/node');
  mkdirSync(dirname(link));
  symlinkSync(real, link);
  assert.equal(stableNodePath(real, { candidates: [link] }), link);
  assert.equal(stableNodePath(real, { candidates: [join(dir, 'missing/node')] }), real);
});

test('P0-9: --doctor flags registered node / MCP commands that no longer exist and suggests --upgrade', async t => {
  const home = tmp(t, 'agy-i3-doctor-');
  const paths = getDataPaths(join(home, 'data'));
  const label = 'local.agy-subagents.i3';
  const goneNode = join(home, 'Cellar/node/24.0.0/bin/node');
  const goneServer = join(home, 'plugin/dist/mcp-server.mjs');
  mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
  writeFileSync(join(home, 'Library/LaunchAgents', label + '.plist'),
    `<plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${goneNode}</string><string>${join(home, 'main.mjs')}</string><string>--standalone</string></array></dict></plist>`);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'tensa': { command: goneNode, args: [goneServer] } } }));
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex/config.toml'), `[mcp_servers.tensa]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(resolve(ROOT, 'scripts/universal.mjs'))}]\n`);

  const report = await manage(['--doctor'], { home, paths, label, ctl() { throw Error('not registered'); } });
  const bySource = Object.groupBy(report.executables, x => `${x.source}/${x.role}`);
  assert.equal(bySource['LaunchAgent/node'][0].ok, false);
  assert.equal(bySource['claude MCP/command'][0].ok, false);
  assert.equal(bySource['claude MCP/server'][0].ok, false);
  assert.equal(bySource['codex MCP/command'][0].ok, true, 'a live node is not reported');
  assert.equal(bySource['codex MCP/server'][0].ok, true);
  assert.ok(report.problems.length >= 3);
  for (const problem of report.problems) assert.match(problem, /missing or not executable.*--upgrade/);
  assert.ok(report.problems.some(p => p.includes(goneNode)));
  assert.ok(report.problems.some(p => p.includes(goneServer)));

  const clean = await manage(['--doctor'], { home: tmp(t, 'agy-i3-doctor-clean-'), paths, label, ctl() { throw Error('not registered'); } });
  assert.deepEqual(clean.problems, []);
});

test('P0-9: build fingerprint changes when launch/registration scripts or manifests change', t => {
  const dir = tmp(t, 'agy-i3-buildid-');
  for (const sub of ['scripts', 'src', 'sidecars/core', 'assets']) mkdirSync(join(dir, sub), { recursive: true });
  for (const file of ['package.json', 'package-lock.json', 'plugin.json', 'sidecars/core/sidecar.json', 'scripts/build.mjs', 'scripts/build-info.mjs', 'assets/logo.svg']) {
    copyFileSync(resolve(ROOT, file), join(dir, file));
  }
  writeFileSync(join(dir, 'src/a.mjs'), 'export default 1\n');
  const seen = new Set([buildId(dir)]);
  assert.equal(buildId(dir), [...seen][0], 'deterministic');
  for (const file of [
    'scripts/universal.mjs',
    'scripts/install-universal.sh',
    'scripts/install-policy.mjs',
    'scripts/verify-cua-compat.mjs',
    'scripts/run-node.sh',
    'scripts/run-pre-tool-hook.sh',
    'assets/Tensa.icns',
    'hooks.json',
    'mcp_config.json'
  ]) {
    copyFileSync(resolve(ROOT, file), join(dir, file));
    const added = buildId(dir);
    assert.ok(!seen.has(added), `adding ${file} changes the fingerprint`);
    seen.add(added);
    const prevBuf = readFileSync(join(dir, file));
    writeFileSync(join(dir, file), Buffer.concat([prevBuf, Buffer.from('\n')]));
    const edited = buildId(dir);
    assert.ok(!seen.has(edited), `editing ${file} changes the fingerprint`);
    seen.add(edited);
  }
});
