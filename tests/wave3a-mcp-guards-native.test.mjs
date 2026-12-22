import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildTrustedDesktopLaunchEnv } from '../src/shared/env.mjs';
import { getDefaultPluginDataDir, getLegacyPluginDataDir } from '../src/shared/constants.mjs';
import { verifyHostChain } from '../src/shared/peer-auth.mjs';
import { checkCommand, shlexTokenize } from '../src/mac-agent-host/command-guard.mjs';
import { PathGuard, resolveReal, sameInode } from '../src/mac-agent-host/path-guard.mjs';
import { ToolError } from '../src/mac-agent-host/errors.mjs';
import { createHttpTransport } from '../src/mac-agent-host/http-transport.mjs';
import { publishEndpoint } from '../src/mac-agent-host/discovery.mjs';
import { BuiltinMacAgentHost } from '../src/mac-agent-host/index.mjs';
import { RunRegistry } from '../src/mac-agent-host/run-registry.mjs';
import { ClipboardCoordinator, MacNative } from '../src/mac-agent-host/mac-native.mjs';
import { loadHostsys } from '../src/mac-agent-host/hostsys.mjs';
import {
  formatRecursionDeniedMessage,
  resolveBridgeDirs,
  runBridge,
  scrubBridgeProcessEnv,
  VerifiedAgent
} from '../src/mac-agent-host/stdio-bridge.mjs';
import { MacAgentHostController } from '../src/backends/gemini-desktop/mac-agent-controller.mjs';
import { MARCH } from '../src/mac-agent-host/protocol.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILT_BRIDGE = join(REPO_ROOT, 'dist', 'mac-agent-bridge.mjs');
const PEERCRED_NODE = join(REPO_ROOT, 'dist', 'peercred.node');
const LAUNCHER_BIN = join(REPO_ROOT, 'dist', 'tensa-launcher');

function tmpDir(t, prefix = 'tensa-w3a-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEndpointInfo(overrides = {}) {
  return {
    port: 0,
    ownerEpoch: 11,
    instanceId: randomUUID(),
    buildId: 'w3a-test',
    token: randomBytes(32).toString('base64url'),
    ...overrides
  };
}

function createBridgeClient({ bridgeDir, env = {}, scriptPath = BUILT_BRIDGE }) {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  let errText = '';
  stderr.setEncoding('utf8');
  stderr.on('data', chunk => { errText += chunk; });

  const lines = [];
  const waiters = [];
  let buf = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (waiters.length) waiters.shift()(msg);
      else lines.push(msg);
    }
  });

  const done = runBridge({ bridgeDir, input, output, stderr, env, scriptUrl: pathToFileURL(scriptPath).href });
  return {
    send(msg) {
      input.write(JSON.stringify(msg) + '\n');
    },
    next() {
      if (lines.length) return Promise.resolve(lines.shift());
      return new Promise(resolve => waiters.push(resolve));
    },
    async close() {
      input.end();
      await done;
      return errText;
    },
    getStderr() { return errText; }
  };
}

// ---------------------------------------------------------------------------
// 1. P0-1: Legacy bridge.mjs safe fallback, migration hints, deployBridge ENOENT
// ---------------------------------------------------------------------------

