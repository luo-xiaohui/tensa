import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DbClient } from '../src/db/client.mjs';
import { createClaudeBackend } from '../src/backends/claude/index.mjs';
import { createAgyBackend } from '../src/backends/agy/index.mjs';
import { createCodexBackend } from '../src/backends/codex/index.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { readNdjsonLines } from '../src/shared/ndjson.mjs';
import * as groups from '../src/shared/process-group.mjs';

const posix = { skip: process.platform === 'win32' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'wave-cli-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = cwd;
  t.after(() => {
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    rmSync(root, { recursive: true, force: true });
  });
  const bin = join(cwd, 'cli');
  const usage = [], limits = [];
  const settings = createDefaultSettings();
  settings.platforms.codex.experimentalAppServer = false;
  settings.platforms.agy.bin = bin;
  const ctx = {
    cwd, effectiveCwd: cwd, settings, runId: 'run_test', turn: 1, prompt: 'test', permission: 'read-only',
    model: 'default', signal: new AbortController().signal, modelWindows: { resolve: () => ({ contextWindow: 200000 }) },
    registerAbortHandler() {}, onStatusLine() {}, onEvent() {}, onBackendSessionId() {}, onProcessLaunched() {},
    onUsage(u) { usage.push(u); }, onRateLimits(l) { limits.push(l); }
  };
  const paths = getDataPaths(join(root, 'data'));
  const script = body => writeFileSync(bin, '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    if (process.argv.includes('--version')) process.exit();
    if (process.argv.includes('--permission-prompts')) {
      const settings = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8'));
      require('node:child_process').execFileSync('/bin/sh', ['-c', settings.hooks.SessionStart[0].hooks[0].command], { input: '{}' });
    }
    fs.readFileSync(0);
    ${body}
  `, { mode: 0o700 });
  return { cwd, bin, ctx, usage, limits, script, paths,
    claude: () => createClaudeBackend({ paths, claudeBin: bin }).execute(ctx),
    agy: () => createAgyBackend({ paths, pluginRoot: join(root, 'plugin') }).execute(ctx),
    codex: () => createCodexBackend({ paths, codexBin: bin }).execute(ctx) };
}

const agyResult = JSON.stringify({ event: 'init', conversation_id: 'abc',
  init: { tools: [], permission_mode: 'request-review' } }) + '\n' + JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'tail' } });
const codexFrames = [
  { type: 'thread.started', thread_id: 'test-thread' },
  { type: 'item.completed', item: { type: 'agent_message', id: 'msg', text: 'tail' } },
  { type: 'turn.completed', usage: { input_tokens: 500000, output_tokens: 12 } }
].map(x => JSON.stringify(x)).join('\n');

const frames = {
  agy: agyResult,
  codex: codexFrames,
  claude: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'tail' })
};

for (const [backend, pipes] of [['agy', [1]], ['codex', [2]], ['codex', [1, 2]], ['claude', [1, 2]]]) {
  test(`${backend} drains inherited fd ${pipes} without closing a 30s detached writer`, posix, async t => {
    const f = fixture(t);
    const marker = join(f.cwd, 'probe');
    const writer = `
      const fs = require('node:fs');
      setTimeout(() => process.exit(), 30000);
      setInterval(() => {
        if (!fs.existsSync('go')) return;
        try {
          for (const fd of ${JSON.stringify(pipes)}) fs.writeSync(fd, 'late\\n');
          fs.writeFileSync('probe.tmp', 'ok');
        } catch (e) { fs.writeFileSync('probe.tmp', e.code); }
        fs.renameSync('probe.tmp', 'probe');
        process.exit();
      }, 20);
    `;
    f.script(`
      const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], {
        detached: true, stdio: ['ignore', ${pipes.includes(1) ? 1 : "'ignore'"}, ${pipes.includes(2) ? 2 : "'ignore'"}]
      });
      child.unref();
      process.stdout.write(${JSON.stringify(frames[backend])});
    `);
    let proc;
    const emit = ChildProcess.prototype.emit;
    t.mock.method(ChildProcess.prototype, 'emit', function (event, ...args) {
      if (this.spawnfile === f.bin && event === 'exit') proc = this;
      return emit.call(this, event, ...args);
    });
    const start = performance.now();
    // Release old implementations too, so a regression costs seconds rather than 30s.
    const release = () => writeFileSync(join(f.cwd, 'go'), '');
    const timer = setTimeout(release, 9000);
    try {
      const result = await f[backend]();
      assert.ok(performance.now() - start < 8000, 'still waiting for the writer to exit');
      assert.equal(result.status, 'completed');
      assert.equal(result.finalText, 'tail');
      for (const stream of [proc.stdout, proc.stderr]) assert.equal(stream.listenerCount('data'), 0);
    } finally {
      clearTimeout(timer);
      release();
      for (let i = 0; i < 100 && !existsSync(marker); i++) await delay(20);
    }
    assert.equal(readFileSync(marker, 'utf8'), 'ok');
  });
}

test('residual cleanup keeps a delayed unterminated agy result', posix, async t => {
  const f = fixture(t);
  const child = `
    process.on('SIGTERM', () => process.exit());
    process.send('ready');
    setTimeout(() => process.exit(), 10000);
  `;
  const writer = `setTimeout(() => require('node:fs').writeSync(1, ${JSON.stringify(agyResult)}), 650)`;
  f.script(`
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}],
      { detached: true, stdio: ['ignore', 1, 'ignore'] }).unref();
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}],
      { stdio: ['ignore', 1, 2, 'ipc'] });
    child.on('message', () => process.exit());
  `);
  let leader;
  f.ctx.onProcessLaunched = ({ pid }) => { leader = pid; };
  assert.deepEqual(await f.agy(), { status: 'completed', finalText: 'tail' });
  assert.equal(groups.isProcessGroupAlive(leader), false);
});

test('agy ENOENT settles in <200ms even when close is delayed', posix, async t => {
  const f = fixture(t);
  writeFileSync(f.bin, '#!/nonexistent-wave-interpreter\n', { mode: 0o700 });
  const emit = ChildProcess.prototype.emit;
  t.mock.method(ChildProcess.prototype, 'emit', function (event, ...args) {
    if (this.spawnfile !== f.bin || event !== 'close') return emit.call(this, event, ...args);
    setTimeout(() => emit.call(this, event, ...args), 350);
    return true;
  });
  const start = performance.now();
  await assert.rejects(f.agy(), { code: 'ENOENT' });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 200, `ENOENT took ${elapsed}ms`);
});

test('NDJSON detaches before delivering the tail and finishes only once', () => {
  const out = new PassThrough(), lines = [];
  const finish = readNdjsonLines(out, line => {
    assert.equal(out.listenerCount('data'), 0);
    lines.push(line);
  }, assert.fail);
  out.write('last');
  finish();
  finish();
  out.write('late\n');
  assert.deepEqual(lines, ['last']);
});

test('continuous output cannot extend the absolute deadline or erase the exit signal', { timeout: 2000 }, async t => {
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const observed = groups.observeProcessExit(proc, { quietMs: 40, maxDrainMs: 120 });
  const interval = setInterval(() => proc.stderr.write('x'), 10);
  t.after(() => clearInterval(interval));
  proc.emit('exit', null, 'SIGTERM');
  assert.deepEqual(await observed.finished, { code: null, signal: 'SIGTERM', spawnError: null, drainReason: 'deadline' });
});

async function persistedContext({ paths, cwd, usage }) {
  mkdirSync(paths.backupsDir, { recursive: true });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  const key = { runId: 'run_test', sessionId: 's', backend: 'codex' };
  try {
    await db.start();
    await db.call('acceptRun', {
      session: { ...key, cwd, effectiveCwd: cwd, model: 'test', permission: 'read-only', startFingerprint: {} },
      run: { ...key, permission: 'read-only', turn: 1, promptSummary: 'test', createdAt: Date.now() }
    });
    await db.call('upsertUsage', { ...key, contextTokens: 123 });
    await db.call('upsertUsage', { ...key, speedTps: 10 });
    assert.equal((await db.call('getRun', key)).usage.contextTokens, 123, 'speed-only updates omit context');
    for (const sample of usage) await db.call('upsertUsage', { ...key, ...sample });
    return (await db.call('getRun', key)).usage.contextTokens;
  } finally {
    await db.close();
  }
}

for (const [name, last, resume, old, expected] of [
  ['no rollout', undefined, false, false, null],
  ['empty last', {}, false, false, null],
  ['bad total', { total_tokens: 'bad' }, false, false, null],
  ['bad input', { input_tokens: 'bad' }, false, false, null],
  ['resume new file', { input_tokens: 40, output_tokens: 2 }, true, false, 42],
  ['resume stale file missing totals', { total_tokens: 57 }, true, true, null],
  ['total only', { total_tokens: 37 }, false, false, 37]
]) {
  test(`Codex exec isolates 500000 input tokens: ${name}`, posix, async t => {
    const f = fixture(t);
    if (resume) Object.assign(f.ctx, { isResume: true, backendSessionId: 'test-thread', turn: 2 });
    const dir = join(f.cwd, 'sessions', '2026', '12', '20');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'rollout-2026-12-20T00-00-00-test-thread.jsonl');
    const line = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: last, total_token_usage: old ? undefined : { input_tokens: 500000 } },
      rate_limits: { primary: { used_percent: 11 } } } }) + '\n';
    if (old) writeFileSync(file, line);
    f.script(`
      ${last && !old ? `fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(line)});` : ''}
      process.stdout.write(${JSON.stringify(codexFrames)});
    `);
    assert.equal((await f.codex()).status, 'completed');
    const u = f.usage.at(-1);
    assert.equal(u.inputTokens, 500000);
    assert.equal(u.outputTokens, 12);
    assert.equal(u.contextWindow, 200000);
    assert.equal(u.contextTokens, expected);
    assert.equal(await persistedContext(f), expected, 'explicit unknown and measured values must match the live sample');
    if (resume) assert.equal(f.limits.length > 0, !old);
  });
}

for (const backend of Object.keys(frames)) {
  test(backend + ' waits for same-group residual with closed pipes and ignored SIGTERM', posix, async t => {
    const f = fixture(t);
    let leader;
    f.ctx.onProcessLaunched = ({ pid }) => { leader = pid; };
    const child = `
      process.on('SIGTERM', () => {});
      setTimeout(() => process.exit(), 900);
      process.send('ready');
    `;
    f.script(`
      const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}],
        { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      child.once('message', () => {
        fs.writeSync(1, ${JSON.stringify(frames[backend])});
        process.exit();
      });
    `);
    const result = await f[backend]();
    assert.equal(result.status, 'completed');
    assert.equal(result.finalText, 'tail');
    assert.ok(leader);
    assert.equal(groups.isProcessGroupAlive(leader), false);
  });
}

test('residual still alive after SIGKILL isolates the slot and preserves the tail', posix, async t => {
  const f = fixture(t);
  f.script(`fs.writeSync(1, ${JSON.stringify(agyResult)});`);
  const kill = process.kill.bind(process);
  const signals = [];
  let leader;
  f.ctx.onProcessLaunched = ({ pid }) => { leader = pid; };
  // Only simulate the reaped leader's group. No real process resists SIGKILL.
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== -leader) return kill(pid, signal);
    if (signal) signals.push(signal);
    return true;
  });
  const result = await f.agy();
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(result, { status: 'cancel_unconfirmed', finalText: 'tail' });
});
