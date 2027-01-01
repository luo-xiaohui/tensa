import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  CHATGPT_CODEX_REL,
  detectToolBin,
  resolveToolCommand,
  verifyDesktopCodex
} from '../src/shared/executable.mjs';
import { createCodexBackend, resolveCodexCommand } from '../src/backends/codex/index.mjs';
import { checkLogins } from '../src/cli/login-check.mjs';
import { detectClientCandidates } from '../scripts/install-policy.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

function makeTmp(t, prefix = 'tensa-desktop-codex-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExec(file, content = '#!/bin/sh\necho ok\n', mode = 0o700) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { mode });
  return file;
}

function fakeChatGptCodex(appDir, content = '#!/bin/sh\necho "codex-cli 0.180.0"\n', mode = 0o700) {
  return writeExec(join(appDir, CHATGPT_CODEX_REL), content, mode);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeCodexExecScript({ argsLog = '', spawnMarker = '' } = {}) {
  return `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (${JSON.stringify(spawnMarker)}) {
  fs.appendFileSync(${JSON.stringify(spawnMarker)}, JSON.stringify(args) + '\\n');
}
if (args[0] === '--version') {
  console.log('codex-cli 0.180.0-alpha.5.1');
  process.exit(0);
}
if (args.includes('app-server') && args.includes('--stdio')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    if (id == null) return;
    if (method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    else if (method === 'account/read') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { account: { type: 'chatgpt' } } }));
    else if (method === 'account/rateLimits/read') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { rateLimits: { primary: { usedPercent: 10 } } } }));
    else console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
  });
} else if (args[0] === 'exec') {
  if (${JSON.stringify(argsLog)}) fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
  fs.readFileSync(0);
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_desktop_1' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', id: 'm1', text: 'desktop ok' } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
} else {
  process.exit(2);
}
`;
}

function makeExecCtx(workspace, { runId = 'r_desktop_1', signal } = {}) {
  return {
    runId, cwd: workspace, effectiveCwd: workspace,
    permission: 'read-only', model: 'gpt-5.4', prompt: 'hello',
    ...(signal ? { signal } : {}),
    registerAbortHandler() {}, async onProcessLaunched() {}, async onBackendSessionId() {},
    onStatusLine() {}, onEvent() {}, async onUsage() {},
    modelWindows: { resolve: () => ({}) }
  };
}

test('resolveToolCommand keeps desktop:false unchanged, prefers CLI, and falls back via fast sync identity check', t => {
  const home = makeTmp(t);
  const sysApps = join(home, 'sys-apps');
  const userApps = join(home, 'Applications');
  const inner = fakeChatGptCodex(sysApps);
  // Also place the outer shell script to prove we never return it.
  writeExec(join(sysApps, 'ChatGPT.app/Contents/Resources/codex-cli/bin/codex'), '#!/bin/sh\necho wrapper\n');

  let checks = 0;
  let fullChecks = 0;
  const verifySignature = () => { checks++; return true; };
  const verifyFull = async () => { fullChecks++; return true; };
  const base = {
    home, path: '', execPath: '', env: {}, system: [],
    applicationsDirs: [sysApps, userApps],
    platform: 'darwin',
    verifySignature,
    verifyFull
  };

  // Default desktop:false must ignore ChatGPT.app completely (preserves manager client discovery).
  assert.equal(resolveToolCommand('codex', base), null);
  assert.equal(detectToolBin('codex', base), '');
  assert.equal(checks, 0);
  assert.equal(fullChecks, 0);

  // desktop:true falls back to the signed inner executable without ever invoking full verification.
  assert.deepEqual(resolveToolCommand('codex', { ...base, desktop: true }), {
    command: inner, prefixArgs: [], source: 'chatgpt-app'
  });
  assert.equal(checks, 1);
  assert.equal(fullChecks, 0);

  // Second call hits the process cache (same path + dev/ino/mtime/size).
  assert.deepEqual(resolveToolCommand('codex', { ...base, desktop: true }), {
    command: inner, prefixArgs: [], source: 'chatgpt-app'
  });
  assert.equal(checks, 1);
  assert.equal(fullChecks, 0);

  // Modifying file size invalidates the cache and re-verifies.
  writeFileSync(inner, '#!/bin/sh\necho "codex-cli 0.181.0-updated"\n', { mode: 0o700 });
  assert.equal(resolveToolCommand('codex', { ...base, desktop: true }).command, inner);
  assert.equal(checks, 2);

  // Replacing the file with a new inode invalidates the cache even with identical content length.
  const sameContent = '#!/bin/sh\necho "codex-cli 0.181.0-updated"\n';
  unlinkSync(inner);
  writeFileSync(inner, sameContent, { mode: 0o700 });
  assert.equal(resolveToolCommand('codex', { ...base, desktop: true }).command, inner);
  assert.equal(checks, 3);

  // User's own CLI always wins over ChatGPT.app without invoking signature verification.
  const cliBin = writeExec(join(home, '.local/bin/codex'));
  assert.deepEqual(resolveToolCommand('codex', { ...base, desktop: true }), {
    command: cliBin, prefixArgs: [], source: 'cli'
  });
  assert.equal(checks, 3);
  assert.equal(fullChecks, 0);
});

test('resolveToolCommand caches explicit mismatch but never caches timeout/system error', t => {
  const home = makeTmp(t);
  const appDir = join(home, 'Applications');
  const inner = fakeChatGptCodex(appDir);
  const base = {
    home, path: '', execPath: '', env: {}, system: [],
    applicationsDirs: [appDir],
    platform: 'darwin',
    desktop: true
  };

  // Transient timeout ({ ok: false, cacheable: false }) is NOT cached; retry succeeds.
  let transientCalls = 0;
  const verifyTransient = () => {
    transientCalls++;
    if (transientCalls === 1) return { ok: false, cacheable: false };
    return { ok: true, cacheable: true };
  };
  assert.equal(resolveToolCommand('codex', { ...base, verifySignature: verifyTransient }), null);
  assert.deepEqual(resolveToolCommand('codex', { ...base, verifySignature: verifyTransient }), {
    command: inner, prefixArgs: [], source: 'chatgpt-app'
  });
  assert.equal(transientCalls, 2);
  // Now cached as true.
  assert.equal(resolveToolCommand('codex', { ...base, verifySignature: verifyTransient }).command, inner);
  assert.equal(transientCalls, 2);

  // Thrown system error is NOT cached; next call retries.
  let throwCalls = 0;
  const verifyThrowsOnce = () => {
    throwCalls++;
    if (throwCalls === 1) throw new Error('ETIMEDOUT');
    return true;
  };
  assert.equal(resolveToolCommand('codex', { ...base, verifySignature: verifyThrowsOnce }), null);
  assert.equal(resolveToolCommand('codex', { ...base, verifySignature: verifyThrowsOnce }).command, inner);
  assert.equal(throwCalls, 2);

  // Explicit mismatch ({ ok: false, cacheable: true }) IS cached.
  let mismatchCalls = 0;
  const verifyMismatch = () => { mismatchCalls++; return { ok: false, cacheable: true }; };
  assert.equal(resolveToolCommand('codex', { ...base, verifySignature: verifyMismatch }), null);
  assert.equal(resolveToolCommand('codex', { ...base, verifySignature: verifyMismatch }), null);
  assert.equal(mismatchCalls, 1);
});

test('resolveToolCommand rejects invalid layouts, symlinks, failed signatures, non-macOS, and never falls back for claude', t => {
  const home = makeTmp(t);
  const sysApps = join(home, 'sys-apps');
  const userApps = join(home, 'Applications');
  const verifyPass = () => true;
  const base = {
    home, path: '', execPath: '', env: {}, system: [],
    applicationsDirs: [sysApps, userApps],
    platform: 'darwin',
    desktop: true,
    verifySignature: verifyPass
  };

  // Unrecognized layout: only outer bin/codex wrapper exists.
  const wrapper = writeExec(join(sysApps, 'ChatGPT.app/Contents/Resources/codex-cli/bin/codex'));
  assert.equal(resolveToolCommand('codex', base), null);

  // Symlink at Contents/MacOS/codex pointing to the shell script is rejected.
  const innerPath = join(sysApps, CHATGPT_CODEX_REL);
  mkdirSync(dirname(innerPath), { recursive: true });
  symlinkSync(wrapper, innerPath);
  assert.equal(resolveToolCommand('codex', base), null);
  unlinkSync(innerPath);

  // Non-executable inner binary is rejected.
  writeExec(innerPath, '#!/bin/sh\n', 0o600);
  assert.equal(resolveToolCommand('codex', base), null);
  unlinkSync(innerPath);

  // Failed signature in /Applications falls through to ~/Applications; failed results are also cached.
  const badInner = fakeChatGptCodex(sysApps);
  const goodInner = fakeChatGptCodex(userApps);
  const seen = [];
  const verifySelective = p => {
    seen.push(p);
    if (p === badInner) return false;
    return p === goodInner;
  };
  assert.deepEqual(resolveToolCommand('codex', { ...base, verifySignature: verifySelective }), {
    command: goodInner, prefixArgs: [], source: 'chatgpt-app'
  });
  assert.deepEqual(seen, [badInner, goodInner]);
  // Both negative and positive results are cached.
  assert.equal(resolveToolCommand('codex', { ...base, verifySignature: verifySelective }).command, goodInner);
  assert.equal(seen.length, 2);

  // Non-macOS platform returns null.
  assert.equal(resolveToolCommand('codex', { ...base, platform: 'linux' }), null);

  // Claude desktop bundled binary is NEVER used, even with desktop:true.
  writeExec(join(home, 'Library/Application Support/Claude/claude-code/2.1.358/abc/claude.app/Contents/MacOS/claude'));
  assert.equal(resolveToolCommand('claude', base), null);
});

test('Codex backend probe/quota wait for full verification, and execute preserves sandbox and launch flags', async t => {
  const home = makeTmp(t);
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  const appDir = join(home, 'Applications');
  const argsLog = join(home, 'args.json');
  const inner = fakeChatGptCodex(appDir, fakeCodexExecScript({ argsLog }));

  const gate = deferred();
  let fullCalls = 0;
  const verifyFull = async () => {
    fullCalls++;
    return await gate.promise;
  };
  const resolveOpts = {
    home, path: '', execPath: '', env: {}, system: [],
    applicationsDirs: [appDir], platform: 'darwin',
    verifySignature: () => true,
    verifyFull
  };
  assert.deepEqual(resolveCodexCommand(resolveOpts), {
    command: inner, prefixArgs: [], source: 'chatgpt-app'
  });
  assert.equal(fullCalls, 0);

  const backend = createCodexBackend({ paths: getDataPaths(join(home, 'data')), resolveOpts });
  const probe = backend.probe();
  const quota = backend.readAccountLimits({});
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fullCalls, 1);
  gate.resolve(true);
  const probed = await probe;
  assert.equal(probed.available, true, probed.error);
  assert.equal(probed.bin, inner);
  assert.equal(probed.source, 'chatgpt-app');
  assert.equal(probed.version, 'codex-cli 0.180.0-alpha.5.1');

  const limits = await quota;
  assert.equal(limits.ok, true, JSON.stringify(limits));
  assert.equal(limits.mode, 'chatgpt');

  // Execute shares that same result.
  const res = await backend.execute(makeExecCtx(workspace));
  assert.equal(res.status, 'completed', res.errorMessage);
  assert.equal(res.finalText, 'desktop ok');
  assert.equal(fullCalls, 1);

  // Verify launch flags, sandbox, approval_policy, plugins and web_search are strictly preserved.
  const passedArgs = JSON.parse(execFileSync('/bin/cat', [argsLog], { encoding: 'utf8' }));
  assert.equal(passedArgs[0], 'exec');
  assert.ok(passedArgs.includes('--json'));
  assert.ok(passedArgs.includes('--skip-git-repo-check'));
  assert.ok(passedArgs.includes('approval_policy="never"'));
  assert.ok(passedArgs.includes('web_search="disabled"'));
  assert.ok(passedArgs.includes('plugins'));
  assert.ok(passedArgs.includes('multi_agent_v2'));
  const sandboxIdx = passedArgs.indexOf('-s');
  assert.ok(sandboxIdx >= 0 && passedArgs[sandboxIdx + 1] === 'read-only');
});

