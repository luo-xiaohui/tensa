import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCodexBackend, resetCodexRolloutPathCache } from '../src/backends/codex/index.mjs';
import { appServerEvents } from '../src/backends/codex/app-server-events.mjs';
import { createClaudeBackend } from '../src/backends/claude/index.mjs';
import { createAgyStreamParser } from '../src/backends/agy/index.mjs';
import { MODEL_LABELS, resolveModelUiLabel } from '../src/backends/gemini-desktop/cua-preflight.mjs';
import { ModelWindowRegistry } from '../src/shared/context-window.mjs';
import { MODEL_CATALOG, formatModelLabel, normalizeModelId } from '../src/shared/model-catalog.mjs';
import { normalizeRateLimits, parseQuotaError, parseQuotaResetAt } from '../src/core/quota-guard.mjs';

function makeTempDir(t, prefix = 'wave-c-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeBin(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function makeFakeClaudeBin(dir, name, runBody) {
  return makeFakeBin(dir, name, `
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
if (process.argv.includes('--version')) {
  console.log('2.2.0 (Claude Code)');
  process.exit(0);
}
const settingsIdx = process.argv.indexOf('--settings');
if (settingsIdx >= 0 && process.argv[settingsIdx + 1]) {
  const settings = JSON.parse(fs.readFileSync(process.argv[settingsIdx + 1], 'utf8'));
  const cmd = settings?.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
  if (cmd) {
    execFileSync('/bin/sh', ['-c', cmd], { input: JSON.stringify({ session_id: 's-1', hook_event_name: 'SessionStart' }), stdio: ['pipe', 'ignore', 'ignore'] });
  }
}
let started = false;
const start = () => {
  if (started) return;
  started = true;
  ${runBody}
};
process.stdin.once('data', start);
process.stdin.once('end', start);
process.stdin.resume();
`);
}

function baseCtx(cwd, overrides = {}) {
  const statuses = [];
  const usages = [];
  const events = [];
  return {
    statuses,
    usages,
    events,
    ctx: {
      runId: `run_${Math.random().toString(36).slice(2, 8)}`,
      sessionId: `sess_${Math.random().toString(36).slice(2, 8)}`,
      isResume: false,
      isFork: false,
      prompt: 'hello',
      cwd,
      effectiveCwd: cwd,
      model: 'gpt-6.2-sol',
      permission: 'read-only',
      ephemeral: true,
      settings: {},
      modelWindows: new ModelWindowRegistry(join(cwd, 'model-windows.json')),
      registerAbortHandler: () => {},
      onProcessLaunched: async () => {},
      onBackendSessionId: async () => {},
      onEvent: ev => events.push(ev),
      onStatusLine: (text, phase) => statuses.push({ text, phase }),
      onUsage: u => usages.push(u),
      ...overrides
    }
  };
}

// ============================================================================
// 1. P1-25: Protocol exit-0 silent success fixes
// ============================================================================

test('P1-25: Codex exec fails on exit 0 with unresolved error frame, succeeds if resolved by turn.completed', async t => {
  const dir = makeTempDir(t);
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });

  const unresolvedBin = makeFakeBin(dir, 'codex-unresolved', `
    process.stdin.resume();
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th_err_1' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'partial' } }));
    console.log(JSON.stringify({ type: 'error', message: 'Upstream stream dropped unexpectedly' }));
    process.exit(0);
  `);
  const backend1 = createCodexBackend({ codexBin: unresolvedBin });
  const run1 = baseCtx(work);
  const res1 = await backend1.execute(run1.ctx);
  assert.equal(res1.status, 'failed');
  assert.equal(res1.errorCode, 'codex-error-event');
  assert.match(res1.errorMessage, /Upstream stream dropped/);

  const resolvedBin = makeFakeBin(dir, 'codex-resolved', `
    process.stdin.resume();
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th_ok_1' }));
    console.log(JSON.stringify({ type: 'error', message: 'Transient hiccup' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'recovered answer' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
    process.exit(0);
  `);
  const backend2 = createCodexBackend({ codexBin: resolvedBin });
  const run2 = baseCtx(work);
  const res2 = await backend2.execute(run2.ctx);
  assert.equal(res2.status, 'completed');
  assert.equal(res2.finalText, 'recovered answer');
});

