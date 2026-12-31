import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGuardPolicy } from '../src/backends/claude/guard-policy.mjs';
import { createClaudeBackend, createClaudeStreamParser } from '../src/backends/claude/index.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { DbClient } from '../src/db/client.mjs';
import { kernelProcessInfo } from '../src/shared/peer-auth.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

const guard = fileURLToPath(new URL('../dist/hook-guard.mjs', import.meta.url));
function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-hotfix-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function claudeFixture(t) {
  const root = tempRoot(t);
  const home = join(root, 'home');
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const config = join(home, '.gemini', 'config');
  const pluginRoot = join(config, 'plugins', 'agy-subagents');
  const src = join(pluginRoot, 'src');
  const ordinary = join(root, 'workspace');
  const sibling = join(config, 'plugins', 'other-plugin');
  const paths = getDataPaths(join(pluginRoot, 'private-data'));
  for (const dir of [src, ordinary, sibling, paths.root, join(pluginRoot, 'dist'), join(home, '.ssh')]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(guard, join(pluginRoot, 'dist', 'hook-guard.mjs'));
  const defaultPolicy = { paths, pluginRoot, permission: 'read-only', effectiveCwd: pluginRoot };
  return { root, home, previousHome, config, pluginRoot, src, ordinary, sibling, paths, defaultPolicy };
}

function runHook(root, policy, toolName, toolInput) {
  const policyPath = join(root, 'test-policy.json');
  writeFileSync(policyPath, JSON.stringify(policy));
  const res = spawnSync(process.execPath, [guard, '--mode', 'pre-tool-use', '--policy', policyPath], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
    encoding: 'utf8'
  });
  assert.ifError(res.error);
  assert.ok([0, 2].includes(res.status), res.stderr);
  return res.status;
}

test('Claude hook allows source reads and checks sensitive files and data before the source exception', t => {
  const { root, pluginRoot, paths, src, sibling, config, defaultPolicy } = claudeFixture(t);
  const policy = createGuardPolicy(defaultPolicy);
  assert.deepEqual(policy.readOnlyAllowedRoots, [pluginRoot]);
  assert.deepEqual(policy.writeProtectedRoots, [pluginRoot]);
  const hook = (tool, input) => runHook(root, policy, tool, input);
  assert.equal(hook('Read', { file_path: 'src/index.mjs' }), 0);
  assert.equal(hook('Glob', { pattern: 'src/**/*.mjs' }), 0);
  assert.equal(hook('Grep', { pattern: 'export', path: src }), 0);
  for (const path of ['.git/config', 'src/.env', 'src/.env.debug', 'src/debug.log',
    'src/.hidden/debug.log', 'src/.debug.log', join(paths.root, 'secret'), join(sibling, 'README.md'),
    join(config, 'settings.json')]) {
    assert.equal(hook('Read', { file_path: path }), 2, path);
  }
  for (const pattern of ['.git/config', 'src/.env.*', 'src/*.log', 'private-data/**']) {
    assert.equal(hook('Glob', { pattern }), 2, pattern);
  }
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    assert.equal(hook(tool, { file_path: join(src, 'index.mjs') }), 2);
  }
  assert.equal(hook('Bash', { command: 'cat src/index.mjs' }), 2);

  symlinkSync(join(src, '.env'), join(src, 'env-link'));
  assert.equal(hook('Read', { file_path: 'src/env-link' }), 2);
  symlinkSync(paths.root, join(src, 'data-link'));
  assert.equal(hook('Glob', { path: src, pattern: 'data-link/*' }), 2);
  assert.throws(() => createGuardPolicy({ ...defaultPolicy, paths: getDataPaths(pluginRoot) }),
    { code: 'cwd-blocked-by-guardrail' });
});