test('two concurrent execute tasks trigger full verification only once and share the in-flight Promise', async t => {
  const home = makeTmp(t);
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  const appDir = join(home, 'Applications');
  const spawnMarker = join(home, 'spawns.log');
  fakeChatGptCodex(appDir, fakeCodexExecScript({ spawnMarker }));

  const gate = deferred();
  let fullCalls = 0;
  const resolveOpts = {
    home, path: '', execPath: '', env: {}, system: [],
    applicationsDirs: [appDir], platform: 'darwin',
    verifySignature: () => true,
    verifyFull: async () => {
      fullCalls++;
      return await gate.promise;
    }
  };
  const backend = createCodexBackend({ paths: getDataPaths(join(home, 'data')), resolveOpts });

  const run1 = backend.execute(makeExecCtx(workspace, { runId: 'r_conc_1' }));
  const run2 = backend.execute(makeExecCtx(workspace, { runId: 'r_conc_2' }));

  // Give microtasks a chance to enter verifyDesktopCodex; neither child should have spawned yet.
  await new Promise(r => setTimeout(r, 20));
  assert.equal(fullCalls, 1);
  assert.equal(existsSync(spawnMarker), false);

  gate.resolve(true);
  const [res1, res2] = await Promise.all([run1, run2]);
  assert.equal(res1.status, 'completed', res1.errorMessage);
  assert.equal(res2.status, 'completed', res2.errorMessage);
  assert.equal(fullCalls, 1);
});

