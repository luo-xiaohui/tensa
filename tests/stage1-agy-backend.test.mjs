import assert from 'node:assert/strict';
import { ChildProcess, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  buildAgyArgs, buildAgySettings, createAgyBackend, detectAgyBin, isAgyAuthFailure, parseAgyModelsOutput
} from '../src/backends/agy/index.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { DbClient } from '../src/db/client.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { getDataPaths, LIMITS } from '../src/shared/constants.mjs';
import { ModelWindowRegistry } from '../src/shared/context-window.mjs';
import { MODEL_CATALOG } from '../src/shared/model-catalog.mjs';
import { isProcessGroupAlive } from '../src/shared/process-group.mjs';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';

const MODEL = 'gemini-4-neon-high';
const CONVERSATION = 'agy-mock-conversation';
const init = (tools = [], model = MODEL, conversation_id = CONVERSATION) =>
  ({ event: 'init', conversation_id, init: { model, tools, permission_mode: 'request-review' } });
const step = (step_index, state, step_type, fields) =>
  ({ event: 'step_update', step_update: { step_index, state, step_type, ...fields } });
const result = (status, fields) => ({ event: 'result', result: { conversation_id: CONVERSATION, status, ...fields } });

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 's1-agy-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const pluginRoot = join(dir, 'plugin');
  const cwd = join(dir, 'workspace');
  const bin = join(dir, 'mock-agy');
  const traceFile = join(dir, 'trace.ndjson');
  const scenarioFile = join(dir, 'scenario.json');
  mkdirSync(cwd);
  const setScenario = (scenario = {}) => writeFileSync(scenarioFile, JSON.stringify(scenario));
  setScenario({ frames: [init(), result('SUCCESS', { response: 'finished' })] });
  writeFileSync(bin, `#!${process.execPath}\n` + String.raw`
const { appendFileSync, readFileSync, statSync } = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const trace = value => appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify(value) + '\n');
const scenario = JSON.parse(readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
if (args[0] === '--version') {
  trace({ kind: 'version' });
  console.log('agy v1.5.28');
} else if (args[0] === 'models') {
  trace({ kind: 'models' });
  process.stdout.write(scenario.models || '');
  process.exitCode = scenario.exitCode || 0;
} else if (args[0] === 'acp') {
  const acp = scenario.acp || {};
  trace({ kind: 'acp', args, cwd: process.cwd(), pid: process.pid });
  let buffer = '';
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const { id, method, params } = JSON.parse(line);
      trace({ kind: 'acp-request', method, params });
      const reply = body => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
      if (method === 'initialize') reply({ result: { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: acp.noFork ? {} : { fork: {} } } } });
      else if (acp.hang) continue;
      else if (acp.error) reply({ error: { code: -32603, message: acp.error } });
      else reply({ result: { sessionId: acp.sessionId } });
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else {
  const settingsFile = args[args.indexOf('--settings') + 1];
  const stdin = readFileSync(0, 'utf8');
  trace({
    kind: 'run', args, stdin, pid: process.pid, cwd: process.cwd(),
    mode: statSync(settingsFile).mode & 0o777,
    settings: JSON.parse(readFileSync(settingsFile, 'utf8')),
    runId: process.env.AGY_SUBAGENT_RUN_ID, depth: process.env.AGY_SUBAGENT_DEPTH,
    memory: process.env.AGY_DISABLE_MEMORY, privateEnv: process.env.ANTIGRAVITY_S1_TEST_SECRET
  });
  if (scenario.hold === 'descendant') {
    console.log(JSON.stringify(${JSON.stringify(init())}));
    const child = spawn(process.execPath, ['-e',
      'process.on("SIGTERM", () => process.exit(0)); process.send(process.pid); setInterval(() => {}, 1000)'
    ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    process.on('SIGTERM', () => {});
    child.on('exit', () => process.exit(0));
    child.on('message', pid => {
      trace({ kind: 'descendant', pid });
      console.log(JSON.stringify(scenario.ready));
    });
  } else if (scenario.hold) {
    if (scenario.ready?.event === 'step_update') console.log(JSON.stringify(${JSON.stringify(init())}));
    process.on('SIGTERM', () => {});
    console.log(JSON.stringify(scenario.ready));
    setInterval(() => {}, 1000);
  }
  if (scenario.stderr) process.stderr.write(scenario.stderr);
  const frames = (scenario.frames || []).map(frame => typeof frame === 'string' ? frame : JSON.stringify(frame));
  const wire = frames.join('\n') + (scenario.noTrailingNewline ? '' : '\n');
  // Force the reader to assemble a JSON line across data chunks.
  if (scenario.splitAt) {
    process.stdout.write(wire.slice(0, scenario.splitAt));
    setTimeout(() => process.stdout.write(wire.slice(scenario.splitAt)), 15);
  } else {
    process.stdout.write(wire);
  }
  process.exitCode = scenario.exitCode || 0;
}
`, { mode: 0o700 });

  const backend = createAgyBackend({ paths, pluginRoot });
  const traces = () => existsSync(traceFile)
    ? readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse) : [];
  let counter = 0;
  const context = (extra = {}) => ({
    runId: `run_mock_${++counter}`,
    turn: 1, prompt: 'task', cwd, effectiveCwd: cwd, model: 'default', permission: 'read-only',
    settings: { platforms: { agy: { bin } } }, ...extra
  });
  return { dir, paths, pluginRoot, cwd, bin, backend, setScenario, traces, context };
}

test('agy executable discovery starts with the configured executable, then home and PATH fallbacks', t => {
  const { dir, bin } = fixture(t);
  const binDir = join(dir, 'path-bin');
  const localDir = join(dir, '.local', 'bin');
  mkdirSync(binDir);
  mkdirSync(localDir, { recursive: true });
  const local = join(localDir, 'agy');
  const pathBin = join(binDir, 'agy');
  writeFileSync(local, '', { mode: 0o700 });
  writeFileSync(pathBin, '', { mode: 0o700 });
  const search = { home: dir, path: binDir };
  assert.equal(detectAgyBin(bin, search), bin);
  assert.equal(detectAgyBin('~/mock-agy', search), bin);
  assert.equal(detectAgyBin(join(dir, 'missing'), search), local);
  rmSync(local);
  // Fixed system paths precede PATH, even when the test runs on a host that has one installed.
  const fixed = ['/opt/homebrew/bin/agy', '/usr/local/bin/agy'].find(path => existsSync(path));
  assert.equal(detectAgyBin('', search), fixed || pathBin);
});