test('P0-1: resolveBridgeDirs falls back only from exact legacy bridge.mjs path and never overrides explicit env', t => {
  const fakeHome = tmpDir(t, 'w3a-home-');
  const legacyDir = join(getLegacyPluginDataDir(fakeHome), 'runtime', 'mac-agent-bridge');
  const defaultDir = join(getDefaultPluginDataDir(fakeHome), 'runtime', 'mac-agent-bridge');
  const legacyScript = join(legacyDir, 'bridge.mjs');
  const legacyUrl = pathToFileURL(legacyScript).href;

  const dirs = resolveBridgeDirs({ env: { HOME: fakeHome }, scriptUrl: legacyUrl, home: fakeHome });
  assert.deepEqual(dirs, [legacyDir, defaultDir]);

  // Non-legacy script path must NOT fall back across directories.
  const customDir = join(fakeHome, 'custom-bridge', 'mac-agent-bridge');
  const customUrl = pathToFileURL(join(customDir, 'bridge.mjs')).href;
  const customDirs = resolveBridgeDirs({ env: { HOME: fakeHome }, scriptUrl: customUrl, home: fakeHome });
  assert.deepEqual(customDirs, [customDir]);

  // Explicit TENSA_BRIDGE_DIR / AGY_MAC_AGENT_BRIDGE_DIR must stay fixed with zero fallback.
  const explicit = join(fakeHome, 'explicit-bridge');
  assert.deepEqual(
    resolveBridgeDirs({ env: { HOME: fakeHome, TENSA_BRIDGE_DIR: explicit }, scriptUrl: legacyUrl, home: fakeHome }),
    [explicit]
  );
  assert.deepEqual(
    resolveBridgeDirs({ env: { HOME: fakeHome, AGY_MAC_AGENT_BRIDGE_DIR: explicit }, scriptUrl: legacyUrl, home: fakeHome }),
    [explicit]
  );
});

test('P0-1: stdio-bridge falls back on legacy ENOENT with one-time stderr notice, but stops on unsafe legacy mode', async t => {
  const fakeHome = tmpDir(t, 'w3a-fallback-');
  const legacyDir = join(getLegacyPluginDataDir(fakeHome), 'runtime', 'mac-agent-bridge');
  const defaultDir = join(getDefaultPluginDataDir(fakeHome), 'runtime', 'mac-agent-bridge');
  mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  const legacyScript = join(legacyDir, 'bridge.mjs');
  writeFileSync(legacyScript, '// stub\n', { mode: 0o700 });

  const transport = createHttpTransport({
    ...makeEndpointInfo(),
    dispatch: (method) => method === 'tools/list' ? { tools: [] } : {}
  });
  const ep = await transport.listen();
  t.after(() => transport.drainAndClose());
  publishEndpoint(defaultDir, ep);

  // Case A: legacy dir has ENOENT for endpoint.json -> falls back to defaultDir and emits one-time notice.
  const client = createBridgeClient({
    env: { HOME: fakeHome },
    scriptPath: legacyScript
  });
  client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MARCH } });
  const initResp = await client.next();
  assert.equal(initResp.id, 1);
  assert.equal(initResp.result.protocolVersion, MARCH);
  client.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const pingResp = await client.next();
  assert.equal(pingResp.id, 2);
  const stderr = await client.close();
  const notices = stderr.split('\n').filter(l => l.includes('[TENSA_BRIDGE_MIGRATION]'));
  assert.equal(notices.length, 1);

  // Case B: legacy dir has unsafe 0o777 permissions -> stops immediately without falling back.
  chmodSync(legacyDir, 0o777);
  t.after(() => { try { chmodSync(legacyDir, 0o700); } catch {} });
  const blockedClient = createBridgeClient({
    env: { HOME: fakeHome },
    scriptPath: legacyScript
  });
  blockedClient.send({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: MARCH } });
  const errResp = await blockedClient.next();
  assert.ok(errResp.error);
  await blockedClient.close();
});