test('Claude hook checks missing Grep paths and relative Glob traversal against both path spellings', t => {
  const { root, home, pluginRoot, paths, ordinary, src, defaultPolicy } = claudeFixture(t);
  const read = createGuardPolicy({ ...defaultPolicy, effectiveCwd: src });
  const hook = (tool, input) => runHook(root, read, tool, input);
  assert.equal(hook('Grep', { pattern: 'export' }), 0);
  assert.equal(hook('Glob', { pattern: './public/*.mjs' }), 0);
  assert.equal(hook('Glob', { pattern: '../../*/../settings.json' }), 2);
  assert.equal(hook('Glob', { path: ordinary, pattern: '../home/.ssh/?d_*' }), 2);
  assert.equal(hook('Glob', { pattern: '../.git/config' }), 2);
  assert.equal(hook('Glob', { pattern: '../private-data/**/*' }), 2);
  assert.equal(hook('Glob', { pattern: join(home, '.ssh', '[a-z]*') }), 2);
  assert.equal(hook('Grep', { pattern: 'secret', glob: '*.log' }), 2);
  assert.equal(runHook(root, { ...read, effectiveCwd: paths.root }, 'Grep', { pattern: 'secret' }), 2);
  assert.equal(runHook(root, { ...read, effectiveCwd: home }, 'Grep', { pattern: 'secret' }), 2);

  const full = createGuardPolicy({ ...defaultPolicy, permission: 'full-access', effectiveCwd: ordinary });
  for (const tool of ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    assert.equal(runHook(root, full, tool, { file_path: join(src, 'index.mjs') }), 2);
  }
  for (const command of [
    `cat "${pluginRoot}/src/index.mjs"`, 'cat $HOME/.gemini/config/plugins/agy-subagents/src/index.mjs',
    'cat ../home/.gemini/config/plugins/agy-subagents/src/index.mjs',
    'cd ../home && cat .gemini/config/plugins/agy-subagents/src/index.mjs'
  ]) {
    assert.equal(runHook(root, full, 'Bash', { command }), 2, command);
  }
  assert.equal(runHook(root, full, 'Bash', { command: 'rg "shutdown" src/' }), 0);
});

function fakeClaude(t) {
  const fixture = claudeFixture(t);
  const { root, paths, ordinary, pluginRoot } = fixture;
  const bin = join(root, 'fake-claude');
  const framesPath = join(root, 'frames.json');
  writeFileSync(bin, `#!${process.execPath}
const { readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const settings = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8'));
execFileSync('/bin/sh', ['-c', settings.hooks.SessionStart[0].hooks[0].command], { input: '{}' });
process.stdin.resume();
process.stdin.on('end', () => {
  for (const frame of JSON.parse(readFileSync(${JSON.stringify(framesPath)}, 'utf8'))) {
    console.log(JSON.stringify(frame));
  }
});
`, { mode: 0o700 });
  const backend = createClaudeBackend({ paths, pluginRoot, claudeBin: bin });
  const success = { type: 'result', subtype: 'success', is_error: false, result: 'fixture complete' };
  let launched = 0;
  let runtime;
  const execute = ({ effectiveCwd = ordinary, permission = 'read-only', frames = [], worktreePath, last = success } = {}) => {
    writeFileSync(framesPath, JSON.stringify([...frames, last]));
    return backend.execute({
      runId: 'hotfix-run', sessionId: 'fixture', cwd: effectiveCwd, effectiveCwd, worktreePath, permission, prompt: 'fixture',
      registerAbortHandler() {}, async onBackendSessionId() {}, onStatusLine() {}, onEvent() {}, onUsage() {},
      modelWindows: { resolve: () => ({}) },
      async onProcessLaunched() {
        launched++;
        const dir = join(paths.runsRuntimeDir, 'hotfix-run');
        runtime = ['policy.json', 'claude-settings.json'].map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')));
      }
    });
  };
  return { ...fixture, execute, launches: () => launched, runtime: () => runtime };
}