test('P1-25: Codex app-server preserves unresolved error frame on clean EOF (exit 0)', async t => {
  const dir = makeTempDir(t);
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });

  const appServerBin = makeFakeBin(dir, 'codex-app-err', `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: { serverInfo: { name: 'mock', version: '1' } } });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { web_search: 'disabled' } } });
      else if (msg.method === 'thread/start') {
        send({ id: msg.id, result: {
          thread: { id: 'th_as_1' },
          approvalPolicy: 'never',
          sandbox: { type: 'readOnly', networkAccess: false },
          model: 'gpt-6.2-sol',
          cwd: ${JSON.stringify(work)}
        } });
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 'turn_1' } } });
        send({ method: 'error', params: { threadId: 'th_as_1', turnId: 'turn_1', willRetry: false, error: { message: 'Model unavailable', codexErrorInfo: 'modelNotFound' } } });
        process.exit(0);
      }
    });
  `);

  const backend = createCodexBackend({ codexBin: appServerBin });
  const run = baseCtx(work, {
    startFingerprint: { transport: 'app-server' }
  });
  const res = await backend.execute(run.ctx);
  assert.equal(res.status, 'failed');
  assert.equal(res.errorCode, 'model-not-found');
  assert.match(res.errorMessage, /Model unavailable/);
});