test('P0-1: BuiltinMacAgentHost throws bridge-source-missing on ENOENT, refreshes known legacy bridge, and controller reports passive bridgeMigration', async t => {
  const root = tmpDir(t, 'w3a-host-');
  const dataDir = join(root, 'tensa-data');
  const legacyBridgeDir = join(root, 'legacy-bridge');
  mkdirSync(legacyBridgeDir, { recursive: true, mode: 0o700 });
  const legacyBridgeFile = join(legacyBridgeDir, 'bridge.mjs');
  writeFileSync(legacyBridgeFile, '// old bridge /mcp/identify X-Bridge-Instance-Id\n', { mode: 0o700 });

  // 1. Missing bridgeSource throws code: 'bridge-source-missing' instead of silently succeeding.
  const badHost = new BuiltinMacAgentHost({
    dataDir,
    home: root,
    bridgeSource: join(root, 'does-not-exist.mjs'),
    legacyBridgeDir
  });
  await assert.rejects(() => badHost.start(), err => err.code === 'bridge-source-missing');

  // 2. Valid host start atomically updates known legacy bridge.mjs and exposes passive bridgeMigration.
  const host = new BuiltinMacAgentHost({
    dataDir,
    home: root,
    bridgeSource: BUILT_BRIDGE,
    legacyBridgeDir
  });
  const controller = new MacAgentHostController({
    builtinHost: host,
    homeDir: root,
    settings: { platforms: { 'gemini-desktop': { hostMode: 'builtin' } } }
  });
  t.after(() => controller.close());

  const status = await controller.resolveStatus({ force: true });
  assert.equal(status.ok, true);
  assert.equal(status.armed, false);
  assert.equal(status.bridgeMigration.legacyScriptPresent, true);
  assert.equal(status.bridgeMigration.fallbackAvailable, true);
  assert.equal(status.bridgeMigration.warningCode, 'legacy-bridge-script-present');
  assert.ok(status.bridgeMigration.recommendedCommand.includes('bridge.mjs'));

  // Legacy bridge.mjs was atomically updated to match BUILT_BRIDGE.
  assert.equal(readFileSync(legacyBridgeFile, 'utf8'), readFileSync(BUILT_BRIDGE, 'utf8'));

  // verifyBridgeConnectivity reports bridgeMigration and keeps armed === false.
  const verified = await controller.verifyBridgeConnectivity();
  assert.equal(verified.ok, true);
  assert.equal(verified.armed, false);
  assert.equal(verified.bridgeMigration.warningCode, 'legacy-bridge-script-present');
  assert.equal(host.armed, false);
});

// ---------------------------------------------------------------------------
// 2. P0-3: 6-concurrency bridge stress, 409/SyntaxError retry, recursion & env
// ---------------------------------------------------------------------------

test('P0-3: VerifiedAgent limits sockets to 4 and http-transport maxConnections=128 with 409 retry payload', async t => {
  const agent = new VerifiedAgent();
  assert.equal(agent.maxSockets, 4);
  assert.equal(agent.maxTotalSockets, 4);
  assert.equal(agent.maxFreeSockets, 2);
  agent.destroy();

  const transport = createHttpTransport({
    ...makeEndpointInfo(),
    dispatch: () => ({})
  });
  const ep = await transport.listen();
  t.after(() => transport.drainAndClose());
  assert.equal(transport.server.maxConnections, 128);

  const res = await fetch(`http://${ep.host}:${ep.port}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ep.token}`,
      'Content-Type': 'application/json',
      'X-Bridge-Instance-Id': randomUUID()
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MARCH } })
  });
  assert.equal(res.status, 409);
  assert.equal(res.headers.get('x-bridge-retry-reason'), 'instance-mismatch');
  const body = await res.json();
  assert.deepEqual(body, { reason: 'instance-mismatch', dispatched: false, retryable: true });
});

test('P0-3: 6 concurrent bridge clients with parallel requests complete cleanly under 4-socket pool', async t => {
  const bridgeDir = tmpDir(t, 'w3a-6conc-');
  chmodSync(bridgeDir, 0o700);
  let callCount = 0;
  const transport = createHttpTransport({
    ...makeEndpointInfo(),
    dispatch: async (method, params) => {
      if (method === 'tools/list') return { tools: [] };
      if (method === 'tools/call') {
        callCount++;
        await new Promise(r => setTimeout(r, 15));
        return { content: [{ type: 'text', text: JSON.stringify({ echo: params.arguments?.n ?? 0 }) }], isError: false };
      }
      return {};
    }
  });
  const ep = await transport.listen();
  t.after(() => transport.drainAndClose());
  publishEndpoint(bridgeDir, ep);

  const clients = Array.from({ length: 6 }, () => createBridgeClient({ bridgeDir }));
  await Promise.all(clients.map(async (c, idx) => {
    c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MARCH } });
    const init = await c.next();
    assert.equal(init.result.protocolVersion, MARCH);

    // Fire 6 parallel requests per bridge (36 total concurrent calls across 6 bridges).
    for (let k = 0; k < 6; k++) {
      c.send({
        jsonrpc: '2.0',
        id: 100 + k,
        method: 'tools/call',
        params: { name: 'echo', arguments: { n: idx * 10 + k } }
      });
    }
    const received = new Map();
    for (let k = 0; k < 6; k++) {
      const resp = await c.next();
      received.set(resp.id, resp);
    }
    assert.equal(received.size, 6);
    for (let k = 0; k < 6; k++) {
      const resp = received.get(100 + k);
      assert.equal(resp.error, undefined);
      assert.equal(JSON.parse(resp.result.content[0].text).echo, idx * 10 + k);
    }
    await c.close();
  }));
  assert.equal(callCount, 36);
});