test('Claude refuses protected cwd before spawning and generates settings from the source exception', async t => {
  const f = fakeClaude(t);
  const alias = join(f.root, 'ssh-alias');
  symlinkSync(join(f.home, '.ssh'), alias);
  const pluginAlias = join(f.root, 'plugin-alias');
  symlinkSync(f.pluginRoot, pluginAlias);
  const downloads = join(f.home, 'Downloads');
  mkdirSync(downloads);
  for (const effectiveCwd of [
    join(f.home, '.ssh'), f.home, '/', '/Users', join(f.home, '.gemini'), f.config, alias,
    join(f.config, 'plugins'), f.paths.root, pluginAlias
  ]) {
    await assert.rejects(f.execute({ effectiveCwd }), { code: 'cwd-blocked-by-guardrail' });
  }
  await assert.rejects(f.execute({ effectiveCwd: f.pluginRoot, permission: 'workspace-write' }),
    { code: 'cwd-blocked-by-guardrail' });
  assert.equal(f.launches(), 0);
  assert.equal(existsSync(f.paths.runsRuntimeDir), false);

  assert.equal((await f.execute({ effectiveCwd: f.pluginRoot })).status, 'completed');
  const [policy, settings] = f.runtime();
  const deny = settings.permissions.deny;
  assert.deepEqual(policy.readOnlyAllowedRoots, [f.pluginRoot]);
  assert.ok(!deny.includes(`Read(/${f.pluginRoot}/**)`));
  assert.ok(!deny.includes(`Read(/${f.config}/**)`));
  for (const tool of ['Write', 'Edit']) {
    assert.ok(deny.includes(`${tool}(/${f.pluginRoot}/**)`));
  }
  for (const path of ['.git/config', '.env', '.env.*', '*.log']) {
    assert.ok(deny.includes(`Read(/${f.pluginRoot}/**/${path})`), path);
  }
  assert.ok(deny.includes(`Read(/${f.paths.root}/**)`));

  assert.equal((await f.execute({ effectiveCwd: f.src })).status, 'completed');
  assert.deepEqual(f.runtime()[0].readOnlyAllowedRoots, [f.src]);
  assert.equal((await f.execute({ effectiveCwd: f.sibling })).status, 'completed');
  assert.deepEqual(f.runtime()[0].readOnlyAllowedRoots, [f.sibling]);
  const bad = join(f.config, 'plugins', '..bad');
  mkdirSync(bad);
  await assert.rejects(f.execute({ effectiveCwd: bad }), { code: 'cwd-blocked-by-guardrail' });
  for (const effectiveCwd of [f.ordinary, downloads]) {
    assert.equal((await f.execute({ effectiveCwd, permission: 'full-access' })).status, 'completed');
  }
  assert.ok(f.runtime()[1].permissions.deny.includes(`Read(/${f.pluginRoot}/**)`));

  // On this host the real home directory is outside the system temp directories.
  if (f.previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = f.previousHome;
  for (const effectiveCwd of [tmpdir(), '/tmp']) {
    assert.doesNotThrow(() => createGuardPolicy({ ...f.defaultPolicy, permission: 'full-access', effectiveCwd }));
  }
});

test('Claude rejects a symlinked plugin directory that resolves into other Gemini config', t => {
  const { config, defaultPolicy, sibling } = claudeFixture(t);
  const plugins = join(config, 'plugins');
  renameSync(plugins, join(config, 'credentials'));
  symlinkSync(join(config, 'credentials'), plugins);
  assert.throws(() => createGuardPolicy({ ...defaultPolicy, effectiveCwd: sibling }),
    { code: 'cwd-blocked-by-guardrail' });
});

test('Claude keeps the ordinary daemon-owned worktree exception scoped to that worktree', t => {
  const { defaultPolicy, root, pluginRoot } = claudeFixture(t);
  const paths = getDataPaths(join(root, 'data'));
  const worktreePath = join(paths.worktreesDir, 'session-1');
  mkdirSync(worktreePath, { recursive: true });
  const policy = createGuardPolicy({
    ...defaultPolicy, paths, worktreePath, effectiveCwd: worktreePath, permission: 'workspace-write'
  });
  assert.equal(runHook(root, policy, 'Write', { file_path: 'file.mjs' }), 0);
  assert.equal(runHook(root, policy, 'Read', { file_path: join(paths.stateDir, 'state.db') }), 2);
  assert.equal(runHook(root, policy, 'Write', { file_path: join(pluginRoot, 'file.mjs') }), 2);
});

const toolUses = (...uses) => ({
  type: 'assistant',
  message: { id: 'assistant-1', content: uses.map(([id, file_path]) => ({
    type: 'tool_use', id, name: 'Read', input: { file_path }
  })) }
});
const results = (...calls) => ({
  type: 'user',
  message: { content: calls.map(([id, content, is_error]) => ({ type: 'tool_result', tool_use_id: id, content, is_error })) }
});

test('Claude terminal marks all-denied runs failed even when the CLI reports success', async t => {
  const f = fakeClaude(t);
  const use = toolUses(['a', 'src/a.mjs'], ['b', 'src/b.mjs'], ['c', 'src/c.mjs']);
  const denied = results(['a', [{ type: 'text', text: 'agy-subagents guardrail blocked this path' }], true],
    ['b', 'Read denied by your permission settings', true]);
  const system = { type: 'system', subtype: 'permission_denied', tool_name: 'Read', tool_use_id: 'b' };
  const failed = await f.execute({ frames: [use, system, denied] });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'guardrail-all-denied');
  assert.match(failed.errorMessage, /拒绝 2 次.*连续 2 次.*src\/a\.mjs/);
  const onlySystem = await f.execute({ frames: [use, { ...system, tool_use_id: 'c' }] });
  assert.equal(onlySystem.errorCode, 'guardrail-all-denied');
  assert.match(onlySystem.errorMessage, /src\/c\.mjs/);
  const mixed = await f.execute({ frames: [use, system, denied, results(['c', 'source read', false])] });
  assert.deepEqual(mixed, { status: 'completed', finalText: 'fixture complete' });
  const parser = createClaudeStreamParser();
  t.after(() => parser.dispose());
  parser.processMessage(results(...Array.from({ length: 5 }, (_, i) => [
    `failed-${i}`, 'denied by your permission settings', true
  ])));
  assert.equal(parser.state.consecutiveGuardrailDenials, 5);
  parser.processMessage(results(['success', 'file content quotes agy-subagents guardrail', false]));
  assert.equal(parser.state.consecutiveGuardrailDenials, 0);
  assert.equal(parser.state.successfulToolCalls, 1);
});