test('P1-25: Claude fails with claude-empty-result on whitespace-only result with 0 tools, succeeds with tool calls', async t => {
  const dir = makeTempDir(t);
  const work = join(dir, 'work');
  const dataDir = join(dir, 'data');
  mkdirSync(work, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const paths = { root: dataDir, runtimeDir: dataDir, stateDir: dataDir, runsRuntimeDir: join(dataDir, 'runs') };

  const emptyBin = makeFakeClaudeBin(dir, 'claude-empty', `
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-empty', model: 'claude-sonnet-5-5' }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '   \\n  ' }));
    process.exit(0);
  `);
  const claudeEmpty = createClaudeBackend({ claudeBin: emptyBin, paths, handshakeTimeoutMs: 5000 });
  const runEmpty = baseCtx(work, { model: 'claude-sonnet-5-5' });
  const resEmpty = await claudeEmpty.execute(runEmpty.ctx);
  assert.equal(resEmpty.status, 'failed');
  assert.equal(resEmpty.errorCode, 'claude-empty-result');

  const toolOnlyBin = makeFakeClaudeBin(dir, 'claude-tool-only', `
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-tool', model: 'claude-sonnet-5-5' }));
    console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.txt' } }] } }));
    console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok', is_error: false }] } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '   ' }));
    process.exit(0);
  `);
  const claudeTool = createClaudeBackend({ claudeBin: toolOnlyBin, paths, handshakeTimeoutMs: 5000 });
  const runTool = baseCtx(work, { model: 'claude-sonnet-5-5' });
  const resTool = await claudeTool.execute(runTool.ctx);
  assert.equal(resTool.status, 'completed');
});

// ============================================================================
// 2. P1-26: Idle Watchdog anti-false-kill (raw stdout chunks & stderr)
// ============================================================================

test('P1-26: Codex exec & Claude refresh idle watchdog on partial stdout chunks and stderr while keeping hardTimeoutMs', async t => {
  const dir = makeTempDir(t);
  const work = join(dir, 'work');
  const dataDir = join(dir, 'data');
  mkdirSync(work, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const paths = { root: dataDir, runtimeDir: dataDir, stateDir: dataDir, runsRuntimeDir: join(dataDir, 'runs') };

  // Codex exec: stream a single JSON line across 5 chunks (each 40ms apart = 200ms > 100ms idleTimeout)
  const chunkCodexBin = makeFakeBin(dir, 'codex-chunk', `
    process.stdin.resume();
    const frame = JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'chunked-ok' } }) + '\\n';
    const parts = [frame.slice(0, 15), frame.slice(15, 35), frame.slice(35, 60), frame.slice(60)];
    let i = 0;
    const iv = setInterval(() => {
      if (i < parts.length) {
        process.stdout.write(parts[i++]);
      } else if (i === parts.length) {
        i++;
        process.stderr.write('progress stderr tick\\n');
      } else {
        clearInterval(iv);
        process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
        process.exit(0);
      }
    }, 35);
  `);
  const codex = createCodexBackend({ codexBin: chunkCodexBin });
  const codexRun = baseCtx(work, {
    settings: { platforms: { codex: { idleTimeoutMs: 110, hardTimeoutMs: 3000 } } }
  });
  const codexRes = await codex.execute(codexRun.ctx);
  assert.equal(codexRes.status, 'completed');
  assert.equal(codexRes.finalText, 'chunked-ok');

  // Claude: stream partial JSON chunks + stderr past idleTimeout, then finish cleanly
  const chunkClaudeBin = makeFakeClaudeBin(dir, 'claude-chunk', `
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-chunk', model: 'claude-sonnet-5-5' }));
    const frame = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude-chunked-ok' }) + '\\n';
    const parts = [frame.slice(0, 20), frame.slice(20, 45), frame.slice(45, 70), frame.slice(70)];
    let i = 0;
    const iv = setInterval(() => {
      if (i < parts.length) {
        process.stdout.write(parts[i++]);
      } else if (i === parts.length) {
        i++;
        process.stderr.write('stderr keepalive\\n');
      } else {
        clearInterval(iv);
        process.exit(0);
      }
    }, 35);
  `);
  const claude = createClaudeBackend({ claudeBin: chunkClaudeBin, paths, handshakeTimeoutMs: 5000 });
  const claudeRun = baseCtx(work, {
    model: 'claude-sonnet-5-5',
    settings: { platforms: { claude: { idleTimeoutMs: 110, hardTimeoutMs: 3000 } } }
  });
  const claudeRes = await claude.execute(claudeRun.ctx);
  assert.equal(claudeRes.status, 'completed');
  assert.equal(claudeRes.finalText, 'claude-chunked-ok');
});

// ============================================================================
// 3. P1-27 & P2-02: Token accounting (agy cacheCreateTokens, codex thinkingTokens, app-server flush)
// ============================================================================

test('P1-27: agy USAGE_FIELDS tracks cacheCreateTokens and includes cache_write_tokens in contextTokens', () => {
  const usages = [];
  const parser = createAgyStreamParser({
    initialModel: 'gemini-4-neon-high',
    permission: 'read-only',
    onUsage: u => usages.push(u)
  });
  parser.processMessage({
    event: 'init',
    conversation_id: 'conv_1',
    init: { permission_mode: 'request-review', tools: ['read_file'], model: 'gemini-4-neon-high' }
  });
  parser.processMessage({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv_1',
      step_index: 1,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: 'done',
      duration_seconds: 1,
      usage: { input_tokens: 100, cache_read_tokens: 200, cache_write_tokens: 50, output_tokens: 20, thinking_tokens: 10 }
    }
  });
  const last = usages.at(-1);
  assert.equal(last.cacheCreateTokens, 50);
  assert.equal(last.contextTokens, 350);
  assert.equal(last.lastUsage.cacheCreateTokens, 50);
});

test('P1-27: Codex exec outputs thinkingTokens from turn usage or rollout delta', async t => {
  const dir = makeTempDir(t);
  const work = join(dir, 'work');
  const codexHome = join(dir, 'codex-home');
  const sessDir = join(codexHome, 'sessions', '2026', '12', '20');
  mkdirSync(work, { recursive: true });
  mkdirSync(sessDir, { recursive: true });
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  resetCodexRolloutPathCache();
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    resetCodexRolloutPathCache();
  });

  // Case A: turn.completed provides reasoning_output_tokens directly
  const directBin = makeFakeBin(dir, 'codex-think-direct', `
    process.stdin.resume();
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th_think_a' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 80, reasoning_output_tokens: 45 } }));
    process.exit(0);
  `);
  const runA = baseCtx(work);
  await createCodexBackend({ codexBin: directBin }).execute(runA.ctx);
  assert.equal(runA.usages.at(-1).thinkingTokens, 45);

  // Case B: turn.completed omits reasoning_output_tokens -> fallback to rollout delta
  const rolloutFile = join(sessDir, 'rollout-th_think_b.jsonl');
  writeFileSync(rolloutFile, JSON.stringify({
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 600, cached_input_tokens: 200, output_tokens: 90, reasoning_output_tokens: 33 },
        last_token_usage: { input_tokens: 600, cached_input_tokens: 200, output_tokens: 90, total_tokens: 690 }
      }
    }
  }) + '\n');
  const fallbackBin = makeFakeBin(dir, 'codex-think-rollout', `
    process.stdin.resume();
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th_think_b' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 600, cached_input_tokens: 200, output_tokens: 90 } }));
    process.exit(0);
  `);
  const runB = baseCtx(work);
  await createCodexBackend({ codexBin: fallbackBin }).execute(runB.ctx);
  assert.equal(runB.usages.at(-1).thinkingTokens, 33);
});