test('failed full verification does not spawn child process and fails with the expected message', async t => {
  const home = makeTmp(t);
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  const appDir = join(home, 'Applications');
  const spawnMarker = join(home, 'spawns.log');
  fakeChatGptCodex(appDir, fakeCodexExecScript({ spawnMarker }));

  let fullCalls = 0;
  const resolveOpts = {
    home, path: '', execPath: '', env: {}, system: [],
    applicationsDirs: [appDir], platform: 'darwin',
    verifySignature: () => true,
    verifyFull: async () => { fullCalls++; return false; }
  };
  const backend = createCodexBackend({ paths: getDataPaths(join(home, 'data')), resolveOpts });

  await assert.rejects(
    () => backend.execute(makeExecCtx(workspace, { runId: 'r_fail_sig' })),
    err => err?.code === 'codex-signature-invalid'
      && err?.message.includes('ChatGPT 自带的 Codex 没通过签名检查，请更新或重装 ChatGPT')
  );
  assert.equal(fullCalls, 1);
  assert.equal(existsSync(spawnMarker), false, 'child process must never be spawned when verification fails');

  // Explicit verification failure is cached so a second run fails without re-running codesign.
  await assert.rejects(
    () => backend.execute(makeExecCtx(workspace, { runId: 'r_fail_sig_2' })),
    err => err?.code === 'codex-signature-invalid'
  );
  assert.equal(fullCalls, 1);
  assert.equal(existsSync(spawnMarker), false);
});