test('agy four permission tiers launch with private settings and exactly one stdin frame', async t => {
  const { backend, paths, pluginRoot, cwd, context, traces, setScenario } = fixture(t);
  const cases = [
    { permission: 'read-only', flags: ['--sandbox'], allows: ['read_file'], denies: ['mcp(*)', 'write_file(*)', 'command(*)', 'read_url(*)'] },
    { permission: 'read-only', allowWebSearch: true, flags: ['--sandbox'], allows: ['read_file', 'read_url'], denies: ['mcp(*)', 'write_file(*)', 'command(*)'] },
    { permission: 'workspace-write', flags: ['--sandbox'], allows: ['read_file', 'write_file'], denies: ['mcp(*)', 'command(*)', 'read_url(*)'] },
    { permission: 'workspace-exec', flags: ['--mode', 'auto', '--sandbox'], allows: ['read_file', 'write_file', 'command'], denies: ['mcp(*)', 'read_url(*)'] },
    { permission: 'full-access', flags: ['--mode', 'auto', '--dangerously-skip-permissions'], allows: null, denies: ['read_url(*)'] }
  ];
  const home = '/test-home';
  const relativeSecrets = [
    '.ssh', '.aws', '.gnupg', '.kube', '.git-credentials', '.config/gh', '.netrc', '.docker', '.npmrc', '.claude',
    '.claude.json', '.codex', '.codex/auth.json', 'Library/Keychains', 'Library/LaunchAgents', '.mac-agent-mcp',
    '.gemini/config', '.zshenv', '.zshrc', '.zprofile', '.zlogin', '.zlogout', '.bashrc',
    '.bash_profile', '.bash_login', '.bash_logout', '.profile'
  ];
  const protectedPaths = [paths.root, paths.runtimeDir, paths.stateDir, pluginRoot, ...relativeSecrets.map(path => join(home, path))];
  const commonDeny = [
    ...['tensa', 'tensa_core', 'agy-subagents', 'agy-subagents_core', 'agy-powertools_external', 'cua-computer-use', 'kimi-cu'].map(id => `mcp(${id}:*)`),
    ...protectedPaths.flatMap(path => [`read_file(${path})`, `write_file(${path})`])
  ];
  const key = 'ANTIGRAVITY_S1_TEST_SECRET';
  const before = process.env[key];
  process.env[key] = 'test-control-plane-secret';
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });

  for (const row of cases) {
    const hello = init();
    if (row.permission === 'full-access') hello.init.permission_mode = 'always-proceed';
    setScenario({ frames: [hello, result('SUCCESS', { response: 'finished' })] });
    const prompt = 'long private prompt\n' + '中文字'.repeat(40_000);
    const systemPrompt = 'Private first-turn system instructions';
    const ctx = context({ permission: row.permission, allowWebSearch: row.allowWebSearch, prompt, systemPrompt });
    const actual = await backend.execute(ctx);
    assert.deepEqual(actual, { status: 'completed', finalText: 'finished' });
    const capture = traces().at(-1);
    const settingsFile = join(paths.runsRuntimeDir, ctx.runId, 'agy-settings.json');
    assert.deepEqual(capture.args, [
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      '--print-timeout=10m', '--settings', settingsFile, ...row.flags
    ]);
    assert.equal(capture.mode, 0o400);
    assert.equal(capture.cwd, cwd);
    assert.equal(capture.stdin.split('\n').length, 2);
    assert.deepEqual(JSON.parse(capture.stdin), { event: 'user', message: { content: systemPrompt + '\n\n' + prompt } });
    assert.equal(capture.runId, ctx.runId);
    assert.equal(capture.depth, '1');
    assert.equal(capture.privateEnv, undefined);
    assert.equal(existsSync(settingsFile), false);

    const allowed = row.allows?.map(action => `${action}(${action.endsWith('_file') ? cwd : '*'})`);
    assert.deepEqual(capture.settings.permissions.allow, allowed);
    const { permissions } = buildAgySettings({
      paths, pluginRoot, permission: row.permission, allowWebSearch: row.allowWebSearch,
      effectiveCwd: cwd, sourceCwd: '/source', worktreePath: '/worktrees/isolated', home
    });
    assert.deepEqual(permissions.deny.sort(), [...commonDeny, ...row.denies, 'read_file(/source)', 'write_file(/source)'].sort());
    for (const rule of [...row.denies, ...commonDeny.slice(0, 5)]) {
      assert.ok(capture.settings.permissions.deny.includes(rule), rule);
    }
    assert.equal(capture.settings.permissions.deny.includes('unsandboxed(*)'), false);
  }
});

test('agy rejects protected working directories and symlink aliases before launching', async t => {
  const { backend, context, dir, paths, pluginRoot, traces } = fixture(t);
  const home = homedir();
  const alias = join(dir, 'home-alias');
  symlinkSync(home, alias, 'dir');
  for (const effectiveCwd of [
    '', '/', '/Users', home, alias, join(home, '.gemini'), join(home, '.gemini/config/plugins'),
    join(home, '.config'), join(home, '.config/gh'), join(home, '.codex/auth.json'),
    join(home, 'Library'), join(home, '.zshrc'), join(home, '.bash_profile'), paths.root, paths.stateDir, pluginRoot
  ]) {
    await assert.rejects(backend.execute(context({ effectiveCwd, permission: 'full-access' })), {
      code: 'cwd-blocked-by-guardrail'
    }, effectiveCwd);
  }
  assert.deepEqual(traces(), []);
  assert.equal(existsSync(paths.runsRuntimeDir), false);
  assert.equal((await backend.execute(context())).status, 'completed');
});

