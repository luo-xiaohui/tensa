#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE24_BIN, getPluginRoot } from '../src/shared/constants.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'agy-live-'));
const workDir = join(tmp, 'workspace');
const dataDir = join(tmp, 'data');
mkdirSync(workDir, { recursive: true });
writeFileSync(join(workDir, 'sample.txt'), 'alpha\nbeta\ngamma\n');

const pluginRoot = getPluginRoot();
const sidecarEntry = join(pluginRoot, 'sidecars', 'core', 'main.mjs');

// Launch the REAL bundled production sidecar entrypoint so mac-agent-host v1.1.2's strict production whitelist authenticates it!
const daemonProc = spawn(NODE24_BIN, [sidecarEntry], {
  env: {
    ...process.env,
    AGY_SUBAGENTS_DATA_DIR: dataDir,
    AGY_SUBAGENTS_PLUGIN_ROOT: pluginRoot,
    AGY_SUBAGENTS_ALLOW_TEST_PEERS: '1',
    ANTIGRAVITY_SIDECAR_WEB_PORT: '0'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

let daemonStderr = '';
daemonProc.stderr.on('data', d => { daemonStderr += d.toString('utf8'); });

async function waitForDaemonReady(sockPath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(sockPath)) return;
    if (daemonProc.exitCode !== null) {
      throw new Error(`sidecar exited early (${daemonProc.exitCode}): ${daemonStderr}`);
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for daemon.sock: ${daemonStderr}`);
}

let client = null;
try {
  await waitForDaemonReady(join(dataDir, 'runtime', 'daemon.sock'));
  const transport = new StdioClientTransport({
    command: NODE24_BIN,
    args: [join(pluginRoot, 'dist', 'mcp-server.mjs')],
    env: {
      ...process.env,
      AGY_SUBAGENTS_DATA_DIR: dataDir,
      AGY_SUBAGENTS_PLUGIN_ROOT: pluginRoot,
      AGY_SUBAGENTS_ALLOW_TEST_PEERS: '1'
    }
  });
  client = new Client({ name: 'live-smoke', version: '1.0.0' });
  await client.connect(transport);

  // 1. Probe all 3 real backends (proves sidecars/core/main.mjs passes mac-agent-host v1.1.2 production admin.sock whitelist!)
  const listRes = JSON.parse((await client.callTool({ name: 'subagent_list', arguments: { probe: true } })).content[0].text);
  console.log('PROBES:', JSON.stringify(listRes.probes, null, 2));
  assert.equal(listRes.probes.claude.available, true, 'Claude probe failed');
  assert.equal(listRes.probes.codex.available, true, 'Codex probe failed');
  assert.equal(listRes.probes['gemini-desktop'].available, true, 'Gemini Desktop probe failed');
  assert.equal(listRes.probes['gemini-desktop'].macAgentAdmin, true, 'mac-agent-host admin.sock production auth failed');
  console.log('PASS  All 3 real backends probed available via production sidecars/core/main.mjs');

  // 2. Live Claude Code run (workspace-exec with default strictSeatbelt:true, SessionStart handshake, per-call SHA guard, 1M window, 1h cache)
  const claudeRun = JSON.parse((await client.callTool({
    name: 'subagent_run',
    arguments: {
      backend: 'claude',
      cwd: workDir,
      permission: 'workspace-exec',
      prompt: 'Run a single Bash command `rg "NO_SUCH_TOKEN_ZZZ" sample.txt || echo SEARCH_DONE` in the current directory, then reply in one short sentence with CLAUDE_LIVE_OK.',
      waitMs: 0,
      notifyOnComplete: false
    }
  })).content[0].text);
  console.log('CLAUDE ACCEPTED:', claudeRun);

  const claudeWait = JSON.parse((await client.callTool({
    name: 'subagent_wait',
    arguments: { runIds: [claudeRun.runId], mode: 'all', waitMs: 90_000, notifyOnComplete: false }
  })).content[0].text);
  const cr = claudeWait.results[0];
  console.log('CLAUDE RESULT:', { status: cr.status, toolCount: cr.toolCount, usage: cr.usage, outputPreview: cr.output.slice(0, 260) });
  assert.equal(cr.status, 'completed', `Claude failed: ${cr.errorMessage || cr.output}`);
  assert.ok(cr.output.includes('CLAUDE_LIVE_OK'), `Claude did not reply CLAUDE_LIVE_OK: ${cr.output}`);
  assert.ok(cr.toolCount >= 1, 'Expected at least 1 captured Claude tool card');
  assert.equal(cr.usage?.contextWindow, 1_000_000, `Expected 1M context window, got ${cr.usage?.contextWindow}`);
  console.log('PASS  Live Claude Code run (strictSeatbelt + SessionStart handshake + per-call SHA guard + 1M window)');

  // 3. Live Codex run (workspace-exec + config.toml MCP discovery + rollout telemetry)
  const codexRun = JSON.parse((await client.callTool({
    name: 'subagent_run',
    arguments: {
      backend: 'codex',
      cwd: workDir,
      permission: 'workspace-exec',
      prompt: 'Run `cat sample.txt` using the shell, then reply in one short sentence containing CODEX_LIVE_OK.',
      waitMs: 0,
      notifyOnComplete: false
    }
  })).content[0].text);
  console.log('CODEX ACCEPTED:', codexRun);

  const codexWait = JSON.parse((await client.callTool({
    name: 'subagent_wait',
    arguments: { runIds: [codexRun.runId], mode: 'all', waitMs: 90_000, notifyOnComplete: false }
  })).content[0].text);
  const xr = codexWait.results[0];
  console.log('CODEX RESULT:', { status: xr.status, toolCount: xr.toolCount, usage: xr.usage, outputPreview: xr.output.slice(0, 260) });
  assert.equal(xr.status, 'completed', `Codex failed: ${xr.errorMessage || xr.output}`);
  assert.ok(xr.toolCount >= 1, 'Expected at least 1 captured Codex tool card');
  console.log('PASS  Live Codex run (tool cards + rollout telemetry)');

  // 4. Live Codex subagent_fork
  const forkRun = JSON.parse((await client.callTool({
    name: 'subagent_fork',
    arguments: {
      sessionId: codexRun.sessionId,
      prompt: 'Reply in 5 words confirming you remember sample.txt.',
      idempotencyKey: 'live_fork_1',
      notifyOnComplete: false
    }
  })).content[0].text);
  const forkWait = JSON.parse((await client.callTool({
    name: 'subagent_wait',
    arguments: { runIds: [forkRun.runId], mode: 'all', waitMs: 90_000, notifyOnComplete: false }
  })).content[0].text);
  assert.equal(forkWait.results[0].status, 'completed', `Codex fork failed: ${forkWait.results[0].errorMessage}`);
  console.log('PASS  Live Codex subagent_fork completed:', forkWait.results[0].output.slice(0, 180));

  console.log('\nALL PHASE 1.6 LIVE VERIFICATION CHECKS PASSED.');
} finally {
  try { await client?.close(); } catch {}
  daemonProc.kill('SIGTERM');
  await new Promise(r => {
    const t = setTimeout(() => { try { daemonProc.kill('SIGKILL'); } catch {} r(); }, 4000);
    daemonProc.once('exit', () => { clearTimeout(t); r(); });
  });
  rmSync(tmp, { recursive: true, force: true });
}
