import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { buildAgyArgs, createAgyBackend, createAgyStreamParser } from '../src/backends/agy/index.mjs';
import { createClaudeBackend, createClaudeStreamParser } from '../src/backends/claude/index.mjs';
import { createCodexBackend } from '../src/backends/codex/index.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { StorageCleanup } from '../src/core/storage-cleanup.mjs';
import { ACTIVE_BACKENDS, getDataPaths, LIMITS } from '../src/shared/constants.mjs';
import { buildSanitizedChildEnv } from '../src/shared/env.mjs';
import {
  createDefaultSettings, resolveBackendEnvPolicy, resolveBackendTimeouts,
  SettingsStore, startBackendWatchdog, validateSettings
} from '../src/shared/profiles.mjs';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave5c-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  return { dir, cwd, paths: getDataPaths(join(dir, 'data')) };
}

function context(cwd, backend, config) {
  const settings = createDefaultSettings();
  Object.assign(settings.platforms[backend], config);
  return {
    runId: 'test-run', sessionId: 'test-session', turn: 1, prompt: 'test', permission: 'read-only',
    settings, cwd, effectiveCwd: cwd, model: 'default', signal: new AbortController().signal,
    modelWindows: { resolve: () => ({}) }, onStatusLine() {}, onEvent() {}, async onUsage() {},
    registerAbortHandler() {}, async onProcessLaunched() {}, async onBackendSessionId() {}
  };
}

test('#21 old files and 0/null use per-backend defaults, strict updates round trip', t => {
  const { dir } = fixture(t);
  const file = join(dir, 'settings.json');
  const settings = createDefaultSettings();
  const defaults = {
    claude: [3600000, 660000], codex: [3600000, 660000], agy: [600000, 300000],
    'gemini-desktop': [3600000, 1200000]
  };
  for (const backend of ACTIVE_BACKENDS) {
    const p = settings.platforms[backend];
    assert.deepEqual([p.inheritProxy, p.isolateEnv], [true, true]);
    for (const key of ['hardTimeoutMs', 'idleTimeoutMs', 'inheritProxy', 'isolateEnv']) delete p[key];
  }
  assert.equal(validateSettings(settings).ok, true);
  writeFileSync(file, JSON.stringify(settings));
  const store = new SettingsStore(file);
  for (const backend of ACTIVE_BACKENDS) {
    const p = settings.platforms[backend];
    const [hardTimeoutMs, idleTimeoutMs] = defaults[backend];
    assert.deepEqual(resolveBackendEnvPolicy(store.get(), backend), { backend, inheritProxy: true, isolateEnv: true });
    for (const value of [undefined, 0, null]) {
      p.hardTimeoutMs = p.idleTimeoutMs = value;
      assert.equal(validateSettings(settings).ok, true);
      assert.deepEqual(resolveBackendTimeouts(settings, backend), { hardTimeoutMs, idleTimeoutMs });
    }
    for (const [key, min, max] of [
      ['hardTimeoutMs', LIMITS.MIN_HARD_TIMEOUT_MS, LIMITS.MAX_HARD_TIMEOUT_MS],
      ['idleTimeoutMs', LIMITS.MIN_IDLE_TIMEOUT_MS, LIMITS.MAX_IDLE_TIMEOUT_MS]
    ]) {
      for (const value of [min, max]) {
        p[key] = value;
        assert.equal(validateSettings(settings).ok, true);
        assert.equal(resolveBackendTimeouts(settings, backend)[key], value);
      }
      for (const value of [min - 1, max + 1, min + 0.5, String(min), false, NaN, -1]) {
        p[key] = value;
        assert.ok(validateSettings(settings).errors.some(e => e.includes(backend + '.' + key)));
      }
      p[key] = 0;
    }
    for (const key of ['inheritProxy', 'isolateEnv']) {
      for (const value of [null, 'false', 0]) {
        p[key] = value;
        assert.equal(validateSettings(settings).ok, false);
      }
      p[key] = true;
    }
    const patch = { hardTimeoutMs: 90123, idleTimeoutMs: 45000, inheritProxy: false, isolateEnv: false };
    store.update({ platforms: { [backend]: patch } }, store.get().version);
    const disk = new SettingsStore(file).get();
    assert.deepEqual(resolveBackendEnvPolicy(disk, backend), { backend, inheritProxy: false, isolateEnv: false });
    assert.deepEqual(resolveBackendTimeouts(disk, backend), { hardTimeoutMs: 90123, idleTimeoutMs: 45000 });
  }
  settings.platforms['direct-api'].hardTimeoutMs = 60000;
  assert.equal(validateSettings(settings).ok, false);
});