test('agy assembles NDJSON deltas, stable events, sanitized tool cards and per-step/result usage', async t => {
  const { backend, paths, setScenario, context } = fixture(t);
  const modelWindows = new ModelWindowRegistry(paths.modelWindowsJson);
  modelWindows.resolve('agy', MODEL, { runtimeWindow: 299_000 });
  setScenario({
    splitAt: 36, noTrailingNewline: true,
    frames: [
      'warning: startup line', 'null', 'warning: {this is not JSON}', init(['run_command']),
      step(1, 'ACTIVE', 'reasoning', { text_delta: 'think' }),
      step(1, 'DONE', 'reasoning', { text_delta: 'ing' }),
      step(2, 'ACTIVE', 'tool', { tool_name: 'run_command', tool_info: { parameters: { password: 'mysecret123', command: 'a'.repeat(8000) } } }),
      step(2, 'DONE', 'tool', {
        duration_seconds: 0.1, tool_info: {
          output: 'Bearer ABCDEFGHIJKLMNO ' + 'x'.repeat(19_000),
          error: { type: 'tool-error', message: 'secret=ACCESS12345' }
        }
      }),
      step(3, 'ACTIVE', 'agent_response', { text_delta: '中', usage: { output_tokens: 2 } }),
      step(3, 'DONE', 'agent_response', {
        text_delta: '文', duration_seconds: 0.5,
        usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 6, cache_read_tokens: 40 }
      }),
      step(3, 'DONE', 'agent_response', { text_delta: ' duplicate', usage: { output_tokens: 99 } }),
      step(4, 'DONE', 'checkpoint', { usage: { input_tokens: 90, output_tokens: 2 } }),
      result('SUCCESS', { response: '中文。', usage: { input_tokens: 110, output_tokens: 7, thinking_tokens: 6, cache_read_tokens: 40 } })
    ]
  });
  const events = [];
  const usages = [];
  const session = [];
  const actual = await backend.execute(context({
    modelWindows, onEvent: event => events.push(event), onUsage: usage => usages.push(usage),
    onBackendSessionId: (...args) => session.push(args)
  }));
  assert.deepEqual(actual, { status: 'completed', finalText: '中文。' });
  assert.deepEqual(session, [[CONVERSATION, MODEL]]);
  const thoughts = events.filter(e => e.itemId === 'thinking:agy:1');
  assert.deepEqual(thoughts.map(e => [e.type, e.payload.text]), [
    ['thinking_delta', 'think'], ['thinking_done', 'thinking']
  ]);
  const text = events.filter(e => e.itemId === 'text:agy:3');
  assert.deepEqual(text.map(e => [e.type, e.payload.text]), [
    ['text_delta', '中'], ['text_done', '中文'], ['text_done', '中文。']
  ]);
  const [called, toolDone] = events.filter(e => e.itemId === 'tool:agy:2');
  assert.equal(called.type, 'tool_call');
  assert.equal(called.payload.args.password, '<redacted>');
  assert.equal(called.payload.argsTruncated, true);
  assert.equal(toolDone.type, 'tool_call_update');
  assert.equal(toolDone.payload.name, 'run_command');
  assert.equal(toolDone.status, 'error');
  assert.equal(toolDone.payload.durationMs, 100);
  assert.equal(toolDone.payload.argsTruncated, true);
  assert.equal(toolDone.payload.truncated, true);
  assert.ok(toolDone.payload.output.length <= 16_384);
  assert.ok(toolDone.payload.output.startsWith('Bearer <redacted>'));
  assert.equal(toolDone.payload.error, 'secret=<redacted>');
  assert.equal(usages.at(-2).inputTokens, 100);
  assert.equal(usages.at(-1).windowSource, 'persisted');
  assert.deepEqual(usages.at(-1), {
    inputTokens: 110, outputTokens: 7, thinkingTokens: 6, cacheReadTokens: 40, cacheCreateTokens: 0,
    model: MODEL, contextTokens: 50, contextWindow: 299_000, speedTps: 10
  });
});

test('agy classifies terminal frames, requires a result, and excludes quota and billing from auth', async t => {
  const { backend, setScenario, context } = fixture(t);
  for (const [frame, stderr, expected, errorCode] of [
    [result('WAITING', { response: 'Need details' }), '', 'input_required'],
    [result('CANCELED'), '', 'interrupted'],
    [result('INTERRUPTED'), '', 'interrupted'],
    [result('ERROR', { error: 'Not logged in. Run agy login.' }), '', 'auth_required', 'agy-auth-required'],
    [result('INVALID'), '401 Unauthorized', 'auth_required', 'agy-auth-required'],
    [result('RUNNING', { error: 'Authentication failed' }), '', 'auth_required', 'agy-auth-required'],
    [result('ERROR', { error: 'Quota exceeded, please sign in to upgrade your plan' }), 'Run agy login', 'failed', 'quota-exceeded'],
    [result('ERROR', { error: 'Your AI credits balance is too low to continue.' }), '', 'failed', 'quota-exceeded'],
    [result('ERROR', { error: 'Invalid request parameter' }), 'Quota exceeded', 'failed', 'agy-result-error'],
    [result('SUCCESS', { response: 'Please log in', usage: { output_tokens: 7 } }), 'Authentication failed', 'completed'],
    [result('INVALID', { error: 'Unknown model' }), 'Please log in', 'failed', 'agy-result-error'],
    [result('UNKNOWN'), '', 'failed', 'agy-missing-result'],
    [null, 'Not logged in', 'failed', 'agy-missing-result']
  ]) {
    const exitCode = ['failed', 'auth_required'].includes(expected) ? 3 : 0;
    setScenario({ frames: [init(), frame, 'warning: done'], stderr, exitCode });
    const usage = [];
    const phases = [];
    const actual = await backend.execute(context({ onUsage: u => usage.push(u), onStatusLine: (_, phase) => phases.push(phase) }));
    assert.equal(actual.status, expected, JSON.stringify(frame));
    assert.equal(actual.errorCode, errorCode);
    if (expected === 'input_required') assert.equal(actual.finalText, 'Need details');
    if (['input_required', 'auth_required'].includes(expected)) assert.equal(phases.at(-1), expected);
    if (expected === 'completed') {
      assert.equal(actual.finalText, 'Please log in');
      assert.equal(usage.at(-1).speedTps, null);
      assert.equal(usage.at(-1).contextWindow, null);
    }
  }
  for (const text of ['429 Authentication failed', 'OAuth token expired, billing_error', 'Not logged in, usage-limit reached']) {
    assert.equal(isAgyAuthFailure(text), false, text);
  }
});