test('Gemini PID probe validates the bundle path and exact main executable name', async () => {
  const processes = [
    [101, 'Gemini', '/Applications/Gemini.app/Contents/MacOS/Gemini'],
    [102, 'Gemini', '/Applications/Gemini.app/Contents/MacOS/Gemini --disable-gpu'],
    [103, 'Custom Gemini', '/Users/test/Applications/Custom Launchers/Custom Gemini.app/Contents/MacOS/Custom Gemini'],
    [104, 'GeminiAppLauncher', '/Users/test/Applications/Custom Launchers/Custom Gemini.app/Contents/MacOS/GeminiAppLauncher'],
    [105, 'crashpad_handler', '/Applications/Gemini.app/Contents/Frameworks/crashpad_handler'],
    [106, 'crashpad_handler', '/bin/crashpad_handler --parent /Applications/Gemini.app/Contents/MacOS/Gemini'],
    [107, 'Gemini', '/Applications/Other.app/Contents/MacOS/Gemini']
  ];
  const driver = new DesktopRuntime({
    launcherAppPath: '/Users/test/Applications/Custom Launchers/Custom Gemini.app',
    async execPgrep(file, [flag, expression], { signal }) {
      assert.equal(file, '/usr/bin/pgrep');
      signal?.throwIfAborted();
      const match = ({ status }) => {
        assert.ok(status === 0 || status === 1);
        return status === 0;
      };
      const pids = processes.filter(([, name, argv]) => match(spawnSync('/usr/bin/grep', ['-E', expression], {
        input: (flag === '-f' ? argv : name) + '\n'
      }))).map(([pid]) => pid);
      if (!pids.length) throw Object.assign(new Error('No matches'), { code: 1 });
      return pids.join('\n') + '\n';
    }
  });
  assert.deepEqual(await driver.listGeminiPids(), [101, 102, 103]);
  processes.splice(0, 3);
  assert.deepEqual(await driver.listGeminiPids(), []);
  const reason = new Error('probe aborted');
  await assert.rejects(driver.listGeminiPids(AbortSignal.abort(reason)), reason);
  const broken = new DesktopRuntime({ async execPgrep() { throw Object.assign(new Error('pgrep failed'), { code: 2 }); } });
  await assert.rejects(broken.listGeminiPids(), /pgrep failed/);
});