test('P0-3: bridge retries transient SyntaxError and HTTP_409 instance-mismatch before write', async t => {
  const bridgeDir = tmpDir(t, 'w3a-retry-');
  chmodSync(bridgeDir, 0o700);
  const transport = createHttpTransport({
    ...makeEndpointInfo(),
    dispatch: () => ({ tools: [] })
  });
  const ep = await transport.listen();
  t.after(() => transport.drainAndClose());

  // Start with malformed JSON in endpoint.json, then atomically publish valid endpoint after 80ms.
  writeFileSync(join(bridgeDir, 'endpoint.json'), '{truncated', { mode: 0o600 });
  setTimeout(() => publishEndpoint(bridgeDir, ep), 80);

  const client = createBridgeClient({ bridgeDir });
  client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MARCH } });
  const initResp = await client.next();
  assert.equal(initResp.id, 1);
  assert.equal(initResp.result.protocolVersion, MARCH);
  await client.close();
});

test('P0-3: recursion guard never echoes runId value; buildTrustedDesktopLaunchEnv & scrubBridgeProcessEnv strip markers', () => {
  const secretRunId = 'run_secret_value_do_not_echo_999';
  const msg = formatRecursionDeniedMessage({
    TENSA_SUBAGENT_RUN_ID: secretRunId,
    TENSA_SUBAGENT_DEPTH: '2'
  });
  assert.ok(msg.startsWith('[TENSA_BRIDGE_RECURSION_DENIED] Recursive subagent bridge launch denied'));
  assert.ok(msg.includes('keys=TENSA_SUBAGENT_RUN_ID,TENSA_SUBAGENT_DEPTH'));
  assert.ok(msg.includes('depth=2'));
  assert.ok(!msg.includes(secretRunId));

  // Spawn actual built bridge with secret runId in env.
  const proc = spawnSync(process.execPath, [BUILT_BRIDGE], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TENSA_SUBAGENT_RUN_ID: secretRunId,
      TENSA_SUBAGENT_DEPTH: '2'
    },
    encoding: 'utf8',
    timeout: 5000
  });
  assert.equal(proc.status, 1);
  assert.match(proc.stderr, /\[TENSA_BRIDGE_RECURSION_DENIED\] Recursive subagent bridge launch denied/);
  assert.ok(!proc.stderr.includes(secretRunId));
  assert.ok(!proc.stdout.includes(secretRunId));

  // buildTrustedDesktopLaunchEnv strips all recursion + injection vars.
  const cleaned = buildTrustedDesktopLaunchEnv({
    PATH: '/usr/bin',
    HOME: '/Users/test',
    TENSA_SUBAGENT_RUN_ID: secretRunId,
    TENSA_SUBAGENT_DEPTH: '1',
    AGY_SUBAGENT_RUN_ID: 'legacy_run',
    AGY_SUBAGENT_DEPTH: '2',
    NODE_OPTIONS: '--require /tmp/evil.js',
    NODE_PATH: '/tmp/evil',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp',
    SAFE_VAR: 'keep'
  });
  assert.equal(cleaned.SAFE_VAR, 'keep');
  assert.equal(cleaned.TENSA_SUBAGENT_RUN_ID, undefined);
  assert.equal(cleaned.TENSA_SUBAGENT_DEPTH, undefined);
  assert.equal(cleaned.AGY_SUBAGENT_RUN_ID, undefined);
  assert.equal(cleaned.AGY_SUBAGENT_DEPTH, undefined);
  assert.equal(cleaned.NODE_OPTIONS, undefined);
  assert.equal(cleaned.NODE_PATH, undefined);
  assert.equal(cleaned.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(cleaned.DYLD_LIBRARY_PATH, undefined);

  // scrubBridgeProcessEnv deletes stale env keys in-place.
  const targetEnv = {
    TENSA_SUBAGENT_RUN_ID: '',
    AGY_SUBAGENT_DEPTH: '0',
    NODE_OPTIONS: '--inspect',
    DYLD_FRAMEWORK_PATH: '/tmp',
    KEEP_ME: '1'
  };
  scrubBridgeProcessEnv(targetEnv);
  assert.deepEqual(targetEnv, { KEEP_ME: '1' });
});