test('agy recursion guard kills a live CLI before accepting subsequent frames or persisting an ID', async t => {
  const { backend, setScenario, context, traces } = fixture(t);
  setScenario({
    hold: 'kill',
    ready: init([{ name: 'mcp__agy-subagents_core__subagent_list' }]),
    frames: [step(1, 'DONE', 'agent_response', { text_delta: 'blocked' }), result('SUCCESS', { response: 'blocked' })]
  });
  const received = [];
  const actual = await backend.execute(context({
    onBackendSessionId: (...args) => received.push(args),
    onEvent: event => received.push(event)
  }));
  assert.equal(actual.status, 'failed');
  assert.equal(actual.errorCode, 'recursion-guard');
  assert.equal(isProcessGroupAlive(traces()[0].pid), false);
  assert.deepEqual(received, []);
});

test('agy preflight validates resume, explicit model and effort, and fork', async t => {
  const { backend, context, traces, setScenario } = fixture(t);
  await assert.rejects(backend.execute(context({ isFork: true })), { code: 'missing-conversation-id' });
  await assert.rejects(backend.execute(context({ isFork: true, forkFromBackendSessionId: CONVERSATION })), { code: 'missing-conversation-model' });
  await assert.rejects(backend.execute(context({ turn: 2, model: MODEL })), { code: 'missing-conversation-id' });
  await assert.rejects(backend.execute(context({ turn: 2, backendSessionId: CONVERSATION })), { code: 'missing-conversation-model' });
  assert.deepEqual(traces(), []);
  const args = buildAgyArgs({ settingsFile: '/settings', permission: 'read-only', model: ' ', effort: ' ' });
  assert.ok(!args.some(arg => /^--(?:model|effort|mode)(?:=|$)/.test(arg)));
  for (const [field, values] of [
    ['model', ['--sandbox', 'host/model', 'content=bad', 'bad\nmodel', '<synthetic>', 'a'.repeat(65)]],
    ['effort', ['-none', 'high --sandbox', 'bad=high', 'bad\neffort', 'a'.repeat(33)]]
  ]) {
    for (const value of values) {
      await assert.rejects(backend.execute(context({ [field]: value })), { code: `invalid-${field}` });
    }
  }
  assert.deepEqual(traces(), []);
  setScenario({ frames: [init(), result('SUCCESS')] });
  await backend.execute(context({ model: ` ${MODEL} `, effort: ' none ' }));
  assert.deepEqual(traces()[0].args.slice(-2), [`--model=${MODEL}`, '--effort=none']);
  setScenario({ frames: [init([], MODEL, 'different-conversation'), result('SUCCESS')] });
  assert.equal((await backend.execute(context({
    turn: 2, model: MODEL, backendSessionId: CONVERSATION
  }))).errorCode, 'agy-conversation-mismatch');
});

test('agy drains a delayed result tail after cleaning an exited leader’s residual group', { skip: process.platform === 'win32' }, async t => {
  const { backend, bin, context, setScenario } = fixture(t);
  setScenario({ frames: [init()] });
  let leader;
  let groupProbes = 0;
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== -leader || signal !== 0) return kill(pid, signal);
    if (++groupProbes === 1) return true;
    throw Object.assign(new Error('Group exited'), { code: 'ESRCH' });
  });
  const emit = ChildProcess.prototype.emit;
  t.mock.method(ChildProcess.prototype, 'emit', function (event, ...args) {
    if (this.spawnfile !== bin || event !== 'close') return emit.call(this, event, ...args);
    // The stream still has a final frame without a newline when group cleanup settles.
    setTimeout(() => {
      this.stdout.emit('data', JSON.stringify(result('SUCCESS', { response: 'late result' })));
      emit.call(this, event, ...args);
    }, 25);
    return true;
  });
  const actual = await backend.execute(context({ onProcessLaunched: ({ pid }) => { leader = pid; } }));
  assert.equal(groupProbes, 2);
  assert.deepEqual(actual, { status: 'completed', finalText: 'late result' });
});

test('agy cancellation sends SIGTERM to the detached process group including descendants', { skip: process.platform === 'win32' }, async t => {
  const { backend, setScenario, context, traces } = fixture(t);
  const controller = new AbortController();
  setScenario({
    hold: 'descendant',
    ready: step(1, 'ACTIVE', 'agent_response', { text_delta: 'ready' })
  });
  const actual = await backend.execute(context({
    signal: controller.signal,
    onEvent: event => { if (event.type === 'text_delta') controller.abort(); }
  }));
  assert.equal(actual.status, 'interrupted');
  const [parent, child] = traces();
  assert.equal(parent.kind, 'run');
  assert.equal(child.kind, 'descendant');
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  assert.equal(isProcessGroupAlive(parent.pid), false);
});

test('agy escalates cancellation to SIGKILL and retains cancel_unconfirmed while group liveness is unconfirmed', {
  skip: process.platform === 'win32', timeout: 60_000
}, async t => {
  const { backend, setScenario, context, traces } = fixture(t);
  setScenario({ hold: 'kill', ready: step(1, 'ACTIVE', 'agent_response', { text_delta: 'ready' }) });
  const kill = process.kill.bind(process);
  const signals = [];
  let trackedGroup;
  let abort;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === trackedGroup) {
      if (signal === 0) return true; // Simulate a surviving group member after killing the mock leader.
      signals.push(signal);
    }
    return kill(pid, signal);
  });
  const actual = await backend.execute(context({
    registerAbortHandler: handler => { abort = handler; },
    onProcessLaunched: ({ pid }) => { trackedGroup = -pid; },
    onEvent: event => { if (event.type === 'text_delta') void abort(); }
  }));
  assert.equal(actual.status, 'cancel_unconfirmed');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.throws(() => kill(traces()[0].pid, 0), { code: 'ESRCH' });
});

