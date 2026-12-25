import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { createHostNativeSubagents, isHostNativeRunId, isHostNativeSessionId } from '../src/core/host-native-subagents.mjs';
import { panelPreferences, scopeMcpRequest } from '../src/core/host-scope.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { SettingsStore, createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';

const secret = 'sk-abcdefghijklmnopqrst Bearer zyxwvutsrqponmlk';
const redacted = '<redacted-api-key> Bearer <redacted>';
const epoch = 1800000000000;
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

function write(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

function fixture(context) {
  const homeDir = mkdtempSync(join(tmpdir(), 'native-'));
  const paths = { stateDir: join(homeDir, 'state') };
  let time = epoch;
  const options = { homeDir, paths, now: () => time };
  const native = createHostNativeSubagents(options);
  context.after(() => {
    native.close();
    rmSync(homeDir, { recursive: true, force: true });
  });
  return { native, ...options, options, advance: delta => { time += delta; } };
}

function seedClaude(homeDir, id = 'child_1', finished = false, age = 0) {
  const base = join(homeDir, '.claude', 'projects', '-my.project', 'parent-1', 'subagents', `agent-${id}`);
  write(base + '.meta.json', JSON.stringify({ agentType: 'review', description: `review ${secret}`, pickedEffortModel: 'opus', finished, spawnDepth: 1 }));
  const usage = { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 };
  write(base + '.jsonl', '{broken\n' + lines([
    { type: 'user', message: { content: [{ type: 'text', text: secret }] }, cwd: '/work' },
    { type: 'assistant', message: { id: 'same', usage, content: [{ type: 'thinking', thinking: secret }] } },
    { type: 'assistant', message: { id: 'same', usage, content: [{ type: 'tool_use', id: 'call', name: 'Read', input: { path: secret } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: [{ type: 'text', text: secret }] }] } },
    { type: 'assistant', message: { usage, content: [{ type: 'text', text: `answer ${secret}` }] } }
  ]));
  utimesSync(base + '.jsonl', epoch / 1000, (epoch - age) / 1000);
  return base;
}

function seedCodex(homeDir, entries) {
  const root = join(homeDir, '.codex');
  mkdirSync(root, { recursive: true });
  const database = new DatabaseSync(join(root, 'state_5.sqlite'));
  try {
    database.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, agent_nickname TEXT,
      agent_role TEXT, model TEXT, first_user_message TEXT, preview TEXT, cwd TEXT, created_at INT, updated_at INT, updated_at_ms INT);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT)`);
    for (const [id, path, status = 'open', updated = epoch] of entries) {
      database.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, path, '', 'Nick', 'Explorer', 'gpt',
        `fallback ${secret}`, `preview ${secret}`, '/project', epoch / 1000 - 100, epoch / 1000 - 90, updated);
      database.prepare('INSERT INTO thread_spawn_edges VALUES (?,?,?)').run('parent', id, status);
    }
  } finally { database.close(); }
}

test('Claude discovers only agent logs, caches metadata for 5s and parses redacted events and usage', context => {
  const { native, homeDir, advance } = fixture(context);
  const base = seedClaude(homeDir);
  seedClaude(homeDir, 'finished', true);
  seedClaude(homeDir, 'old', false, 120000);
  seedClaude(homeDir, 'bad.id');
  const { sessions } = native.list({ hostKind: 'claude' });
  assert.deepEqual(sessions.map(row => row.status), ['running', 'completed', 'completed']);
  const [row] = sessions;
  assert.equal(row.sessionId, 'native:claude:parent-1:child_1');
  assert.equal(row.latestRunId, `nativerun:${row.sessionId}`);
  assert.equal(row.ownerKey, 'claude');
  assert.equal(row.title, `review ${redacted}`);
  assert.equal(row.role, 'review');
  assert.equal(row.model, 'opus');
  const detail = native.getSessionDetail(row);
  const [run] = detail.runs;
  assert.deepEqual(detail.events.map(event => event.type), ['thinking', 'tool_call', 'tool_result', 'output']);
  assert.equal(detail.events[2].toolName, 'Read');
  assert.equal(detail.events[2].outputSummary, redacted);
  assert.equal(run.prompt, redacted);
  assert.equal(run.finalOutput, `answer ${redacted}`);
  assert.equal(detail.session.cwd, '/work');
  assert.deepEqual(run.usage, { inputTokens: 10, outputTokens: 6, cacheReadTokens: 8, cacheWriteTokens: 4 });
  assert.doesNotMatch(JSON.stringify(detail), /sk-abc|zyxwv/);
  write(base + '.meta.json', '{"finished":true}');
  advance(4999);
  assert.equal(native.list({ status: 'running' }).sessions.length, 1);
  advance(1);
  assert.equal(native.list({ status: 'running' }).sessions.length, 0);
  truncateSync(base + '.jsonl', 16 * 1024 * 1024 + 1);
  assert.equal(native.getSessionDetail(row).events.length, 0);
});

test('Codex reads real spawn edges, plain and Zstd rollouts, cumulative usage and completion', context => {
  const { native, homeDir, advance } = fixture(context);
  const file = join(homeDir, '.codex', 'sessions', 'log.jsonl');
  const response = payload => ({ type: 'response_item', payload });
  const counter = input_tokens => ({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens, cached_input_tokens: 2, output_tokens: 4 }
  } } });
  const content = lines([
    response({ type: 'message', role: 'user', content: [{ type: 'input_text', text: secret }] }),
    response({ type: 'reasoning', summary: [{ type: 'summary_text', text: secret }] }), counter(5),
    response({ type: 'function_call', name: 'shell', call_id: 'one', arguments: secret }),
    response({ type: 'function_call_output', call_id: 'one', output: secret }),
    response({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: secret }] }), counter(8),
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: `done ${secret}` } }
  ]);
  write(file, content);
  write(file + '.zst', zstdCompressSync(content));
  seedCodex(homeDir, [['plain', file], ['archive', file + '.zst', 'closed'], ['old', file, 'open', null],
    ['bad', file, 'error'], ['fail', file, 'failed'], ['../invalid', file]]);
  const { sessions } = native.list({ backend: 'codex', query: 'explorer' });
  assert.equal(sessions.length, 5);
  assert.equal(sessions[0].sessionId, 'native:codex:plain');
  assert.equal(sessions[0].title, 'Nick');
  assert.equal(sessions[0].nativeParentId, 'parent');
  assert.equal(sessions.filter(row => row.status === 'failed').length, 2);
  assert.equal(sessions.filter(row => row.status === 'completed').length, 2);
  for (const id of ['plain', 'archive']) {
    const detail = native.getSessionDetail({ sessionId: `native:codex:${id}` });
    assert.deepEqual(detail.events.map(event => event.type), ['thinking', 'tool_call', 'tool_result', 'output']);
    assert.equal(detail.runs[0].prompt, redacted);
    assert.equal(detail.runs[0].finalOutput, `done ${redacted}`);
    assert.deepEqual(detail.runs[0].usage, { inputTokens: 8, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0 });
    assert.doesNotMatch(JSON.stringify(detail), /sk-abc|zyxwv/);
  }
  advance(90000);
  assert.equal(native.list({ status: 'running' }).sessions.length, 0);
});

test('Codex rejects sibling paths and symlink escapes; damaged, missing and inflated logs degrade safely', context => {
  const { native, homeDir } = fixture(context);
  const root = join(homeDir, '.codex');
  const outside = join(homeDir, '.codex-other', 'out.jsonl');
  write(outside, lines([{ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'OUTSIDE' } }]));
  const link = join(root, 'link.jsonl');
  const big = join(root, 'big.jsonl.zst');
  const broken = join(root, 'bad.jsonl.zst');
  write(big, zstdCompressSync(Buffer.concat([readFileSync(outside), Buffer.alloc(16 * 1024 * 1024)])));
  write(broken, 'broken');
  symlinkSync(outside, link);
  seedCodex(homeDir, [['link', link], ['sibling', outside], ['big', big], ['broken', broken], ['missing', join(root, 'gone.jsonl')]]);
  const { sessions } = native.list();
  assert.equal(sessions.length, 5);
  for (const row of sessions) {
    const detail = native.getSessionDetail(row);
    assert.equal(detail.runs[0].prompt, `fallback ${redacted}`);
    assert.equal(detail.runs[0].finalOutput, `preview ${redacted}`);
    assert.deepEqual(detail.events, []);
  }
  write(join(root, 'state_5.sqlite'), 'bad database');
  assert.deepEqual(native.list().sessions, []);
});

test('a built-in subagent of Antigravity is as fresh as its conversation files, not as its summary', context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const { homeDir, paths } = fixture(context);
  let time = epoch, pushes = 0;
  const native = createHostNativeSubagents({ homeDir, paths, now: () => time, onScanComplete: () => { pushes += 1; } });
  context.after(() => native.close());
  const home = join(homeDir, '.gemini', 'antigravity');
  const touch = (file, at) => { write(file, 'x'); utimesSync(file, at / 1000, at / 1000); };
  const transcript = id => join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  // The host still shows the time of the last finished step.
  native.reportAntigravity('conv', ['busy', 'unseen'].map(id => ({ id, status: 'running', stepCount: 3, updatedAt: epoch })));
  const row = id => native.list({ ownerKey: '' }).sessions.find(item => item.nativeId === id);
  assert.equal('latestEventAt' in row('busy'), false, 'nothing is known without a file');
  time += 46 * 60_000;
  touch(transcript('busy'), time - 60_000);
  touch(join(home, 'conversations', 'busy.db-wal'), time - 20_000);
  assert.equal(row('busy').status, 'running');
  assert.equal(row('busy').latestEventAt, time - 20_000);
  write(join(home, 'conversations', 'busy.db-wal'), '');
  assert.equal(row('busy').latestEventAt, time - 60_000, 'opening a conversation is not activity');
  assert.equal(row('busy').updatedAt, epoch);
  assert.equal(row('unseen').status, 'completed', 'no sign of life for longer than fifteen minutes');

  context.mock.timers.tick(30_000);
  pushes = 0;
  context.mock.timers.tick(30_000);
  assert.equal(pushes, 0, 'nothing moved');
  touch(transcript('busy'), time);
  context.mock.timers.tick(30_000);
  assert.equal(pushes, 1, 'pages hear about it although Antigravity reported nothing');
  time += 10 * 60_000;
  assert.equal(row('busy').status, 'running', 'ten quiet minutes are no end');
  time += 6 * 60_000;
  context.mock.timers.tick(30_000);
  assert.equal(pushes, 2);
  assert.equal(row('busy').status, 'completed');
  context.mock.timers.tick(90_000);
  assert.equal(pushes, 2, 'and the watch ends with the last running one');
});

test('Antigravity filters reports, persists sanitized metadata, reads transcript and rejects escaping symlinks', context => {
  const { native, homeDir, paths, options } = fixture(context);
  const items = [{ id: 'cascade', subagentSpec: { role: 'writer' }, title: secret, model: 'model', status: 'running', stepCount: 7 },
    { id: 'side', isSideQuestion: true }, { id: '../escape' }];
  assert.equal(native.reportAntigravity('../bad', items), false);
  assert.equal(native.reportAntigravity('conv', items), true);
  assert.equal(native.reportAntigravity('conv', items), false);
  const cache = join(paths.stateDir, 'native-agy-cache.json');
  assert.equal(statSync(cache).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(cache, 'utf8'), /sk-abc|zyxwv|side|escape/);
  const loaded = createHostNativeSubagents(options);
  const { sessions } = loaded.list({ ownerKey: '' });
  assert.equal(sessions.length, 1);
  const [row] = sessions;
  assert.equal(row.sessionId, 'native:antigravity:cascade');
  assert.equal(row.role, 'writer');
  assert.equal(row.stepCount, 7);
  assert.equal(row.backend, 'agy');
  assert.equal(row.conversationId, 'conv');
  assert.ok(loaded.getSessionDetail(row).runs[0].finalOutput);
  const transcript = join(homeDir, '.gemini', 'antigravity', 'brain', 'cascade', '.system_generated', 'logs', 'transcript.jsonl');
  write(transcript, lines([
    { type: 'USER_INPUT', content: secret }, { type: 'THINKING', content: secret },
    { type: 'PLANNER_RESPONSE', thinking: secret, tool_calls: [{ name: 'Read', args: { file: secret } }] },
    { type: 'VIEW_FILE', source: 'MODEL', content: secret }, { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'intermediate' },
    { type: 'MODEL', content: `done ${secret}` }
  ]));
  const detail = loaded.getSessionDetail(row);
  assert.deepEqual(detail.events.map(event => event.type), ['thinking', 'thinking', 'tool_call', 'tool_result', 'output', 'output']);
  assert.equal(detail.runs[0].finalOutput, `done ${redacted}`);
  assert.equal(detail.runs[0].prompt, redacted);
  assert.doesNotMatch(JSON.stringify(detail), /sk-abc|zyxwv/);
  rmSync(transcript);
  const other = join(homeDir, 'other.jsonl');
  write(other, lines([{ type: 'MODEL', content: 'OUTSIDE' }]));
  symlinkSync(other, transcript);
  assert.deepEqual(loaded.getSessionDetail(row).events, []);
  assert.equal(native.reportAntigravity('conv', Array.from({ length: 205 }, (_, index) => ({ id: `item${index}`, updatedAt: epoch + index + 1 }))), true);
  native.close();
  const recent = createHostNativeSubagents(options).list({ ownerKey: '', limit: 300 }).sessions;
  assert.equal(recent.length, 200);
  assert.equal(recent.at(-1).nativeId, 'item5');
});

test('strict session and run IDs and every read-only guard precede managed and remote dispatch', async context => {
  const { native } = fixture(context);
  const ui = new UiRpcRouter({ hostNativeSubagents: native });
  for (const part of ['.', '..', 'a/b', 'a\\b', 'a\0b', 'a:b', 'a%2fb', 'x'.repeat(129), '', 'id\n']) {
    for (const sessionId of [`native:antigravity:${part}`, `native:codex:${part}`, `native:claude:p:${part}`, `native:claude:${part}:a`]) {
      const runId = `nativerun:${sessionId}`;
      assert.equal(isHostNativeSessionId(sessionId), false);
      assert.equal(isHostNativeRunId(runId), false);
      assert.equal((await ui.invoke({ method: 'sessions.detail', params: { sessionId } })).code, 'session-not-found');
      assert.equal((await ui.invoke({ method: 'runs.prompt', params: { runId } })).code, 'session-not-found');
    }
  }
  const remote = context.mock.fn();
  for (const router of [ui, new UiRpcRouter({ remote })]) {
    for (const method of ['sessions.clearFinished', 'runs.start', 'runs.enqueue', 'runs.fork', 'runs.abort',
      'runs.queue.cancel', 'runs.queue.retry', 'worktree.inspect', 'worktree.apply', 'worktree.cleanup']) {
      for (const params of [{ sessionId: 'native:claude:p:a' }, { runId: 'nativerun:native:codex:child' }, { sessionId: ' native:antigravity:id ' }]) {
        assert.deepEqual(await router.invoke({ method, params }), {
          code: 'host-native-read-only', error: 'Host-native subagent sessions are read-only.'
        });
      }
    }
    // Malformed native IDs passed to sessions.archive are still rejected before reaching managed/remote dispatch.
    for (const params of [{ sessionId: ' native:antigravity:id ' }, { sessionId: 'native:claude:../bad' }]) {
      assert.deepEqual(await router.invoke({ method: 'sessions.archive', params }), {
        code: 'host-native-read-only', error: 'Host-native subagent sessions are read-only.'
      });
    }
  }
  assert.equal(remote.mock.callCount(), 0);
});

test('host-native sessions support plugin-private archiving without mutating host files', async context => {
  const { native, homeDir, paths } = fixture(context);
  seedClaude(homeDir);
  await native.reportAntigravity('conv-1', [
    { id: 'agy-done', title: 'Done Builtin', status: 'completed', updatedAt: epoch + 10 },
    { id: 'agy-run', title: 'Run Builtin', status: 'running', updatedAt: epoch + 20 }
  ]);
  const settingsStore = { get: () => createDefaultSettings() };
  const orchestrator = {
    activeRuns: { size: 0 },
    list: async () => ({ sessions: [] }),
    clearFinishedSessions: async ({ preview }) => (
      preview ? { eligibleCount: 0, digest: 'empty-db' } : { ok: true, clearedCount: 0, clearedSessionIds: [] }
    )
  };
  const ui = new UiRpcRouter({ hostNativeSubagents: native, settingsStore, orchestrator });

  // Running host-native session cannot be archived
  const runArch = await ui.invoke({ method: 'sessions.archive', params: { sessionId: 'native:antigravity:agy-run', archived: true } });
  assert.equal(runArch.code, 'session-active');

  // Completed host-native session archives cleanly into plugin-private state/native-archived.json
  const doneArch = await ui.invoke({ method: 'sessions.archive', params: { sessionId: 'native:antigravity:agy-done', archived: true } });
  assert.equal(doneArch.ok, true);
  assert.equal(doneArch.status, 'archived');
  assert.ok(native.listArchivedIds().includes('native:antigravity:agy-done'));
  const reportRes = await ui.invoke({ method: 'nativeSubagents.report', params: { conversationId: 'conv-1', items: [{ id: 'agy-done', status: 'completed', updatedAt: epoch + 10 }] } });
  assert.ok(reportRes.archivedIds.includes('native:antigravity:agy-done'));

  // Excluded from active listing, visible under status: 'archived'
  const activeList = await ui.invoke({ method: 'sessions.list', params: { history: true, excludeArchived: true } });
  assert.ok(!activeList.sessions.some(s => s.sessionId === 'native:antigravity:agy-done'));
  const archivedList = await ui.invoke({ method: 'sessions.list', params: { history: true, status: 'archived' } });
  assert.ok(archivedList.sessions.some(s => s.sessionId === 'native:antigravity:agy-done' && s.status === 'archived'));

  // Reloading from stateDir preserves archived state
  const reloaded = createHostNativeSubagents({ paths, homeDir, now: () => epoch + 50 });
  try {
    assert.ok(reloaded.listArchivedIds().includes('native:antigravity:agy-done'));
    assert.equal(reloaded.list({ status: 'archived' }).sessions.some(s => s.sessionId === 'native:antigravity:agy-done'), true);
  } finally {
    reloaded.close();
  }

  // Unarchive restores it and batch clearFinished includes finished native sessions
  const unarch = await ui.invoke({ method: 'sessions.archive', params: { sessionId: 'native:antigravity:agy-done', archived: false } });
  assert.equal(unarch.status, 'idle');
  const preview = await ui.invoke({ method: 'sessions.previewArchive', params: { conversationId: 'conv-1' } });
  assert.equal(preview.eligibleCount, 1);
  const cleared = await ui.invoke({ method: 'sessions.clearFinished', params: { conversationId: 'conv-1', expectedDigest: preview.digest } });
  assert.deepEqual(cleared.clearedSessionIds, ['native:antigravity:agy-done']);
});

test('panel.read admits only matching, valid host-native reads and always forces list ownership', async () => {
  const db = { call: () => assert.fail('native IDs must not reach managed storage') };
  const hosts = { claude: 'native:claude:p:a', codex: 'native:codex:c', antigravity: 'native:antigravity:a' };
  for (const [hostKind, ownId] of Object.entries(hosts)) {
    const peer = { hostKind, ownerKey: hostKind === 'antigravity' ? '' : hostKind };
    const panel = (method, params) => scopeMcpRequest(db, peer, 'panel.read', { method, params }, 'connection');
    const list = await panel('sessions.list', { ownerKey: 'forged', hostKind: 'forged', overview: true });
    assert.equal(list.params.ownerKey, peer.ownerKey);
    assert.equal(list.params.overview, undefined);
    for (const sessionId of [...Object.values(hosts), ownId + '/../bad']) {
      const runId = 'nativerun:' + sessionId;
      for (const [method, params] of [['sessions.detail', { sessionId }], ['runs.events', { runId }], ['runs.prompt', { runId }]]) {
        if (sessionId === ownId) assert.equal((await panel(method, params)).method, method);
        else await assert.rejects(panel(method, params), { code: 'host-scope-denied' });
      }
    }
    for (const method of ['worktree.inspect', 'runs.queue.get', 'nativeSubagents.report']) {
      await assert.rejects(panel(method, { sessionId: ownId }), { code: 'host-scope-denied' });
    }
  }
});

test('overview and CDP keep local and global rows, prioritize running, deduplicate and honor visibility', async context => {
  const { native, homeDir } = fixture(context);
  const settings = createDefaultSettings();
  assert.equal(settings.global.showHostNativeSubagents, true);
  settings.global.showHostNativeSubagents = 'false';
  assert.equal(validateSettings(settings).ok, false);
  delete settings.global.showHostNativeSubagents;
  const file = join(homeDir, 'old.json');
  write(file, JSON.stringify(settings));
  const settingsStore = new SettingsStore(file);
  assert.equal(settingsStore.get().global.showHostNativeSubagents, true);
  assert.equal(panelPreferences(settingsStore.get(), 'claude').global.showHostNativeSubagents, true);
  const managed = { sessionId: 'sess_managed', status: 'completed', updatedAt: epoch + 1 };
  const orchestrator = { activeRuns: { size: 0 }, list: async params => ({ sessions: params.activeOnly || params.status ? [] : [managed] }) };
  const options = { settingsStore, orchestrator, hostNativeSubagents: native };
  const onChange = context.mock.fn();
  const ui = new UiRpcRouter({ ...options, onChange });
  const bridge = new CdpHostBridge(options);
  const report = (conversationId, item) => ui.invoke({ method: 'nativeSubagents.report', params: { conversationId, items: [item] } });
  const active = { id: 'active', status: 'running', updatedAt: epoch };
  assert.deepEqual(await report('other', active), { ok: true, changed: true, archivedIds: [] });
  assert.deepEqual(await report('other', active), { ok: true, changed: false, archivedIds: [] });
  assert.equal(onChange.mock.callCount(), 1);
  await report('current', { id: 'local', title: 'Old task', updatedAt: epoch - 5000 });
  const list = params => ui.invoke({ method: 'sessions.list', params });
  const overview = await list({ overview: true, conversationId: 'current', limit: 1 });
  const expected = ['native:antigravity:active', 'sess_managed', 'native:antigravity:local'];
  assert.deepEqual(overview.sessions.map(row => row.sessionId), expected);
  const base = await bridge._listOverview('', 1);
  assert.deepEqual((await bridge._buildSnapshot('current', base)).sessions.map(row => row.sessionId), expected);
  assert.deepEqual((await list({ status: 'archived' })).sessions, []);
  assert.deepEqual((await list({ hostKind: 'codex' })).sessions, [managed]);
  assert.equal(native.list({ backend: 'agy', query: 'TASK', status: 'completed', conversationId: 'current' }).sessions.length, 1);
  await ui.invoke({ method: 'settings.save', params: { patch: { global: { showHostNativeSubagents: false } }, expectedVersion: 1 } });
  assert.equal(panelPreferences(settingsStore.get(), 'claude').global.showHostNativeSubagents, false);
  assert.deepEqual((await list({})).sessions, [managed]);
  assert.deepEqual((await bridge._buildSnapshot('current')).sessions, [managed]);
  assert.equal((await ui.invoke({ method: 'sessions.detail', params: { sessionId: expected[0] } })).code, 'session-not-found');
});

test('keyset history pagination interleaves managed and native sessions without omissions or duplicates', async context => {
  const { native } = fixture(context);
  native.reportAntigravity('parent', [{ id: 'first', updatedAt: epoch + 1 }, { id: 'second', updatedAt: epoch }, { id: 'third', updatedAt: epoch - 2 }]);
  const managed = [{ sessionId: 'sess_1', updatedAt: epoch }, { sessionId: 'sess_2', updatedAt: epoch - 1 }];
  const ui = new UiRpcRouter({ hostNativeSubagents: native, orchestrator: {
    list: async ({ cursor, limit }) => {
      const [time, ...rest] = (cursor || '').split(':');
      const rows = managed.filter(row => !cursor || row.updatedAt < Number(time) || (row.updatedAt === Number(time) && row.sessionId < rest.join(':')));
      return { sessions: rows.slice(0, limit), nextCursor: rows.length > limit ? `${rows[0].updatedAt}:${rows[0].sessionId}` : null };
    }
  } });
  let cursor;
  const ids = [];
  do {
    const page = await ui.invoke({ method: 'sessions.list', params: { history: true, cursor, limit: 1 } });
    ids.push(...page.sessions.map(row => row.nativeId || row.sessionId));
    assert.ok(ids.length <= 5);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(ids, ['first', 'sess_1', 'second', 'sess_2', 'third']);
});

test('UDS and HTTP RPC forward reports and reads; panel lists keep authenticated owner and HTTP writes return 403', async context => {
  const { native, homeDir } = fixture(context);
  seedClaude(homeDir);
  const daemon = new SubagentsDaemon({ dataDir: homeDir, homeDir, enableCdpBridge: false });
  const settings = createDefaultSettings();
  const settingsStore = { get: () => settings };
  const orchestrator = { list: async params => ({ sessions: [{ sessionId: 'sess_managed', ownerKey: params.ownerKey, updatedAt: 1 }] }) };
  daemon.isOwner = true;
  daemon.uiRouter = new UiRpcRouter({ hostNativeSubagents: native, settingsStore, orchestrator });
  async function uds(method, params, peer) {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, {
      isAuthenticated: () => true, getRole: () => peer ? 'mcp' : 'sidecar-proxy', getPeer: () => peer,
      socket: { destroyed: false }, sendLine: value => { reply = value; }
    });
    assert.equal(reply.ok, true);
    return reply.result;
  }
  async function http(method, params) {
    const req = Readable.from([Buffer.from(JSON.stringify({ method, params }))]);
    Object.assign(req, { method: 'POST', url: '/api/rpc', headers: { host: '127.0.0.1', 'x-sidecar-token': daemon.uiToken } });
    const response = {};
    await daemon._handleHttp(req, { writeHead(status) { response.status = status; }, end(body) { response.body = JSON.parse(body); } });
    return response;
  }
  const params = { conversationId: 'conv', items: [{ id: 'child' }] };
  assert.equal((await uds('ui.rpc', { method: 'nativeSubagents.report', params })).changed, true);
  assert.equal((await http('nativeSubagents.report', params)).body.changed, false);
  const peer = { hostKind: 'claude', ownerKey: 'claude' };
  const panelList = () => uds('panel.read', { method: 'sessions.list', params: { ownerKey: '', hostKind: 'antigravity' } }, peer);
  const { sessions } = await panelList();
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(row => row.ownerKey === 'claude'));
  const { sessionId, latestRunId: runId } = sessions[0];
  const detail = await http('sessions.detail', { sessionId });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.runs[0].runId, runId);
  assert.equal(detail.body.latestRunEvents[0].type, 'thinking_done');
  const expectedTail = detail.body.latestRunEvents.filter(e => (e.updatedSeq ?? e.seq) > 2);
  assert.deepEqual((await uds('panel.read', { method: 'runs.events', params: { runId, sinceSeq: 2 } }, peer)).events, expectedTail);
  assert.ok(expectedTail.every(e => typeof e.itemId === 'string' && e.itemId.startsWith('native-') && e.payload && typeof e.payload === 'object'));
  assert.equal((await uds('ui.rpc', { method: 'runs.prompt', params: { runId } })).prompt, redacted);
  assert.equal((await http('runs.abort', { runId })).status, 403);
  assert.equal((await http('runs.queue.get', { sessionId })).status, 403);
  settings.global.showHostNativeSubagents = false;
  assert.deepEqual((await panelList()).sessions.map(row => row.sessionId), ['sess_managed']);
});