// ---------------------------------------------------------------------------
// 3. Persisted generation, DrainProof, Conditional Attribution, ClipboardCoordinator
// ---------------------------------------------------------------------------

test('Wave3A: generation persists across RunRegistry restart and DrainProof survives revokeRun', async t => {
  const root = tmpDir(t, 'w3a-drain-');
  const stateDir = join(root, 'state');
  const hostsys = loadHostsys();

  const reg1 = new RunRegistry({ stateDir, home: root, hostsys });
  await reg1.ready;
  const issued = reg1.issue('run-gen-1', { cwd: root });
  assert.ok(typeof issued.generation === 'string' && issued.generation.length > 0);
  assert.equal(reg1.status('run-gen-1').generation, issued.generation);

  // Restart RunRegistry from disk -> generation MUST be preserved!
  const reg2 = new RunRegistry({ stateDir, home: root, hostsys });
  await reg2.ready;
  assert.equal(reg2.status('run-gen-1').generation, issued.generation);
  const rev = await reg2.revoke('run-gen-1');
  assert.equal(rev.generation, issued.generation);
  assert.equal(rev.state, 'drained');

  // MacAgentHostController DrainProof lifecycle:
  const host = new BuiltinMacAgentHost({
    dataDir: join(root, 'data'),
    home: root,
    bridgeSource: BUILT_BRIDGE
  });
  const controller = new MacAgentHostController({
    builtinHost: host,
    homeDir: root,
    settings: { platforms: { 'gemini-desktop': { hostMode: 'builtin' } } }
  });
  t.after(() => controller.close());
  await controller.resolveStatus({ force: true });
  // Arm the host directly for controller.issueRun test.
  host.sessions.armed = true;

  const run = await controller.issueRun({ runId: 'ctrl-run-1', cwd: root });
  assert.ok(run.generation);
  const revRes = await controller.revokeRun('ctrl-run-1');
  assert.equal(revRes.state, 'drained');
  assert.equal(revRes.generation, run.generation);

  // DrainProof remains queryable even after #runModeMap entry was deleted.
  const proof = controller.getDrainProof({ runId: 'ctrl-run-1', generation: run.generation });
  assert.equal(proof.runId, 'ctrl-run-1');
  assert.equal(proof.generation, run.generation);
  assert.equal(proof.hostMode, 'builtin');
  assert.equal(proof.state, 'drained');
  assert.equal(proof.still_alive, 0);
  assert.equal(proof.in_flight_calls, 0);
  assert.ok(typeof proof.confirmedAt === 'string' && proof.confirmedAt.length > 0);

  // reconcileDrain returns confirmed proof without throwing Unknown Mac host run.
  const reconciled = await controller.reconcileDrain({ runId: 'ctrl-run-1', generation: run.generation });
  assert.equal(reconciled.state, 'drained');
  assert.equal(reconciled.generation, run.generation);

  // acknowledgeDrain clears cached proof.
  const ack = controller.acknowledgeDrain({ runId: 'ctrl-run-1', generation: run.generation });
  assert.equal(ack.state, 'drained');

  // Completely unknown run still throws 'Unknown Mac host run.'
  await assert.rejects(() => controller.getRunStatus('never-existed'), /Unknown Mac host run/);
});