const missingWindow = (message = 'Gemini.app main window not found') =>
  Object.assign(new Error(message), { code: 'gemini-window-not-found' });
const flush = () => new Promise(resolve => setImmediate(resolve));

function geminiFixture(t, { driver: overrides, revokeState = 'drained' } = {}) {
  const root = tempRoot(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  let serial = 0;
  let revokeCount = 0;
  const driver = {
    cachedWindow: null,
    async dispatchNewTask() {
      this.cachedWindow = { pid: 701, windowId: 1 };
      return { ok: true, submitted: true, convId: 'conversation', started: true, beforeIds: [] };
    },
    async replyToConversation() {
      this.cachedWindow = { pid: 701, windowId: 1 };
      return { ok: true, submitted: true };
    },
    async getSidebar() { throw missingWindow(); },
    async stopConversation() { throw missingWindow('AX target disappeared'); },
    ...overrides
  };
  const wakeOutboxes = new Map();
  const backend = createGeminiDesktopBackend({
    budgetClock: { nowMono: () => Date.now() },
    paths: getDataPaths(root), driver,
    isScreenLocked: async () => false,
    adminClient: {
      paths: { eventsJsonl: join(root, 'fake-host-events.jsonl') },
      async issueRun() { return { generation: 'gen', run_token: 'fixture-token', run_secret: 'fixture-secret' }; },
      getDrainProof(key) { return { ...key, state: revokeState, still_alive: 0, in_flight_calls: 0 }; },
      async revokeRun() {
        revokeCount++;
        return { state: revokeState, still_alive: 0, in_flight_calls: 0 };
      }
    },
    watchOutbox(dir, wake) {
      wakeOutboxes.set(dir, wake);
      return Object.assign(new EventEmitter(), { close() { wakeOutboxes.delete(dir); } });
    }
  });
  function start({ turn = 1 } = {}) {
    const runId = 'run-' + ++serial;
    const sessionId = 'session-' + serial;
    const controller = new AbortController();
    const statuses = [];
    const events = [];
    let abortHandler;
    let settled = false;
    const execution = backend.execute({
      runId, sessionId, turn, isResume: turn > 1, backendSessionId: turn > 1 ? 'conversation' : undefined,
      prompt: 'fixture', permission: 'read-only', model: 'neon', effectiveCwd: root, signal: controller.signal,
      settings: { platforms: { 'gemini-desktop': { maxConcurrent: 1 } } },
      registerAbortHandler(fn) { abortHandler = fn; },
      async onBackendSessionId() {}, async onUsage() {}, onEvent: ev => events.push(ev),
      onStatusLine: (...status) => statuses.push(status)
    }).finally(() => { settled = true; });
    t.after(async () => {
      controller.abort();
      await execution.catch(() => {});
    });
    return {
      execution, events, statuses, isSettled: () => settled,
      async cancel() {
        controller.abort();
        return await abortHandler();
      },
      deliver() {
        const [outbox, wake] = [...wakeOutboxes].find(([dir]) => dir.includes('/' + sessionId + '/'));
        const brief = readFileSync(join(outbox, '..', 'TASK.md'), 'utf8');
        const handoff_nonce = /\*\*Handoff Nonce\*\*: \x60([a-f0-9]+)\x60/.exec(brief)[1];
        writeFileSync(join(outbox, 'RESULT.md'), 'fixture delivery');
        writeFileSync(join(outbox, 'DONE.json'), JSON.stringify({ task_id: sessionId, turn, handoff_nonce, status: 'completed' }));
        wake('change', 'DONE.json');
      }
    };
  }
  return {
    start, driver, backend, revokes: () => revokeCount,
    async advance(ms) {
      for (let remaining = ms; remaining > 0; remaining -= 2500) {
        t.mock.timers.tick(Math.min(remaining, 2500));
        await flush();
      }
    }
  };
}

test('Gemini fails after two empty PID probes separated by five seconds and frees its slot', async t => {
  const probes = [];
  const f = geminiFixture(t, { driver: {
    async listGeminiPids(signal) {
      assert.ok(signal);
      probes.push(Date.now());
      return [];
    }
  } });
  const run = f.start();
  await flush();
  await f.advance(20_000);
  assert.equal(probes.length, 1);
  assert.equal(run.isSettled(), false);
  await f.advance(2500);
  assert.equal(probes.length, 1);
  await f.advance(2500);
  assert.equal(probes[1] - probes[0], 5000);
  assert.deepEqual(await run.execution, {
    status: 'failed', errorCode: 'gemini-app-exited',
    errorMessage: 'Gemini.app 主进程已退出或崩溃，任务中断且未产生交付文件。'
  });
  assert.equal(f.revokes(), 1);
  const next = f.start();
  await flush();
  next.deliver();
  assert.equal((await next.execution).status, 'completed');
});

test('Gemini keeps listening with a hidden window and resets an empty-probe streak', async t => {
  const pids = [[], [701], []];
  const f = geminiFixture(t, { driver: {
    async getSidebar() { throw new Error('gemini-window-not-found'); },
    async listGeminiPids() { return pids.shift() ?? [701]; }
  } });
  const run = f.start({ turn: 2 });
  await flush();
  await f.advance(40_000);
  assert.equal(run.isSettled(), false);
  assert.ok(run.statuses.some(([line]) => line.includes('窗口已隐藏或最小化，进程仍在运行')));
  run.deliver();
  assert.equal((await run.execution).status, 'completed');
  assert.deepEqual(run.events.find(ev => ev.type === 'delivery_warning')?.payload,
    {code:'incomplete-write-proof',verifiedCount:0,missing:['RESULT.md','DONE.json']});
});

test('Gemini honors delivery before probing or if it arrives during the second PID probe', async t => {
  let run;
  let probes = 0;
  let scans = 0;
  const f = geminiFixture(t, { driver: {
    async getSidebar() {
      if (++scans === 1) run.deliver();
      throw missingWindow();
    },
    async listGeminiPids() {
      if (++probes === 2) run.deliver();
      return [];
    }
  } });
  run = f.start();
  await flush();
  await f.advance(20_000);
  assert.equal((await run.execution).status, 'completed');
  assert.equal(probes, 0);
  run = f.start();
  await flush();
  await f.advance(25_000);
  assert.equal((await run.execution).status, 'completed');
  assert.equal(probes, 2);
});

test('Gemini drops the stale window on a PID change and finds the conversation again', async t => {
  let scans = 0;
  const f = geminiFixture(t, { driver: {
    async listGeminiPids() { return [702]; },
    async getSidebar() {
      // The first look comes before the reply is sent.
      if (++scans === 1) return [{ convId: 'conversation', status: 'Ready' }];
      if (scans === 2) throw missingWindow();
      assert.equal(this.cachedWindow, null);
      this.cachedWindow = { pid: 702, windowId: 2 };
      return [{ convId: 'conversation', status: 'In progress' }];
    }
  } });
  const run = f.start({ turn: 2 });
  await flush();
  await f.advance(20_000);
  assert.ok(run.statuses.some(([line]) => line.includes('已重启，正在重新定位会话')));
  await f.advance(20_000);
  assert.equal(scans, 3);
  assert.equal(f.driver.cachedWindow.pid, 702);
  run.deliver();
  assert.equal((await run.execution).status, 'completed');
});

for (const { name, pids, identityPending, revokeState, expected } of [
  { name: 'confirmed conversation and drained host', pids: [], expected: 'interrupted' },
  { name: 'pending identity and drained host', pids: [], identityPending: true, expected: 'interrupted' },
  { name: 'live main process', pids: [701], expected: 'cancel_unconfirmed' },
  { name: 'undrained host', pids: [], revokeState: 'revoking', expected: 'cancel_unconfirmed' }
]) {
  test(`Gemini cancellation with a missing window and ${name}`, async t => {
    let probes = 0;
    const f = geminiFixture(t, { revokeState, driver: {
      async dispatchNewTask({onSubmitted}) {
        onSubmitted({pid: pids.length ? process.pid : 2147483647});
        return { ok: true, submitted: true, identityPending, convId: identityPending ? '' : 'conversation', started: true, beforeIds: [] };
      },
      async getSidebar() { throw new Error('Gemini.app main window not found'); },
      async listGeminiPids(signal) {
        assert.equal(signal, undefined);
        probes++;
        return pids;
      }
    } });
    const run = f.start();
    await flush();
    const abort = await run.cancel();
    const result = await run.execution;
    assert.equal(probes, 0);
    assert.equal(abort.status, expected);
    assert.equal(result.status, expected);
    if (pids.length === 0) {
      assert.equal(result.cancellationProof.axStop.stopped, true);
      assert.equal(result.cancellationProof.desktopStopProof.kind, 'process-exited');
    } else {
      assert.equal(result.cancellationProof.axStop.stopped, false);
    }
    if (expected === 'interrupted') {
      const next = f.start();
      await flush();
      next.deliver();
      assert.equal((await next.execution).status, 'completed');
    } else {
      assert.equal(result.errorCode, 'cancel-unconfirmed');
    }
  });
}

const sidebarRows = count => Array.from({ length: count }, (_, n) => ({ convId: `other-${n}`, status: 'Completed' }));
for (const [name, rows, stopped] of [
  ['149 idle rows exclude the target', sidebarRows(149), true],
  ['150 idle rows may be incomplete', sidebarRows(150), false],
  ['160 idle rows hit the sidebar limit', sidebarRows(160), false],
  ['another row is in progress', [{ convId: 'other', status: 'In progress' }], true],
  ['the target is still listed', [{ convId: 'conversation', status: 'Completed' }], false],
  ['the sidebar is empty', [], false],
  ['the sidebar response is invalid', null, false]
]) {
  test(`Gemini conversation-not-found cancellation when ${name}`, async t => {
    const appIdentity = { pid: process.pid, startUs: kernelProcessInfo(process.pid)?.startUs ?? 1, windowId: 7 };
    const f = geminiFixture(t, { driver: {
      async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conversation', appIdentity }; },
      async stopConversation() {
        return { stopped: false, code: 'conversation-not-found', error: 'Conversation not found after the main window disappeared' };
      },
      async getSidebar() { return rows; },
      async getSidebarEvidence() {
        return { ...appIdentity, ok: true, rows, complete: Boolean(rows?.length), sidebarBounded: rows?.length >= 150 };
      },
      async listGeminiPids() { return []; }
    } });
    const run = f.start();
    await flush();
    const expected = stopped ? 'interrupted' : 'cancel_unconfirmed';
    const cancel = run.cancel();
    await flush();
    await f.advance(310);
    assert.equal((await cancel).status, expected);
    const result = await run.execution;
    assert.equal(result.status, expected);
    assert.equal(result.cancellationProof.axStop.stopped, stopped);
    assert.equal(result.cancellationProof.axStop.conversationMissing === true, stopped);
    if (name === 'the target is still listed') {
      assert.equal(f.backend.releaseIsolatedRun('run-1'), true);
      assert.equal(f.backend.releaseIsolatedRun('run-1'), false);
      const next = f.start();
      await flush();
      next.deliver();
      assert.equal((await next.execution).status, 'completed');
    }
  });
}

test('explicit archive releases an isolated Gemini session and preserves its output across recovery', async t => {
  const root = tempRoot(t);
  const paths = getDataPaths(root);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());
  const released = [];
  const backend = 'gemini-desktop';
  const orchestrator = new Orchestrator({
    db, paths, eventBus: new EventBus(db), settingsStore: new SettingsStore(paths.settingsJson),
    backends: { [backend]: {
      execute: async () => ({
        status: 'cancel_unconfirmed', errorCode: 'cancel-unconfirmed', finalText: 'partial answer'
      }),
      releaseIsolatedRun: runId => released.push(runId)
    } }
  });
  t.after(() => orchestrator.shutdown());
  const { sessionId, runId } = await orchestrator.run({ backend, cwd: root, prompt: 'fixture', notifyOnComplete: false });
  await orchestrator.runPromises.get(runId);
  assert.equal((await db.call('getSession', { sessionId })).status, 'cancel_unconfirmed');
  assert.equal(orchestrator.activeSessionRuns.get(sessionId), runId);
  assert.equal(orchestrator.unconfirmedRunsMeta.has(runId), true);
  assert.equal(orchestrator.heldSlots, 1);
  assert.deepEqual((await orchestrator.clearFinishedSessions()).clearedSessionIds, []);
  assert.deepEqual((await db.call('clearFinishedSessions')).clearedSessionIds, []);
  for (const archived of [undefined, false, 'true']) {
    await assert.rejects(orchestrator.archiveSession({ sessionId, archived }), { code: 'session-active' });
  }

  orchestrator.activeRuns.set('active-fixture', { sessionId });
  await assert.rejects(orchestrator.archiveSession({ sessionId, archived: true }), { code: 'session-active' });
  orchestrator.activeRuns.delete('active-fixture');
  orchestrator.startingSessionRuns.add(sessionId);
  await assert.rejects(orchestrator.archiveSession({ sessionId, archived: true }), { code: 'session-active' });
  orchestrator.startingSessionRuns.delete(sessionId);

  const raw = new DatabaseSync(paths.stateDb);
  try {
    // The worker may still be flushing events. Match its bounded SQLite busy timeout.
    raw.exec('PRAGMA busy_timeout = 5000');
    const setRunStatus = raw.prepare('UPDATE runs SET status = ? WHERE run_id = ?');
    for (const status of ['queued', 'starting', 'running', 'cancelling']) {
      setRunStatus.run(status, runId);
      await assert.rejects(orchestrator.archiveSession({ sessionId, archived: true }), { code: 'session-active' });
      assert.equal(orchestrator.unconfirmedRunsMeta.has(runId), true);
    }
    setRunStatus.run('cancel_unconfirmed', runId);
  } finally {
    raw.close();
  }

  const archive = orchestrator.archiveSession({ sessionId, archived: true });
  // A reaper result arriving after the archive starts must preserve the archived status.
  assert.equal(orchestrator.reclaimIsolatedSlot(runId), false);
  assert.equal((await archive).status, 'archived');
  assert.equal((await db.call('getSession', { sessionId })).status, 'archived');
  const run = await db.call('getRun', { runId });
  assert.equal(run.status, 'interrupted');
  assert.equal(run.errorCode, 'cancel-unconfirmed');
  assert.equal(run.finalText, 'partial answer');
  assert.deepEqual(await db.call('listNonTerminalRuns'), []);
  assert.deepEqual(released, [runId]);
  assert.equal(orchestrator.unconfirmedRunsMeta.has(runId), false);
  assert.equal(orchestrator.isolatedSlots.has(runId), false);
  assert.equal(orchestrator.activeSessionRuns.has(sessionId), false);
  assert.equal(orchestrator.heldSlots, 0);
  assert.equal((await orchestrator.archiveSession({ sessionId, archived: false })).status, 'idle');
});