test('P2-02: Codex appServerEvents flush reconciles higher rollout totals after intermediate usage while respecting highWater', async () => {
  const usages = [];
  const events = appServerEvents({
    model: 'gpt-6.2-sol',
    isResume: false,
    isFork: false,
    onUsage: m => usages.push(m)
  }, { baseline: null, webSearch: 'disabled' });

  // Intermediate usage arrives during turn
  events.event('thread/tokenUsage/updated', {
    tokenUsage: {
      total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, reasoningOutputTokens: 10 },
      last: { totalTokens: 1050 }
    }
  });
  await Promise.resolve();
  assert.equal(usages.length, 1);
  assert.equal(usages[0].outputTokens, 50);

  // Stale/lower rollout at flush should be ignored by highWater
  await events.flush(() => ({
    total_token_usage: { input_tokens: 900, cached_input_tokens: 200, output_tokens: 40, reasoning_output_tokens: 5 }
  }));
  assert.equal(usages.length, 1);

  // Equal rollout at flush should not duplicate
  await events.flush(() => ({
    total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 10 }
  }));
  assert.equal(usages.length, 1);

  // More complete final rollout at flush SHOULD update
  await events.flush(() => ({
    total_token_usage: { input_tokens: 1500, cached_input_tokens: 400, output_tokens: 120, reasoning_output_tokens: 35 },
    last_token_usage: { total_tokens: 1620 }
  }));
  assert.equal(usages.length, 2);
  assert.equal(usages[1].outputTokens, 120);
  assert.equal(usages[1].thinkingTokens, 35);
  assert.equal(usages[1].cacheReadTokens, 400);
});

// ============================================================================
// 4. P1-28: Model catalog, context window, CUA preflight, drift warning, Codex getCatalogMeta
// ============================================================================

test('P1-28: AGY context windows, scoped findCatalogEntry, and CUA MODEL_LABELS alignment', t => {
  const dir = makeTempDir(t);
  const reg = new ModelWindowRegistry(join(dir, 'windows.json'));

  assert.equal(reg.resolve('agy', 'gemini-pro-orchestrator').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'gemini-pro-orchestrator-neon').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'claude-opus-4-6').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'claude-sonnet-4.6-high').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'claude-opus-5-2').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'claude-sonnet-5.1').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'claude-haiku-4-5').contextWindow, 200_000);

  // Explicit valid backend must not fall back to other backends (e.g. 'default' -> agy 'CLI default')
  assert.equal(formatModelLabel('claude', 'default'), 'default');
  assert.equal(formatModelLabel('codex', 'default'), 'default');
  assert.equal(normalizeModelId('claude', 'CLI default'), 'CLI default');
  assert.equal(formatModelLabel('agy', 'default'), 'CLI default');

  // CUA MODEL_LABELS aligns with MODEL_CATALOG['gemini-desktop']
  assert.equal(MODEL_LABELS['gemini-hydrogen-high'], 'Hydrogen High');
  assert.equal(MODEL_LABELS['gemini-4-hydrogen-high'], 'Hydrogen High');
  assert.equal(resolveModelUiLabel('gemini-4-hydrogen-high'), 'Hydrogen High');
  for (const entry of MODEL_CATALOG['gemini-desktop']) {
    if (entry.id === 'active') assert.equal(MODEL_LABELS.active, '');
    else {
      assert.equal(MODEL_LABELS[entry.id], entry.label);
      assert.equal(MODEL_LABELS[`gemini-4-${entry.id}`], entry.label);
    }
  }
});