test('agy settings migrate the original platform config and validate the new fields', t => {
  const { dir, bin } = fixture(t);
  const settingsFile = join(dir, 'settings.json');
  const old = createDefaultSettings();
  delete old.platforms.agy;
  old.version = 17;
  old.platforms.claude.defaultModel = 'custom-opus';
  old.global.defaultBackend = 'gemini-desktop';
  const original = JSON.stringify(old);
  writeFileSync(settingsFile, original);
  const store = new SettingsStore(settingsFile);
  assert.equal(store.tamperedAlert, null);
  const { agy, ...legacyPlatforms } = store.get().platforms;
  assert.deepEqual(legacyPlatforms, old.platforms);
  assert.deepEqual(store.get().global, old.global);
  assert.deepEqual(agy, {
    enabled: true, bin: '', transport: 'stream-json', defaultModel: 'default', defaultEffort: '',
    defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', quotaTier: '', maxConcurrent: 3
  });
  assert.equal(store.checkDiskIntegrity(), true);
  assert.equal(store.tamperedAlert, null);
  assert.equal(readFileSync(settingsFile, 'utf8'), original);
  assert.throws(() => store.update({ platforms: { agy: { maxConcurrent: 0 } } }, 17), { code: 'invalid-settings' });
  assert.throws(() => store.update({ platforms: { agy: { maxConcurrent: 33 } } }, 17), { code: 'invalid-settings' });
  assert.throws(() => store.update({ platforms: { agy: { bin: false } } }, 17), { code: 'invalid-settings' });
  store.update({ global: { defaultBackend: 'agy' }, platforms: { agy: { bin, maxConcurrent: 32 } } }, 17);
  assert.equal(store.get().platforms.agy.maxConcurrent, 32);
  assert.equal(new SettingsStore(settingsFile).get().platforms.agy.bin, bin);
  writeFileSync(settingsFile, original);
  assert.equal(store.checkDiskIntegrity(), false);
  assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).platforms.agy.bin, bin);
});

test('agy model directory parses piped output, shares in-flight refreshes, expires and falls back', async t => {
  const { backend, bin, setScenario, traces, paths } = fixture(t);
  const settings = { platforms: { agy: { bin } } };
  const stdout = [
    'Fetching available models...', '\x1b[36mclaude-opus-5-5-high\x1b[0m\tClaude Opus 5.5 (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)', 'gemini-next-medium  Gemini Next (Medium)',
    'gemini-4-neon-xhigh\tDuplicate', 'gemini-pro-orchestrator', 'warning:  an unrelated diagnostic',
    'provider/model\tSlash', 'model:version\tColon', 'model@partner\tAt sign', '-bad-model\tFlag',
    `${'a'.repeat(65)}\tToo long`, `${'m'.repeat(64)}\tLongest valid ID`,
    '  model_v1.2-none\tClean ID (None)  '
  ].join('\r\n');
  const parsed = parseAgyModelsOutput(stdout);
  assert.deepEqual(parsed.map(m => m.id), [
    'claude-opus-5-5-high', 'gemini-4-neon-xhigh', 'gemini-next-medium', 'gemini-pro-orchestrator',
    'm'.repeat(64), 'model_v1.2-none'
  ]);
  assert.deepEqual(parsed.map(m => m.efforts), [['high'], ['xhigh'], ['medium'], [], [], ['none']]);
  const store = new SettingsStore(paths.settingsJson);
  for (const { id } of parsed) {
    store.update({ platforms: { agy: { defaultModel: id } } }, store.get().version);
    assert.equal(store.get().platforms.agy.defaultModel, id);
  }
  assert.equal(MODEL_CATALOG.agy.filter(m => m.id !== 'default').length, 24);
  assert.ok(MODEL_CATALOG.agy.some(m => m.id === 'gemini-helium-high'));
  assert.ok(MODEL_CATALOG.agy.some(m => m.id === 'gemini-pro-orchestrator-argon'));
  setScenario({ models: stdout });
  assert.deepEqual(await backend.probe(settings), { available: true, bin, version: 'agy v1.5.28', semver: '1.5.28', capabilities: { acpProbe: false } });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const [first, second] = await Promise.all([backend.getModels(settings), backend.getModels(settings)]);
  assert.deepEqual(first, [MODEL_CATALOG.agy[0], ...parsed]);
  assert.equal(second, first);
  assert.equal(traces().filter(e => e.kind === 'models').length, 1);
  setScenario({ exitCode: 1 });
  assert.equal(await backend.getModels(settings), first);
  now += 10 * 60_000 + 1;
  assert.deepEqual(await backend.getModels(settings), first);
  assert.equal(backend.getCatalogMeta().catalogStale, true);
  assert.equal(traces().filter(e => e.kind === 'models').length, 2);
  setScenario({ models: 'warning: no model rows' });
  assert.deepEqual(await backend.getModels(settings, { force: true }), first);
  assert.equal(backend.getCatalogMeta().catalogStale, true);
  assert.equal(traces().filter(e => e.kind === 'models').length, 3);
  const cold = createAgyBackend({ paths });
  assert.deepEqual(await cold.getModels(settings), MODEL_CATALOG.agy);
  assert.equal(cold.getCatalogMeta().modelSource, 'static-fallback');
});