test('refused tools do not hide a usage limit or a sign-in that is needed', async t => {
  const f = fakeClaude(t);
  const frames = [toolUses(['a', 'src/a.mjs']), results(['a', 'agy-subagents guardrail blocked this path', true])];
  const end = result => ({ type: 'result', subtype: 'success', is_error: true, result });
  assert.equal((await f.execute({ frames, last: end("You've hit your limit · resets 3pm") })).errorCode, 'quota-exceeded');
  assert.equal((await f.execute({ frames, last: end('Invalid API key · Please run /login') })).errorCode, 'claude-auth-required');
  assert.equal((await f.execute({ frames, last: end('something else') })).errorCode, 'guardrail-all-denied');
});

test('a Claude killed before its handshake is noticed at once', async t => {
  const f = claudeFixture(t);
  const bin = join(f.root, 'killed-claude');
  writeFileSync(bin, '#!/bin/sh\nkill -9 $$\n', { mode: 0o700 });
  const backend = createClaudeBackend({ paths: f.paths, pluginRoot: f.pluginRoot, claudeBin: bin });
  const started = Date.now();
  await assert.rejects(backend.execute({ runId: 'killed', sessionId: 's', cwd: f.ordinary, effectiveCwd: f.ordinary, permission: 'read-only', prompt: 'x',
    registerAbortHandler() {}, async onBackendSessionId() {}, onStatusLine() {}, onEvent() {}, onUsage() {}, modelWindows: { resolve: () => ({}) },
    async onProcessLaunched() {} }), err => err.code !== 'handshake-timeout');
  assert.ok(Date.now() - started < 15_000);
});