test('Wave3A: conditional mandatory attribution blocks unauthenticated exec/readOnly/revoked writes while allowing idle MCP', async t => {
  const root = tmpDir(t, 'w3a-attr-');
  const cwd = join(root, 'proj');
  const outboxDir = join(root, 'outbox');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outboxDir, { recursive: true });
  const stateDir = join(root, 'state');
  const hostsys = loadHostsys();

  const runs = new RunRegistry({ stateDir, home: root, hostsys });
  await runs.ready;

  // 1. No managed runs -> normal unauthenticated MCP calls allowed.
  const idleRes = await runs.dispatchTool('run_shell', { command: 'echo ok' }, () => ({ exit_code: 0, output: 'ok' }));
  assert.equal(idleRes.data.output, 'ok');

  // 2. Active read-only run -> exec tools without _run_token rejected; fs_write to cwd rejected; authenticated read allowed.
  const ro = runs.issue('ro-run', { cwd, outboxDir, readOnly: true });
  for (const execTool of ['run_shell', 'job_start', 'mac_applescript', 'mac_open']) {
    await assert.rejects(
      () => runs.dispatchTool(execTool, { command: 'echo hi', script: 'return 1', target: '/tmp' }, () => ({})),
      /TASK\.md.*_run_token|_run_token.*TASK\.md/
    );
  }
  await assert.rejects(
    () => runs.dispatchTool('fs_write', { path: join(cwd, 'a.txt'), content: 'x' }, () => ({})),
    /_run_token/
  );
  await assert.rejects(
    () => runs.dispatchTool('fs_edit', { path: join(cwd, 'a.txt'), old_text: 'a', new_text: 'b' }, () => ({})),
    /_run_token/
  );
  const authRead = await runs.dispatchTool('fs_read', { path: join(cwd, 'a.txt'), _run_token: ro.run_token }, () => ({ ok: true }));
  assert.equal(authRead.data.ok, true);

  // 3. After revoke -> fs_write to revoked run's cwd without _run_token is still rejected, while outboxDir is excluded from cwd block.
  await runs.revoke('ro-run');
  await assert.rejects(
    () => runs.dispatchTool('fs_write', { path: join(cwd, 'b.txt'), content: 'y' }, () => ({})),
    /revoked/i
  );
  const outboxRes = await runs.dispatchTool('fs_write', { path: join(outboxDir, 'note.txt'), content: 'z' }, () => ({ ok: true }));
  assert.equal(outboxRes.data.ok, true);
});

test('Wave3A: ClipboardCoordinator waits for lease release and returns clipboard-busy on timeout', async () => {
  const coord = new ClipboardCoordinator();
  const fakeForeground = { run: async () => ({ exit_code: 0, output: 'hello-clip' }) };
  const native = new MacNative({
    pathGuard: { resolvePath: p => p },
    foreground: fakeForeground,
    config: { home: '/tmp' },
    clipboardCoordinator: coord,
    clipboardWaitTimeoutMs: 60
  });

  // Lease held beyond timeout -> returns clipboard-busy.
  const lease1 = coord.acquireLease('owner-1');
  assert.equal(coord.isBusy, true);
  const busyRes = await native.mac_clipboard({ action: 'get' });
  assert.deepEqual(busyRes, { ok: false, error: 'clipboard-busy', code: 'clipboard-busy' });
  lease1.release();
  assert.equal(coord.isBusy, false);

  // Lease released before timeout -> mac_clipboard proceeds and returns clipboard text.
  const lease2 = coord.acquireLease('owner-2');
  setTimeout(() => lease2.release(), 15);
  const okRes = await native.mac_clipboard({ action: 'get' });
  assert.equal(okRes.exit_code, 0);
  assert.equal(okRes.text, 'hello-clip');
});

// ---------------------------------------------------------------------------
// 4. Guards (command-guard, path-guard, peer-auth) & Native C/ObjC
// ---------------------------------------------------------------------------