test('agy observed context windows are isolated from legacy and per-backend keys after reload', t => {
  const { paths } = fixture(t);
  const reg = new ModelWindowRegistry(paths.modelWindowsJson);
  const model = 'claude-opus-5-5-high';
  reg.recordObserved(model, 999_999);
  assert.equal(reg.resolve('claude', model).contextWindow, 999_999);
  assert.equal(reg.resolve('agy', model).contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', model, { runtimeWindow: 220_000 }).windowSource, 'observed');
  reg.resolve('claude', model, { runtimeWindow: 800_000 });
  const reloaded = new ModelWindowRegistry(paths.modelWindowsJson);
  assert.equal(reloaded.resolve('agy', model).contextWindow, 220_000);
  assert.equal(reloaded.resolve('agy', model).windowSource, 'persisted');
  assert.equal(reloaded.resolve('claude', model).contextWindow, 800_000);
  assert.equal(reloaded.resolve('agy', 'gemini-4-hydrogen-high').contextWindow, 1_000_000);
  assert.equal(reloaded.resolve('agy', 'claude-sonnet-5.5').contextWindow, 1_000_000);
  assert.equal(reloaded.resolve('agy', 'gpt-6.2-sol').available, false);
  assert.equal(reloaded.resolve('agy', 'gemini-40').available, false);
});

test('agy scheduler enforces the platform cap while admitting other backends', async t => {
  const { paths } = fixture(t);
  const orchestrator = new Orchestrator({ paths, settingsStore: { get: createDefaultSettings } });
  const controller = new AbortController();
  await Promise.all(Array.from({ length: LIMITS.AGY_DEFAULT_CONCURRENCY }, () => orchestrator.acquireSlot(controller.signal, 'agy')));
  let nextStarted = false;
  const nextAgy = orchestrator.acquireSlot(controller.signal, 'agy').then(() => { nextStarted = true; });
  t.after(() => controller.abort());
  await orchestrator.acquireSlot(controller.signal, 'codex');
  assert.equal(nextStarted, false);
  orchestrator.releaseSlot('agy');
  await nextAgy;
  assert.equal(orchestrator.heldSlotsByBackend.get('agy'), 3);
});

test('agy SQLite dispatch persists actual model and usage, resumes with frozen settings, and forks', async t => {
  const { paths, cwd, bin, backend, setScenario, traces } = fixture(t);
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ platforms: { agy: { bin, defaultEffort: 'high' } } }, 1);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());
  const eventBus = new EventBus(db);
  const orchestrator = new Orchestrator({ paths, db, eventBus, settingsStore, backends: { agy: backend } });
  const run = async params => {
    const response = await orchestrator.run({ notifyOnComplete: false, ...params });
    await orchestrator.runPromises.get(response.runId);
    return response;
  };

  setScenario({
    frames: [init(), result('WAITING', { response: 'Please continue', usage: { input_tokens: 8, output_tokens: 2, thinking_tokens: 1 } })]
  });
  const first = await run({ backend: 'agy', cwd, prompt: 'first', permission: 'read-only', allowWebSearch: true });
  const session = await db.call('getSession', { sessionId: first.sessionId });
  assert.equal(session.status, 'input_required');
  assert.equal(session.startFingerprint.model, MODEL);
  assert.equal(session.startFingerprint.agyBin, bin);
  assert.equal(session.model, MODEL);
  assert.equal(session.backendSessionId, CONVERSATION);
  const usage = (await db.call('getRun', { runId: first.runId })).usage;
  assert.equal(usage.thinkingTokens, 1);
  assert.equal(usage.contextWindow, 1_000_000);
  assert.equal(usage.windowSource, 'family-table');
  assert.ok(!traces()[0].args.some(arg => /^--model(?:=|$)/.test(arg)));

  settingsStore.update({ platforms: { agy: { bin: join(cwd, 'missing'), defaultModel: 'gemini-4-carbon-low', defaultEffort: 'low' } } }, 2);
  setScenario({ frames: [init(), result('SUCCESS', { response: 'second answer' })] });
  await assert.rejects(orchestrator.run({ sessionId: first.sessionId, prompt: 'different permissions', permission: 'workspace-write' }), {
    code: 'permission-transition-requires-new-session'
  });
  const second = await run({ sessionId: first.sessionId, prompt: 'second', model: 'gemini-4-hydrogen-xhigh', effort: 'xhigh' });
  assert.equal(second.turn, 2);
  assert.deepEqual(traces()[1].args.slice(-4), ['--resume', CONVERSATION, `--model=${MODEL}`, '--effort=high']);
  assert.deepEqual(traces()[1].settings.permissions.allow, [`read_file(${cwd})`, 'read_url(*)']);
  assert.equal((await db.call('getRun', { runId: second.runId })).status, 'completed');

  await assert.rejects(orchestrator.fork({ sessionId: first.sessionId, prompt: 'fork', permission: 'workspace-write' }), {
    code: 'permission-transition-requires-new-session'
  });
  const COPY = 'agy-forked-conversation';
  const copyFrames = text => [init([], MODEL, COPY), step(4, 'DONE', 'agent_response', { text, usage: { input_tokens: 5, output_tokens: 3 } }),
    { event: 'result', result: { conversation_id: COPY, status: 'SUCCESS', response: text, usage: { input_tokens: 105, output_tokens: 53 } } }];
  setScenario({ acp: { sessionId: COPY }, frames: copyFrames('forked answer') });
  const fork = await orchestrator.fork({ sessionId: first.sessionId, prompt: 'fork', notifyOnComplete: false });
  await orchestrator.runPromises.get(fork.runId);
  const forkRun = await db.call('getRun', { runId: fork.runId });
  assert.equal(forkRun.status, 'completed');
  assert.deepEqual([forkRun.usage.inputTokens, forkRun.usage.outputTokens], [5, 3], 'the tokens of the parent are not counted again');
  const forked = await db.call('getSession', { sessionId: fork.sessionId });
  assert.deepEqual([forked.backendSessionId, forked.permission, forked.model], [COPY, 'read-only', MODEL]);
  assert.equal((await db.call('getSession', { sessionId: first.sessionId })).backendSessionId, CONVERSATION, 'the parent keeps its own conversation');
  assert.deepEqual(traces().find(x => x.method === 'session/fork').params, { sessionId: CONVERSATION, cwd, mcpServers: [] });
  const launched = traces().filter(x => x.kind === 'run').at(-1);
  assert.deepEqual(launched.args.slice(-4), ['--resume', COPY, `--model=${MODEL}`, '--effort=high']);
  assert.deepEqual(launched.settings.permissions.allow, [`read_file(${cwd})`, 'read_url(*)'], 'the fork runs under the policy of its parent');
  setScenario({ frames: copyFrames('second in the fork') });
  await run({ sessionId: fork.sessionId, prompt: 'continue the fork' });
  assert.ok(traces().at(-1).args.includes(COPY));

  settingsStore.update({ platforms: { agy: { bin } } }, 3);
  setScenario({ frames: [result('ERROR', { error: 'unknown model' })], models: `${MODEL}\tGemini 4 Neon (High)` });
  const withoutId = await run({ backend: 'agy', cwd, prompt: 'no conversation' });
  await assert.rejects(orchestrator.run({ sessionId: withoutId.sessionId, prompt: 'resume' }), { code: 'missing-conversation-id' });
  const listing = await orchestrator.list({ backend: 'agy', probe: true });
  assert.ok(listing.probes.agy.available);
  assert.deepEqual(listing.modelCatalog.agy.map(m => m.id), ['default', MODEL]);
});