test('cancellation during full verification wait stops immediately without spawning child process', async t => {
  const home = makeTmp(t);
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  const appDir = join(home, 'Applications');
  const spawnMarker = join(home, 'spawns.log');
  fakeChatGptCodex(appDir, fakeCodexExecScript({ spawnMarker }));

  const gate = deferred();
  let fullCalls = 0;
  const resolveOpts = {
    home, path: '', execPath: '', env: {}, system: [],
    applicationsDirs: [appDir], platform: 'darwin',
    verifySignature: () => true,
    verifyFull: async () => { fullCalls++; return await gate.promise; }
  };
  const backend = createCodexBackend({ paths: getDataPaths(join(home, 'data')), resolveOpts });

  const ac = new AbortController();
  const abortedRun = backend.execute(makeExecCtx(workspace, { runId: 'r_abort_1', signal: ac.signal }));
  const healthyRun = backend.execute(makeExecCtx(workspace, { runId: 'r_keep_2' }));

  await new Promise(r => setTimeout(r, 20));
  assert.equal(fullCalls, 1);
  assert.equal(existsSync(spawnMarker), false);

  // Abort the first run while verification is still pending: it must reject immediately.
  ac.abort();
  await assert.rejects(() => abortedRun, err => err?.code === 'aborted');
  assert.equal(existsSync(spawnMarker), false, 'aborted run must not spawn child process');

  // The concurrent non-aborted run still completes once the shared verification resolves.
  gate.resolve(true);
  const healthyRes = await healthyRun;
  assert.equal(healthyRes.status, 'completed', healthyRes.errorMessage);
  assert.equal(fullCalls, 1);
});

test('verifyDesktopCodex does not cache timeout or system errors', async t => {
  const home = makeTmp(t);
  const appDir = join(home, 'Applications');
  const inner = fakeChatGptCodex(appDir);

  let attempts = 0;
  const flakyFull = async () => {
    attempts++;
    if (attempts === 1) return { ok: false, cacheable: false };
    if (attempts === 2) throw new Error('spawn EAGAIN');
    return { ok: true, cacheable: true };
  };

  assert.equal(await verifyDesktopCodex(inner, { platform: 'darwin', verifyFull: flakyFull }), false);
  assert.equal(await verifyDesktopCodex(inner, { platform: 'darwin', verifyFull: flakyFull }), false);
  assert.equal(await verifyDesktopCodex(inner, { platform: 'darwin', verifyFull: flakyFull }), true);
  assert.equal(attempts, 3);
  // Cached once cacheable result succeeds.
  assert.equal(await verifyDesktopCodex(inner, { platform: 'darwin', verifyFull: flakyFull }), true);
  assert.equal(attempts, 3);
});