test('#21 proxy and vendor filtering are independent and explicit overrides win', () => {
  const vendors = {
    claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
    codex: ['OPENAI_API_KEY', 'OPENAI_ORG_ID', 'OPENAI_PROJECT', 'CODEX_API_KEY'],
    google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI']
  };
  const proxies = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap(k => [k, k.toLowerCase()]);
  const base = Object.fromEntries([...Object.values(vendors).flat(), ...proxies, 'PATH'].map(k => [k, 'v']));
  const inherited = { ...base, ANTIGRAVITY_SECRET: 'blocked', NODE_OPTIONS: 'blocked' };
  assert.deepEqual(buildSanitizedChildEnv({}, inherited), base);
  for (const backend of ACTIVE_BACKENDS) {
    const vendor = ['agy', 'gemini-desktop'].includes(backend) ? 'google' : backend;
    const keep = Object.fromEntries([...vendors[vendor], 'PATH'].map(k => [k, 'v']));
    const proxyEnv = Object.fromEntries(proxies.map(k => [k, 'v']));
    assert.deepEqual(buildSanitizedChildEnv({}, inherited, { backend }), { ...keep, ...proxyEnv });
    const overrides = { OPENAI_API_KEY: 'explicit', http_proxy: 'explicit' };
    assert.deepEqual(buildSanitizedChildEnv(overrides, inherited, { backend, inheritProxy: false }), { ...keep, ...overrides });
    assert.deepEqual(buildSanitizedChildEnv({}, inherited, { backend, isolateEnv: false }), base);
  }
});

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const prior = process.env[key];
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
    process.env[key] = value;
  }
}

test('#21 CLI version probes apply per-backend settings in the actual child', async t => {
  const { dir, paths } = fixture(t);
  setEnv(t, { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GOOGLE_API_KEY: 'g', HTTP_PROXY: 'p' });
  const bin = join(dir, 'probe');
  writeFileSync(bin, '#!' + process.execPath + `\nconst e = process.env;
    console.log([e.ANTHROPIC_API_KEY, e.OPENAI_API_KEY, e.GOOGLE_API_KEY, e.HTTP_PROXY].join(''));`,
    { mode: 0o700 });
  const settings = createDefaultSettings();
  for (const [backend, expected] of [
    [createClaudeBackend({ paths, claudeBin: bin }), 'a'],
    [createCodexBackend({ paths, codexBin: bin }), 'o'],
    [createAgyBackend({ paths, agyBin: bin }), 'g']
  ]) {
    settings.platforms[backend.name].inheritProxy = false;
    assert.equal((await backend.probe(settings)).version, expected);
    settings.platforms[backend.name].isolateEnv = false;
    assert.equal((await backend.probe(settings)).version, 'aog');
  }
});

test('#21 activity reschedules only the idle deadline, dispose cancels both timers', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const events = [];
  const start = () => startBackendWatchdog({ hardTimeoutMs: 60000, idleTimeoutMs: 30000 }, kind => events.push(kind));
  const first = start();
  t.mock.timers.tick(20000);
  first.activity();
  t.mock.timers.tick(29999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['idle']);
  const next = start();
  for (let i = 0; i < 3; i++) {
    next.activity();
    t.mock.timers.tick(20000);
  }
  start().dispose();
  t.mock.timers.tick(100000);
  assert.deepEqual(events, ['idle', 'hard']);
});

test('#21 agy uses exact Go durations with the original 10m default', () => {
  for (const [hardTimeoutMs, expected] of [[null, '10m'], [120000, '2m'], [91000, '91s'], [61234, '61234ms']]) {
    const settings = { platforms: { agy: { hardTimeoutMs } } };
    const args = buildAgyArgs({ permission: 'read-only', settingsFile: 'settings', settings });
    assert.ok(args.includes('--print-timeout=' + expected));
  }
});

test('#21 ACP refreshes on partial stdout, stderr and complete frames, then fails idle', async t => {
  const { cwd, paths } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const ready = Promise.withResolvers();
  proc.stdin.on('data', line => {
    const { method, id } = JSON.parse(line);
    if (method === 'session/prompt') return ready.resolve();
    const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId: 'id' };
    proc.stdout.write(JSON.stringify({ id, result }) + '\n');
  });
  const backend = createAgyBackend({ paths, acpReplayFactory: () => proc });
  const run = backend.execute(context(cwd, 'agy', { transport: 'acp', idleTimeoutMs: 30000, hardTimeoutMs: 120000 }));
  await ready.promise;
  for (const [stream, chunk] of [[proc.stdout, '{"method":'], [proc.stderr, 'busy'], [proc.stdout, '"progress"}\n']]) {
    t.mock.timers.tick(20000);
    assert.equal(proc.stdin.destroyed, false);
    stream.write(chunk);
  }
  t.mock.timers.tick(30000);
  assert.equal((await run).errorCode, 'agy-idle-timeout');
});