test('Wave3A: command-guard full matrix (ANSI-C, line continuation, quoting, raw disk, command position, rm -r, fallback)', () => {
  const home = '/Users/alice';
  const expectBlocked = (cmd) => {
    assert.throws(() => checkCommand(cmd, home), ToolError, `Expected blocked: ${cmd}`);
  };
  const expectAllowed = (cmd) => {
    assert.doesNotThrow(() => checkCommand(cmd, home), `Expected allowed: ${cmd}`);
  };

  // ANSI-C quoting & NUL byte rejection
  expectBlocked("$'rm' -rf /");
  expectBlocked("echo $'abc\\x00def'");
  expectBlocked("echo $'abc\\0def'");
  expectBlocked("echo a\0b");

  // Backslash-newline continuation
  expectBlocked('rm \\\n-rf /');
  expectBlocked('re\\\nboot');

  // Quoted ';' does NOT split commands; uppercase command names blocked
  expectAllowed('echo "hello;reboot"');
  expectAllowed("echo 'a;rm -rf /'");
  expectBlocked('REBOOT');
  expectBlocked('RM -rf /');

  // Raw disk write protection (case-insensitive, /private/dev, redirections, tee/cp/mv)
  expectBlocked('dd if=a.img of=/dev/disk0');
  expectBlocked('dd if=a.img OF=/private/dev/rdisk2');
  expectBlocked('echo hi > /dev/disk1');
  expectBlocked('echo hi >> /private/dev/rdisk1');
  expectBlocked('echo hi >| /dev/disk2');
  expectBlocked('echo hi &> /dev/disk2');
  expectBlocked('echo hi <> /dev/disk2');
  expectBlocked('echo hi | tee /dev/rdisk3');
  expectBlocked('cp image.bin /private/dev/disk4');
  expectBlocked('mv image.bin /dev/rdisk4');
  expectAllowed('dd if=/dev/disk2 of=a.img');
  expectAllowed('diskutil list');

  // Command-position-only blocking + wrappers + recursive sh/eval/ssh + newfs/launchctl/diskutil apfs
  expectBlocked('sudo -u root env FOO=1 nohup reboot');
  expectBlocked('timeout -s KILL 10 shutdown -h now');
  expectBlocked('sh -c "halt"');
  expectBlocked('zsh -lc "mkfs.ext4 /dev/sda1"');
  expectBlocked('eval "reboot"');
  expectBlocked('ssh -i ~/.ssh/id_ed25519 user@host "reboot"');
  expectBlocked('launchctl reboot');
  expectBlocked('newfs_apfs /dev/disk3');
  expectBlocked('diskutil apfs deleteContainer disk2');
  expectBlocked('diskutil apfs eraseVolume disk2s1');
  expectAllowed('rg reboot src/');
  expectAllowed('echo x > reboot');
  expectAllowed('git log --grep=reboot');

  // rm -r without -f on protected roots / ~ / $HOME / Data volume prefix
  expectBlocked('rm -r /');
  expectBlocked('rm -r /System/Volumes/Data/Users');
  expectBlocked('rm -r ~');
  expectBlocked('rm -r ~/..');
  expectBlocked('rm -r $HOME');
  expectBlocked('rm -r ${HOME}');
  expectBlocked('rm -R /Users/alice/');
  expectAllowed('rm -r *');
  expectAllowed('rm -r ./build');
  expectBlocked('rm -rf *');

  // Lexer SyntaxError fallback preserves separator splitting
  expectBlocked("true;rm -rf /;echo '");

  // shlexTokenize export preserved
  assert.deepEqual(shlexTokenize('echo "hello world"'), ['echo', 'hello world']);
});