test('checkLogins returns source, fixApp for signed-out ChatGPT.app codex, and separates timeout from signed-out', async t => {
  const home = makeTmp(t);
  const appDir = join(home, 'Applications');
  const env = { HOME: home, PATH: '' };
  const baseOpts = {
    env, settings: {}, applicationsDirs: [appDir], platform: 'darwin',
    verifySignature: () => true,
    verifyFull: async () => true,
    resolveCommand: (tool, opts) => resolveToolCommand(tool, { ...opts, system: [], execPath: '' })
  };

  // Signed-out ChatGPT.app codex -> fixApp: 'ChatGPT', no fix command.
  fakeChatGptCodex(appDir, '#!/bin/sh\necho "Not logged in" >&2\nexit 1\n');
  const signedOut = await checkLogins(baseOpts);
  assert.deepEqual(signedOut, {
    codex: { loggedIn: false, source: 'chatgpt-app', fixApp: 'ChatGPT' }
  });
  assert.equal('fix' in signedOut.codex, false);

  // Signed-in ChatGPT.app codex -> loggedIn: true, source: 'chatgpt-app'.
  fakeChatGptCodex(appDir, '#!/bin/sh\necho "Logged in using ChatGPT" >&2\nexit 0\n');
  assert.deepEqual(await checkLogins(baseOpts), {
    codex: { loggedIn: true, source: 'chatgpt-app' }
  });

  // Timeout on ChatGPT.app codex -> loggedIn: null, timedOut: true (distinct from signed-out).
  fakeChatGptCodex(appDir, '#!/bin/sh\n/bin/sleep 5\n');
  assert.deepEqual(await checkLogins({ ...baseOpts, timeoutMs: 250 }), {
    codex: { loggedIn: null, timedOut: true, source: 'chatgpt-app' }
  });
});

test('detectClientCandidates includes codex when only ChatGPT.app is installed and deduplicates with CLI', () => {
  const onlyChatGpt = detectClientCandidates({
    paths: { ChatGPT: '/Applications/ChatGPT.app' },
    configs: {}
  });
  assert.deepEqual(onlyChatGpt.detectedClients, ['codex']);
  assert.deepEqual(onlyChatGpt.candidates, ['codex']);
  assert.ok(onlyChatGpt.recommendedCommands.includes('tensa install --codex'));

  const both = detectClientCandidates({
    paths: { codex: '/opt/homebrew/bin/codex', ChatGPT: '/Applications/ChatGPT.app' },
    configs: { codex: { exists: true } }
  });
  assert.deepEqual(both.detectedClients, ['codex']);

  const none = detectClientCandidates({ paths: {}, configs: {} });
  assert.deepEqual(none.detectedClients, []);
});

const realChatGptBinary = ['/Applications', join(homedir(), 'Applications')]
  .map(dir => join(dir, CHATGPT_CODEX_REL))
  .find(p => existsSync(p));