test('an agy fork that cannot be copied starts no run and leaves nothing behind', async t => {
  const { backend, context, traces, setScenario } = fixture(t);
  const fork = extra => backend.execute(context({ isFork: true, forkFromBackendSessionId: CONVERSATION, model: MODEL, ...extra }));
  for (const [acp, code] of [[{ noFork: true }, 'fork-unsupported'], [{ sessionId: CONVERSATION }, 'agy-conversation-mismatch'],
    [{}, 'agy-conversation-mismatch'], [{ error: 'conversation not found' }, 'agy-fork-failed']]) {
    setScenario({ acp });
    await assert.rejects(fork(), { code });
  }
  setScenario({ acp: { hang: true } });
  const controller = new AbortController();
  const pending = fork({ signal: controller.signal });
  while (traces().filter(x => x.method === 'session/fork').length < 4) await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(pending, err => err.code !== 'agy-fork-failed');
  assert.ok(traces().every(x => x.kind !== 'run'));
  for (const { pid } of traces().filter(x => x.kind === 'acp')) assert.equal(isProcessGroupAlive(pid), false);
});

test('agy worktrees stay outside the recursively denied plugin data root', async t => {
  const { paths, cwd, bin, backend, traces } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'AGY Test');
  git('config', 'user.email', 'agy-test@example.invalid');
  writeFileSync(join(cwd, 'seed.txt'), 'fixture\n');
  git('add', 'seed.txt');
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'test fixture'));

  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ platforms: { agy: { bin } } }, 1);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());
  const orchestrator = new Orchestrator({ paths, db, eventBus: new EventBus(db), settingsStore, backends: { agy: backend } });

  const response = await orchestrator.run({
    backend: 'agy', cwd, prompt: 'inspect the worktree', worktree: true, notifyOnComplete: false
  });
  await orchestrator.runPromises.get(response.runId);
  const row = await db.call('getRun', { runId: response.runId });
  assert.equal(row.status, 'completed');
  const capture = traces()[0];
  const fromDataRoot = relative(paths.root, capture.cwd);
  assert.ok(isAbsolute(capture.cwd) && fromDataRoot.startsWith('../'));
  assert.equal(dirname(dirname(capture.cwd)), dirname(paths.root));
  assert.equal(capture.cwd.startsWith(paths.root), false);
  assert.equal(readFileSync(join(capture.cwd, 'seed.txt'), 'utf8'), 'fixture\n');
  assert.ok(capture.settings.permissions.deny.includes(`read_file(${paths.root})`));
  assert.ok(capture.settings.permissions.deny.includes(`read_file(${cwd})`));
  assert.ok(capture.settings.permissions.deny.includes(`write_file(${cwd})`));
  assert.ok(capture.settings.permissions.allow.includes(`write_file(${capture.cwd})`));
});

test('agy MCP run and list schemas accept and forward the fourth backend', async t => {
  const calls = [];
  const server = createMcpProxyServer({
    async call(method, args) {
      calls.push([method, args.backend]);
      if (method === 'subagent_list') return { sessions: [] };
      return { runId: 'agy-mock-run', sessionId: 'agy-mock-session', status: 'queued', turn: 1 };
    }
  });
  const client = new Client({ name: 'agy-test', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  for (const name of ['subagent_run', 'subagent_list']) {
    const tool = tools.find(entry => entry.name === name);
    assert.ok(tool.inputSchema.properties.backend.enum.includes('agy'));
  }
  await client.callTool({ name: 'subagent_list', arguments: { backend: 'agy' } });
  await client.callTool({ name: 'subagent_run', arguments: { backend: 'agy', cwd: '/tmp', prompt: 'test', waitMs: 0 } });
  assert.deepEqual(calls, [['subagent_list', 'agy'], ['subagent_run', 'agy']]);
});

test('agy refuses unverified work or mismatched policy and preserves pre-init CLI errors', async t => {
  const { backend, context, setScenario } = fixture(t);
  for (const [frames, code] of [
    [[result('SUCCESS')], 'agy-missing-init'],
    [[init([], MODEL, '')], 'missing-conversation-id'],
    [[init(null)], 'policy-mismatch'],
    [[{ ...init(), init: { ...init().init, permission_mode: 'always-proceed' } }], 'policy-mismatch'],
    [[result('ERROR', { error: 'Not logged in' })], 'agy-auth-required']
  ]) {
    setScenario({ frames });
    const actual = await backend.execute(context({ onBackendSessionId: assert.fail }));
    assert.equal(actual.errorCode, code);
  }
});

test('agy default model without init.model resumes by ID and stores only current-turn counters', async t => {
  const { paths, cwd, bin, backend, traces, setScenario } = fixture(t);
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ platforms: { agy: { bin } } }, 1);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());
  const o = new Orchestrator({ paths, db, eventBus: new EventBus(db), settingsStore, backends: { agy: backend } });
  const hello = init();
  delete hello.init.model;
  let sessionId;
  const turn = async frames => {
    setScenario({ frames: [hello, ...frames] });
    const run = await o.run({ backend: 'agy', cwd, sessionId, prompt: 'OK', permission: 'read-only' });
    sessionId = run.sessionId;
    await o.runPromises.get(run.runId);
    const row = await db.call('getRun', { runId: run.runId });
    assert.equal(row.status, 'completed');
    return row.usage;
  };
  await turn([result('SUCCESS', { response: 'ok', usage: { input_tokens: 21146, output_tokens: 40, thinking_tokens: 34 } })]);
  const second = await turn([
    step(4, 'DONE', 'agent_response', { usage: { input_tokens: 2460, output_tokens: 43, thinking_tokens: 37, cache_read_tokens: 18941 } }),
    result('SUCCESS', { response: 'ok', usage: { input_tokens: 23606, output_tokens: 83, thinking_tokens: 71, cache_read_tokens: 18941 } })
  ]);
  assert.deepEqual(traces()[1].args.slice(-2), ['--resume', CONVERSATION]);
  assert.deepEqual([second.inputTokens, second.outputTokens, second.thinkingTokens, second.cacheReadTokens], [2460,43,37,18941]);
  const third = await turn([result('SUCCESS', { response: 'ok', usage: { input_tokens: 23706, output_tokens: 86, thinking_tokens: 73, cache_read_tokens: 19941 } })]);
  assert.deepEqual([third.inputTokens, third.outputTokens, third.thinkingTokens, third.cacheReadTokens], [100,3,2,1000]);
});