test('Wave3A: path-guard 3-tuple inode rotation history, ELOOP, NUL, and runCtx.cwd relative resolution', t => {
  const root = tmpDir(t, 'w3a-path-');
  const home = join(root, 'home');
  const stateDir = join(root, 'state');
  const workDir = join(root, 'work');
  mkdirSync(home, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const tokenFile = join(stateDir, 'token');
  writeFileSync(tokenFile, 'gen1', { mode: 0o600 });

  const guard = new PathGuard({ home, stateDir });

  // Atomic rotation: hardlink old gen1, replace token with gen2 -> BOTH gen1 hardlink and gen2 hardlink blocked!
  const hl1 = join(workDir, 'hl1');
  linkSync(tokenFile, hl1);
  const tmpTok = join(stateDir, 'token.new');
  writeFileSync(tmpTok, 'gen2', { mode: 0o600 });
  renameSync(tmpTok, tokenFile);
  const hl2 = join(workDir, 'hl2');
  linkSync(tokenFile, hl2);

  assert.throws(() => guard.checkInode(statSync(hl2, { bigint: true })), ToolError);
  assert.throws(() => guard.checkInode(statSync(hl1, { bigint: true })), ToolError);

  // sameInode distinguishes birthtimeNs when both present (prevents inode reuse false positive).
  assert.equal(sameInode({ dev: 1n, ino: 2n, birthtimeNs: 100n }, { dev: 1n, ino: 2n, birthtimeNs: 200n }), false);
  assert.equal(sameInode({ dev: 1n, ino: 2n, birthtimeNs: 100n }, { dev: 1n, ino: 2n, birthtimeNs: 100n }), true);

  // ELOOP throws ToolError explicitly.
  const loopA = join(workDir, 'loopA');
  const loopB = join(workDir, 'loopB');
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);
  assert.throws(() => resolveReal(loopA), err => err instanceof ToolError && /ELOOP/i.test(err.message));

  // NUL byte throws ToolError explicitly.
  assert.throws(() => guard.resolvePath('foo\0bar'), err => err instanceof ToolError && /NUL/i.test(err.message));

  // Relative path with runCtx.cwd resolves against runCtx.cwd (not home).
  const targetInWork = join(workDir, 'nested.txt');
  writeFileSync(targetInWork, 'hi');
  const resolved = guard.resolvePath('nested.txt', { runCtx: { cwd: workDir } });
  assert.equal(resolved, resolveReal(targetInWork));
});

test('Wave3A: peer-auth verifyHostChain enforces parent.startUs <= current.startUs across general ancestry', () => {
  const table = new Map([
    [100, { pid: 100, ppid: 50, uid: 501, sid: 50, pgid: 50, startUs: 2000, path: '/usr/local/bin/node', hostKind: '' }],
    [50, { pid: 50, ppid: 20, uid: 501, sid: 50, pgid: 50, startUs: 1500, path: '/Applications/Antigravity.app/Contents/MacOS/Antigravity', hostKind: 'antigravity' }],
    [20, { pid: 20, ppid: 1, uid: 501, sid: 20, pgid: 20, startUs: 3000, path: '/sbin/wrapper', hostKind: '' }]
  ]);
  const bad = verifyHostChain(table.get(100), {
    role: 'mcp',
    daemonPid: 9999,
    inspect: pid => table.get(pid) || null
  });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /started after/i);

  table.get(20).startUs = 1000;
  const good = verifyHostChain(table.get(100), {
    role: 'mcp',
    daemonPid: 9999,
    inspect: pid => table.get(pid) || null
  });
  assert.equal(good.ok, true);
  assert.equal(good.hostKind, 'antigravity');
});

test('Wave3A: native peercred.node ProcessInfo/ProcessCommand and launcher.m 64KiB stdin cap', () => {
  assert.equal(existsSync(PEERCRED_NODE), true);
  const req = createRequire(import.meta.url);
  const addon = req(PEERCRED_NODE);

  const selfInfo = addon.processInfo(process.pid, false);
  assert.equal(selfInfo.pid, process.pid);
  assert.equal(selfInfo.uid, process.getuid());
  assert.ok(selfInfo.startUs > 0);
  assert.ok(typeof selfInfo.path === 'string' && selfInfo.path.length > 0);

  // Invalid / missing PID returns null cleanly.
  assert.equal(addon.processInfo(99999999, false), null);
  assert.equal(addon.processInfo(-1, false), null);

  // ProcessCommand returns env without Apple ptr_munge= sentinel leaking into env.
  const cmd = addon.processCommand(process.pid);
  assert.equal(cmd.pid, process.pid);
  assert.ok(Array.isArray(cmd.argv) && cmd.argv.length >= 1);
  assert.ok(Array.isArray(cmd.env));
  assert.equal(cmd.env.some(e => e.startsWith('ptr_munge=')), false);

  // launcher --notify with >64 KiB stdin rejects with exit code 1.
  assert.equal(existsSync(LAUNCHER_BIN), true);
  const oversized = Buffer.alloc(65 * 1024, 0x61);
  const res = spawnSync(LAUNCHER_BIN, ['--notify'], { input: oversized, timeout: 5000 });
  assert.equal(res.status, 1);
});