test('P1-28: Claude and AGY emit non-fatal warning on Turn 1 cross-family init.model drift', async t => {
  const dir = makeTempDir(t);
  const work = join(dir, 'work');
  const dataDir = join(dir, 'data');
  mkdirSync(work, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const paths = { root: dataDir, runtimeDir: dataDir, stateDir: dataDir, runsRuntimeDir: join(dataDir, 'runs') };

  // AGY parser cross-family drift warning
  const agyStatuses = [];
  const agyParser = createAgyStreamParser({
    initialModel: 'claude-opus-5-5-high',
    permission: 'read-only',
    onStatusLine: (text, phase) => agyStatuses.push({ text, phase })
  });
  agyParser.processMessage({
    event: 'init',
    conversation_id: 'conv_drift',
    init: { permission_mode: 'request-review', tools: ['read_file'], model: 'gemini-4-carbon-low' }
  });
  assert.ok(agyStatuses.some(s => s.phase === 'warning' && /模型漂移警告/.test(s.text)));

  // Claude backend cross-family drift warning (non-fatal)
  const driftClaudeBin = makeFakeClaudeBin(dir, 'claude-drift', `
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-drift', model: 'claude-haiku-4-5' }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'answered' }));
    process.exit(0);
  `);
  const claude = createClaudeBackend({ claudeBin: driftClaudeBin, paths, handshakeTimeoutMs: 5000 });
  const run = baseCtx(work, { model: 'opus' });
  const res = await claude.execute(run.ctx);
  assert.equal(res.status, 'completed');
  assert.ok(run.statuses.some(s => s.phase === 'warning' && /模型漂移警告/.test(s.text)));
});

test('P1-28: Codex getCatalogMeta reports cache source, mtime, staleness, and schema status', t => {
  const dir = makeTempDir(t);
  const codexHome = join(dir, 'codex-home');
  mkdirSync(codexHome, { recursive: true });
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  const backend = createCodexBackend({ codexBin: '/nonexistent/codex' });
  // Missing cache
  const missingMeta = backend.getCatalogMeta();
  assert.equal(missingMeta.modelSource, 'static-fallback');
  assert.equal(missingMeta.schemaStatus, 'missing');
  assert.equal(missingMeta.mtimeMs, null);

  // Invalid schema
  const cacheFile = join(codexHome, 'models_cache.json');
  writeFileSync(cacheFile, JSON.stringify({ notModels: [] }));
  const badMeta = backend.getCatalogMeta();
  assert.equal(badMeta.modelSource, 'static-fallback');
  assert.equal(badMeta.schemaValid, false);
  assert.equal(badMeta.schemaStatus, 'invalid-schema');
  assert.equal(typeof badMeta.mtimeMs, 'number');

  // Valid fresh cache
  writeFileSync(cacheFile, JSON.stringify({
    models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', supported_reasoning_levels: ['high'] }]
  }));
  const freshMeta = backend.getCatalogMeta();
  assert.equal(freshMeta.modelSource, 'dynamic');
  assert.equal(freshMeta.schemaValid, true);
  assert.equal(freshMeta.schemaStatus, 'ok');
  assert.equal(freshMeta.catalogStale, false);

  // Stale cache (48h old)
  const oldTime = new Date(Date.now() - 48 * 3600_000);
  utimesSync(cacheFile, oldTime, oldTime);
  const staleMeta = backend.getCatalogMeta();
  assert.equal(staleMeta.modelSource, 'dynamic');
  assert.equal(staleMeta.catalogStale, true);
});

// ============================================================================
// 5. P2-1: Quota guard tightening & formatting
// ============================================================================

test('P2-1: Quota guard catches 529+quota exhausted, parses ISO-8601, formats <60m windows, avoids isolated quota on stderrTail', () => {
  const nowMs = Date.parse('2026-12-20T10:00:00Z');

  // 529 + explicit quota exhaustion is NOT excluded
  const comboExhausted = parseQuotaError('claude', 'API error 529: quota exhausted, resets at 2026-12-20T12:30:00Z', { nowMs });
  assert.equal(comboExhausted.isQuota, true);
  assert.equal(comboExhausted.resetAtMs, Date.parse('2026-12-20T12:30:00Z'));
  assert.equal(comboExhausted.estimated, false);

  // 529 + generic rate limit stays excluded
  const comboOverload = parseQuotaError('claude', 'API error 529 overloaded_error rate limit', { nowMs });
  assert.equal(comboOverload.isQuota, false);

  // ISO-8601 with offset
  const isoOffset = parseQuotaResetAt('Usage limit reached, resets 2026-12-20T20:15:00+08:00', { nowMs });
  assert.equal(isoOffset?.resetAtMs, Date.parse('2026-12-20T12:15:00Z'));
  assert.equal(isoOffset?.estimated, false);

  // < 60m window formats as minutes
  const rl = normalizeRateLimits({
    primary: { usedPercent: 50, windowDurationMins: 45, resetsAt: Math.floor((nowMs + 1800_000) / 1000) },
    secondary: { usedPercent: 20, windowDurationMins: 15, resetsAt: Math.floor((nowMs + 600_000) / 1000) }
  }, { source: 'test', nowMs, localTimeZone: 'UTC' });
  assert.equal(rl.windows[0].label, '45m');
  assert.equal(rl.windows[1].label, '15m');

  // Strict stderrTail mode ignores bare isolated 'quota'
  assert.equal(parseQuotaError('claude', 'warning: disk quota check skipped', { nowMs, strict: true }).isQuota, false);
  assert.equal(parseQuotaError('claude', 'error: quota exhausted', { nowMs, strict: true }).isQuota, true);
});

// ============================================================================
// 6. P2: host-native busy_timeout=0 & run-pre-tool-hook.sh nvm numeric >=24
// ============================================================================

test('P2: host-native-subagents uses PRAGMA busy_timeout = 0', () => {
  const src = readFileSync(new URL('../src/core/host-native-subagents.mjs', import.meta.url), 'utf8');
  assert.match(src, /PRAGMA busy_timeout = 0/);
  assert.doesNotMatch(src, /PRAGMA busy_timeout = 1000/);
});

test('P2: run-pre-tool-hook.sh keeps fast path and selects highest numeric nvm Node >= 24', t => {
  const dir = makeTempDir(t);
  const fakeHome = join(dir, 'home');
  const scriptPath = new URL('../scripts/run-pre-tool-hook.sh', import.meta.url).pathname;

  // Fast path: unrelated payload returns allow without spawning node
  const fastOut = execFileSync('/bin/sh', [scriptPath], {
    input: '{"tool":"unrelated_tool"}',
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: fakeHome }
  });
  assert.equal(fastOut.trim(), '{"decision":"allow"}');

  // Numeric nvm comparison: v24.10.0 beats v24.9.0, and v22.14.0 is ignored
  for (const [ver, tag] of [['v22.14.0', '22'], ['v24.9.0', '24.9'], ['v24.10.0', '24.10']]) {
    const binDir = join(fakeHome, '.nvm', 'versions', 'node', ver, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'node'), `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "${ver}"; exit 0; fi\necho "picked:${tag}"\n`, { mode: 0o755 });
  }
  const hookSrc = readFileSync(scriptPath, 'utf8');
  // Extract find_node & helpers to test selection directly
  const picked = execFileSync('/bin/sh', ['-c', `${hookSrc.slice(hookSrc.indexOf('node_is_ge_24()'), hookSrc.indexOf('NODE_BIN='))}\nfind_node`], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: fakeHome }
  }).trim();
  assert.equal(picked, join(fakeHome, '.nvm', 'versions', 'node', 'v24.10.0', 'bin', 'node'));

  // Only v22 installed -> fails selection (returns non-zero)
  const fakeHome22 = join(dir, 'home22');
  const bin22 = join(fakeHome22, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
  mkdirSync(bin22, { recursive: true });
  writeFileSync(join(bin22, 'node'), '#!/bin/sh\necho "v22.14.0"\n', { mode: 0o755 });
  let failed = false;
  try {
    execFileSync('/bin/sh', ['-c', `${hookSrc.slice(hookSrc.indexOf('node_is_ge_24()'), hookSrc.indexOf('NODE_BIN='))}\nfind_node`], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: fakeHome22 }
    });
  } catch {
    failed = true;
  }
  assert.equal(failed, true);
});