test('agy stream parser emits rich tool targets, action labels, live status lines, command classification, and silent planner milestones', async t => {
  const { backend, setScenario, context } = fixture(t);
  setScenario({
    frames: [
      init(['search_web', 'read_file', 'run_command', 'update_focus']),
      step(2, 'DONE', 'agent_response', { duration_seconds: 5.9, usage: { input_tokens: 12000, output_tokens: 90, thinking_tokens: 2400 } }),
      step(3, 'ACTIVE', 'tool', { tool_name: 'update_focus', tool_info: { name: 'update_focus', parameters: { focus: '正在检索公开教材' } } }),
      step(3, 'DONE', 'tool', { tool_name: 'update_focus', duration_seconds: 0.05 }),
      step(4, 'ACTIVE', 'tool', { tool_name: 'search_web', tool_info: { name: 'search_web', parameters: { query: '"2-3 Trees" OpenDSA', domain: 'opendsa-server.cs.vt.edu' } } }),
      step(4, 'DONE', 'tool', { tool_name: 'search_web', duration_seconds: 6.5, tool_info: { name: 'search_web', output: '' } }),
      step(5, 'ACTIVE', 'tool', { tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/repo/a.mjs', StartLine: 10, EndLine: 40 } } }),
      step(5, 'DONE', 'tool', { tool_name: 'read_file', duration_seconds: 0.3, tool_info: { name: 'read_file', output: '31 lines, 900 bytes' } }),
      step(6, 'ACTIVE', 'tool', { tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'rg nope src/' } } }),
      step(6, 'DONE', 'tool', { tool_name: 'run_command', duration_seconds: 0.4, tool_info: { name: 'run_command', exit_code: 1, output: '' } }),
      step(7, 'DONE', 'agent_response', { text_delta: '已完成检索。', duration_seconds: 1.2, usage: { input_tokens: 2000, output_tokens: 30, thinking_tokens: 120 } }),
      result('SUCCESS', { response: '已完成检索。', usage: { input_tokens: 14000, output_tokens: 120, thinking_tokens: 2520 } })
    ]
  });
  const events = [];
  const statuses = [];
  const actual = await backend.execute(context({
    onEvent: ev => events.push(ev),
    onStatusLine: (text, phase) => statuses.push({ text, phase })
  }));
  assert.equal(actual.status, 'completed');

  const planNote = events.find(e => e.itemId === 'plan:agy:2');
  assert.ok(planNote && planNote.type === 'thinking_done' && planNote.payload?.milestone);
  assert.match(planNote.payload.text, /2\.4k tok/);
  assert.match(planNote.payload.text, /5\.9s/);
  assert.equal(events.some(e => e.itemId === 'plan:agy:7'), false, 'agent_response with text_delta does not emit duplicate plan milestone');

  const focusNote = events.find(e => e.itemId === 'note:agy:3');
  assert.equal(focusNote?.payload?.text, '正在检索公开教材');
  assert.equal(focusNote?.payload?.milestone, true);

  const webActive = events.find(e => e.itemId === 'tool:agy:4' && e.type === 'tool_call');
  const webDone = events.find(e => e.itemId === 'tool:agy:4' && e.type === 'tool_call_update');
  assert.equal(webActive?.payload?.actionLabel, '联网搜索');
  assert.equal(webActive?.payload?.toolKind, 'web');
  assert.equal(webActive?.payload?.target, '"2-3 Trees" OpenDSA @ opendsa-server.cs.vt.edu');
  assert.match(webActive?.payload?.inputPreview || '', /query: "2-3 Trees" OpenDSA/);
  assert.equal(webDone?.payload?.target, '"2-3 Trees" OpenDSA @ opendsa-server.cs.vt.edu');
  assert.equal(webDone?.payload?.durationMs, 6500);

  const readDone = events.find(e => e.itemId === 'tool:agy:5' && e.type === 'tool_call_update');
  assert.equal(readDone?.payload?.actionLabel, '读取');
  assert.equal(readDone?.payload?.target, '/repo/a.mjs:10-40');

  const cmdDone = events.find(e => e.itemId === 'tool:agy:6' && e.type === 'tool_call_update');
  assert.equal(cmdDone?.status, 'neutral', 'rg exit 1 is classified as neutral no-match');
  assert.equal(cmdDone?.payload?.exitCode, 1);

  assert.ok(statuses.some(s => /正在联网搜索 "2-3 Trees" OpenDSA/.test(s.text)));
  assert.ok(statuses.some(s => /正在读取 \/repo\/a\.mjs:10-40/.test(s.text)));
});

test('agy stream-json opts into memory isolation per run', async t => {
  const { backend, context, traces } = fixture(t);
  for (const memoryIsolated of [true, false]) {
    await backend.execute(context({ startFingerprint: { memoryIsolated } }));
    assert.equal(traces().at(-1).memory, memoryIsolated ? '1' : undefined);
  }
});