for (const transport of ['claude', 'exec', 'app-server', 'stream-json']) {
  for (const kind of ['hard', 'idle']) {
    test(`#21 ${transport} ${kind} timeout stops a real child and preserves the error code`, async t => {
      const { cwd, dir, paths } = fixture(t);
      const agy = transport === 'stream-json';
      const name = agy ? 'agy' : transport === 'claude' ? 'claude' : 'codex';
      const bin = join(dir, name);
      writeFileSync(bin, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('2.1.259');
else { process.stdin.resume(); setInterval(() => {}, 1000); }`, { mode: 0o700 });
      const backend = agy ? createAgyBackend({ paths, agyBin: bin })
        : name === 'claude' ? createClaudeBackend({ paths, claudeBin: bin }) : createCodexBackend({ paths, codexBin: bin });
      const ctx = context(cwd, name, { hardTimeoutMs: 61000, idleTimeoutMs: kind === 'idle' ? 31000 : 90000 });
      ctx.startFingerprint = { transport };
      // Advance only the backend deadline. OS process teardown uses real timers.
      const schedule = globalThis.setTimeout, now = Date.now;
      const due = kind === 'idle' ? 31000 : agy ? 76000 : 61000;
      let offset = 0, trigger, pid;
      t.mock.method(Date, 'now', () => now() + offset);
      t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if (ms === due) trigger = callback;
        return schedule(callback, ms, ...args);
      });
      ctx.onProcessLaunched = info => {
        pid = info.pid;
        assert.equal(typeof trigger, 'function');
        offset += due;
        trigger();
      };
      if (name === 'claude') {
        // A deadline during the SessionStart gate rejects before prompt dispatch.
        await assert.rejects(backend.execute(ctx), { code: 'claude-' + kind + '-timeout' });
      } else {
        const result = await backend.execute(ctx);
        assert.equal(result.status, 'failed');
        assert.equal(result.errorCode, name + (kind === 'idle' ? '-idle-timeout' : '-timeout'));
      }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    });
  }
}

for (const mode of ['idle', 'locked', 'folder', 'folder-unstoppable', 'folder-late-answer']) {
  const locked = mode === 'locked', folder = mode.startsWith('folder');
  test('#21 Gemini ' + (locked ? 'pauses hard deadline while locked and cancels once unlocked budget expires'
    : folder ? 'stall stops native file tools: ' + mode : 'idle threshold detects a stall'), async t => {
    const { cwd, dir, paths } = fixture(t);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
    let revokes = 0, stops = 0, brief, replied = false, screenLocked = false, outbox;
    const progress = [];
    const watching = Promise.withResolvers();
    const backend = createGeminiDesktopBackend({
      budgetClock: { nowMono: () => Date.now() },
      paths, thinkingReader: null, isScreenLocked: async () => screenLocked,
      driver: {
        async replyToConversation({ connectFolders, resolveDelivery }) {
          replied = true;
          if (locked) screenLocked = true;
          if (!folder) return { ok: true, submitted: true };
          brief = (await resolveDelivery(connectFolders[0])).text.match(/\S+TASK\.md/)[0];
          return { ok: true, submitted: true, visionConnected: true, connectedFolder: connectFolders[0] };
        },
        async stopConversation() { stops++; return { ok: mode !== 'folder-unstoppable', stopped: mode !== 'folder-unstoppable' }; },
        async getSidebar() {
          if (!replied) return [{ convId: 'own', status: 'Ready' }];
          if (mode === 'folder-late-answer') { // Lands after this round already looked for an answer.
            const nonce = readFileSync(brief, 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1], out = join(dirname(brief), 'outbox');
            writeFileSync(join(out, 'RESULT.md'), 'made it');
            writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: ctx.sessionId, turn: 2, handoff_nonce: nonce, status: 'completed' }));
            throw new Error('window busy');
          }
          return [{ convId: 'own', status: 'In progress' }];
        }
      },
      adminClient: {
        paths: { eventsJsonl: join(dir, 'events.jsonl') },
        async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
        async renewRun() { return { ok: true }; },
        async revokeRun() { revokes++; return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
      },
      watchOutbox(dir) {
        outbox = dir;
        watching.resolve();
        return Object.assign(new EventEmitter(), { close() {} });
      }
    });
    const ctx = context(cwd, 'gemini-desktop', { hardTimeoutMs: 60000, idleTimeoutMs: 30000,
      ...(folder && { folderAccess: 'workspace' }) });
    ctx.onEvent = ev => { if (ev.itemId?.startsWith('gdprog:')) progress.push(ev.payload.text); };
    const result = backend.execute({ ...ctx, isResume: true, turn: 2, backendSessionId: 'own', ...(folder && { permission: 'workspace-exec' }) });
    await Promise.race([watching.promise, result]);
    await new Promise(resolve => setImmediate(resolve));
    if (locked) {
      let settled = false;
      result.then(() => { settled = true; });
      // Locked for 90s (> hardTimeoutMs): hard deadline must stay paused.
      for (let i = 0; i < 36; i++) {
        t.mock.timers.tick(2500);
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(settled, false, 'hard deadline must remain paused while screen is locked');
      // Unlock and let the remaining active hard budget expire (with progress preventing stall-timeout).
      screenLocked = false;
      t.mock.timers.tick(2500);
      await new Promise(resolve => setImmediate(resolve));
      for (let i = 1; i <= 23; i++) {
        if (i % 8 === 0) writeFileSync(join(outbox, 'progress.json'), JSON.stringify({ message: 'step ' + i }));
        t.mock.timers.tick(2500);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false, 'active budget should last the full 60 seconds');
      }
      assert.deepEqual(progress, ['step 8', 'step 16']);
      t.mock.timers.tick(2500);
      await new Promise(resolve => setImmediate(resolve));
    } else {
      t.mock.timers.tick(30000);
      await new Promise(resolve => setImmediate(resolve));
    }
    const outcome = await result;
    if (mode === 'folder-unstoppable') {
      assert.equal(outcome.status, 'cancel_unconfirmed', 'the slot stays reserved while Gemini may still write');
      assert.ok(stops >= 1);
      return;
    }
    if (mode === 'folder-late-answer') {
      assert.equal(outcome.status, 'completed');
      assert.equal(outcome.finalText, 'made it');
      return;
    }
    assert.equal(outcome.errorCode, locked ? 'gemini-hard-timeout' : 'stall-timeout');
    assert.equal(outcome.status, 'failed');
    assert.equal(revokes, 1);
    assert.equal(stops, locked || folder ? 1 : 0);
    assert.equal(ctx.signal.aborted, false);
  });
}

test('#24 Claude and agy retain the most recent model step when final totals arrive', () => {
  const claudeUsage = [], agyUsage = [];
  const claude = createClaudeStreamParser({ onUsage: u => claudeUsage.push(u) });
  const agy = createAgyStreamParser({ onUsage: u => agyUsage.push(u) });
  agy.processMessage({ event: 'init', conversation_id: 'A', init: { permission_mode: 'request-review', tools: [] } });
  for (const i of [1, 2]) {
    claude.processMessage({ type: 'assistant', parent_tool_use_id: null, message: {
      id: 'm' + i, content: [], usage: { input_tokens: 10 * i, cache_read_input_tokens: 5, output_tokens: i }
    } });
    agy.processMessage({ event: 'step_update', step_update: { step_index: i, state: 'DONE', step_type: 'agent_response',
      usage: { input_tokens: 10 * i, cache_read_tokens: 5, output_tokens: i } } });
  }
  const usage = { input_tokens: 30, output_tokens: 3 };
  claude.processMessage({ type: 'result', subtype: 'success', result: 'ok', usage });
  agy.processMessage({ event: 'result', result: { status: 'SUCCESS', usage } });
  claude.dispose();
  for (const u of [claudeUsage.at(-1), agyUsage.at(-1)]) {
    assert.equal(u.usageSource, 'reported');
    assert.equal(u.inputTokens, 30);
    assert.deepEqual(u.lastUsage, { inputTokens: 20, cacheReadTokens: 5, cacheCreateTokens: 0, outputTokens: 2 });
  }
});

test('#24 agy labels resume subtraction as derived without inventing a last step', () => {
  const updates = [];
  const parser = createAgyStreamParser({ expectedConversationId: 'A', priorTotals: { inputTokens: 18 },
    onUsage: u => updates.push(u) });
  parser.processMessage({ event: 'init', conversation_id: 'A', init: { permission_mode: 'request-review', tools: [] } });
  parser.processMessage({ event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 25 } } });
  const u = updates.at(-1);
  assert.deepEqual([u.usageSource, u.inputTokens, u.lastUsage], ['derived', 7, null]);
});

test('#24 Codex exec rollout and queued App Server callbacks retain individual steps', async t => {
  const { dir, cwd, paths } = fixture(t);
  setEnv(t, { CODEX_HOME: dir });
  const folder = join(dir, 'sessions', '2026', '12', '20');
  mkdirSync(folder, { recursive: true });
  const info = {
    total_token_usage: { input_tokens: 140, cached_input_tokens: 90, output_tokens: 22 },
    last_token_usage: { input_tokens: 40, cached_input_tokens: 30, output_tokens: 2 }
  };
  writeFileSync(join(folder, 'rollout-wave5c-thread.jsonl'), JSON.stringify({ payload: { type: 'token_count', info } }));
  const bin = join(dir, 'codex');
  writeFileSync(bin, `#!${process.execPath}
const send = x => console.log(JSON.stringify(x));
const threadId = 'wave5c-thread', turnId = 'turn';
if (process.argv[2] === 'exec') {
  require('node:fs').readFileSync(0);
  send({ type: 'thread.started', thread_id: threadId });
  send({ type: 'turn.completed' });
} else {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, params, id } = JSON.parse(line);
    const reply = result => send({ id, result });
    if (method === 'initialize') reply({});
    if (method === 'config/read') reply({ config: { web_search: 'disabled' } });
    if (method === 'thread/start') reply({ thread: { id: threadId }, cwd: params.cwd, model: params.model,
      approvalPolicy: 'never', sandbox: { type: 'readOnly' } });
    if (method === 'turn/start') {
      reply({ turn: { id: turnId } });
      const first = { inputTokens: 100, cachedInputTokens: 60, outputTokens: 20 };
      const second = { inputTokens: 40, cachedInputTokens: 30, outputTokens: 2 };
      const total = { inputTokens: 140, cachedInputTokens: 90, outputTokens: 22 };
      for (const tokenUsage of [{ total: first, last: first }, { total, last: second }]) {
        send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage } });
      }
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }
  });
}`, { mode: 0o700 });
  const backend = createCodexBackend({ paths, codexBin: bin });
  for (const transport of ['exec', 'app-server']) {
    const updates = [];
    const result = await backend.execute({ ...context(cwd, 'codex', {}), startFingerprint: { transport },
      async onUsage(u) { await new Promise(resolve => setImmediate(resolve)); updates.push(u); } });
    assert.equal(result.status, 'completed', result.errorMessage);
    assert.equal(updates.at(-1).usageSource, 'reported');
    assert.equal(updates.at(-1).inputTokens, 50);
    assert.deepEqual(updates.at(-1).lastUsage, { inputTokens: 10, cacheReadTokens: 30, cacheCreateTokens: 0, outputTokens: 2 });
    if (transport === 'app-server') assert.deepEqual(updates.map(u => u.lastUsage.inputTokens), [40, 10]);
  }
});

test('#22 git worktree lock blocks manager removal and storage orphan cleanup even with force', async t => {
  const { cwd, paths } = fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(cwd, 'tracked'), 'baseline');
  git('add', 'tracked');
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'baseline'));
  const worktrees = new WorktreeManager(paths);
  const record = await worktrees.createWorktree({ sessionId: 'locked', sourceCwd: cwd, backend: 'codex' });
  const path = record.worktreePath;
  const file = join(path, 'tracked');
  writeFileSync(file, 'unsaved work');
  const { snapshotHash, cleanupHash } = await worktrees.computeSealedTree(record);
  git('worktree', 'lock', '--reason', 'wave5c', path);
  const assertPreserved = () => {
    assert.equal(readFileSync(file, 'utf8'), 'unsaved work');
    assert.match(git('worktree', 'list', '--porcelain'), /^locked wave5c$/m);
    assert.equal(git('-C', path, 'rev-parse', 'HEAD'), record.baseSha);
  };
  await assert.rejects(worktrees.cleanupWorktree(record, { force: true, expectedSnapshotHash: snapshotHash, expectedCleanupHash: cleanupHash }),
    err => err.code > 0 && /wave5c|locked/i.test(err.stderr));
  assertPreserved();
  // No DB record exercises storage's independent orphan deletion path.
  const storage = new StorageCleanup({
    paths, worktrees, db: { async call(method) { assert.equal(method, 'storageWorktrees'); return []; } },
    isolatedSlots: new Set(), activeSessionRuns: new Map(), startingSessionRuns: new Set(),
    worktreeOpsInFlight: new Set(), activeRuns: new Map()
  });
  const result = await storage.cleanupWorktrees({ ids: ['wt:locked'], allowDirty: true });
  assert.deepEqual(result.deleted, []);
  assert.equal(result.skipped[0].code, 'E_WORKTREE_ACTIVE');
  assert.equal(result.inventory.worktrees.find(w => w.id === 'wt:locked').deletable, false);
  assertPreserved();
});