test('host check (only when ChatGPT.app is installed): discovery, full verification and read-only --version',
  { skip: process.platform !== 'darwin' || !realChatGptBinary }, async t => {
    const emptyHome = makeTmp(t, 'tensa-real-chatgpt-');
    const opts = {
      home: emptyHome, path: '', execPath: '', env: {}, system: [], desktop: true
    };
    const tFirst = performance.now();
    const resolved = resolveToolCommand('codex', opts);
    const firstMs = performance.now() - tFirst;
    assert.ok(resolved, 'real ChatGPT.app codex binary should pass fast codesign identity check');
    assert.equal(resolved.source, 'chatgpt-app');
    assert.equal(resolved.command, realpathSync(realChatGptBinary));
    assert.deepEqual(resolved.prefixArgs, []);
    assert.ok(firstMs < 2500, `expected fast identity check < 2500ms, got ${firstMs.toFixed(1)}ms`);

    // Second call should hit in-process cache and finish almost immediately.
    const t0 = performance.now();
    const cached = resolveToolCommand('codex', opts);
    const elapsedMs = performance.now() - t0;
    assert.deepEqual(cached, resolved);
    assert.ok(elapsedMs < 200, `expected cached lookup < 200ms, got ${elapsedMs.toFixed(1)}ms`);

    assert.equal(await verifyDesktopCodex(resolved.command), true);
    // Read-only --version invocation (never dispatches tasks or modifies auth).
    const ver = execFileSync(resolved.command, ['--version'], {
      env: { HOME: emptyHome, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 5000
    }).trim();
    assert.match(ver, /\bcodex\b|\d+\.\d+\.\d+/i);
  });

test('C1 no desktop process before verification or after failure, including login, history, quota and version',async t=>{
  const home=makeTmp(t), spawnMarker=join(home,'spawned');
  const command=fakeChatGptCodex(home,fakeCodexExecScript({spawnMarker}));
  const gate=deferred();
  let calls=0;
  const verifyFull=()=>{calls++;return gate.promise};
  const backend=createCodexBackend({resolveOpts:{home,path:'',execPath:'',env:{},system:[],applicationsDirs:[home],
    platform:'darwin',verifySignature:()=>true,verifyFull}});
  const pending=Promise.all([backend.probe(),backend.readAccountLimits({}),backend.history({platforms:{codex:{enabled:true}}}),
    checkLogins({env:{HOME:home,PATH:''},platform:'darwin',verifyFull,resolveCommand:key=>key==='codex'?command:null})]);
  await new Promise(resolve=>setTimeout(resolve,100));
  gate.resolve(false);
  const [probe,quota,history,login]=await pending;
  assert.equal(existsSync(spawnMarker),false);
  assert.equal(calls,1);
  assert.equal(probe.available,false);
  assert.match(probe.error,/签名/);
  assert.equal(quota.code,'codex-signature-invalid');
  assert.match(history.reason,/签名/);
  assert.match(login.codex.error,/签名/);
});

test('C2 passive probes skip an unused bundled Codex, active checks and previously used Codex proceed',async t=>{
  const home=makeTmp(t), spawnMarker=join(home,'spawned');
  fakeChatGptCodex(home,fakeCodexExecScript({spawnMarker}));
  const backend=createCodexBackend({resolveOpts:{home,path:'',execPath:'',env:{},system:[],applicationsDirs:[home],
    platform:'darwin',verifySignature:()=>true,verifyFull:async()=>true}});
  let used=false;
  const opts={hasPriorUse:async()=>used};
  assert.ok((await backend.probe({},opts)).skipped);
  assert.ok((await backend.readAccountLimits({},opts)).skipped);
  assert.equal(existsSync(spawnMarker),false);
  assert.ok((await backend.probe()).available);
  used=true;
  assert.ok((await backend.readAccountLimits({},opts)).ok);
});

test('C2 orchestrator checks Codex history for automatic probes and quota without blocking a concurrent manual request',async t=>{
  const { Orchestrator }=await import('../src/core/orchestrator.mjs');
  const { EventBus }=await import('../src/core/event-bus.mjs');
  const { SettingsStore }=await import('../src/shared/profiles.mjs');
  const home=makeTmp(t), spawnMarker=join(home,'spawned');
  fakeChatGptCodex(home,fakeCodexExecScript({spawnMarker}));
  const paths=getDataPaths(join(home,'data'));
  const codex=createCodexBackend({paths,resolveOpts:{home,path:'',execPath:'',env:{},system:[],
    applicationsDirs:[home],platform:'darwin',verifyFull:async()=>true}});
  let history=[];
  const db={call:async(method,params)=>{
    assert.equal(method,'listSessions');
    assert.deepEqual(params,{backend:'codex',limit:1});
    return {sessions:history};
  }};
  const orch=new Orchestrator({db,eventBus:new EventBus(db),settingsStore:new SettingsStore(paths.settingsJson),paths,
    backends:{codex},codexAccountSync:{watch:false,fingerprinter:{read:()=>null}}});
  t.after(()=>orch.shutdown());
  assert.ok((await orch.probeBackends()).codex.skipped);
  const auto=orch.codexQuotaSync.requestProbe({reason:'health'});
  const manual=orch.refreshBackendQuota({backend:'codex',force:true});
  assert.equal((await auto).code,'unused-desktop');
  assert.equal((await manual).quotaSync.state,'synced');
  assert.ok((await orch.probeBackends({active:true})).codex.available);
  unlinkSync(spawnMarker);
  orch.probeCache={ts:0,value:null};
  history=[{backend:'codex',status:'archived'}];
  assert.ok((await orch.probeBackends()).codex.available);
  assert.ok(existsSync(spawnMarker));
});
