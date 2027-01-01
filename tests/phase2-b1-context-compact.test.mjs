import test from 'node:test';
import { EventEmitter } from 'node:events';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ModelWindowRegistry, parseEnvBool } from '../src/shared/context-window.mjs';
import { STATUS_PHASES, statusPhaseForRunStatus } from '../src/shared/status-phase.mjs';
import { createDefaultSettings, validateSettings, SettingsStore } from '../src/shared/profiles.mjs';
import { createClaudeStreamParser } from '../src/backends/claude/index.mjs';
import { appServerEvents } from '../src/backends/codex/app-server-events.mjs';
import { readCodexCompactLimit } from '../src/backends/codex/config.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths, TERMINAL_RUN_STATUSES } from '../src/shared/constants.mjs';
import { getSessionDetail, getRunEvents } from '../src/core/orchestrator-queries.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { useUsageSummary } from '../src/ui/native/components/workspace-stream.mjs';
import { EventBus } from '../src/core/event-bus.mjs';

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'phase2A-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Claude model suffix, alias and disabled 1M use distinct raw observations', t => {
  const file = join(temp(t), 'windows.json');
  const reg = new ModelWindowRegistry(file);
  const resolve = (model, runtimeWindow, value = '0') =>
    reg.resolve('claude', model, { runtimeWindow, env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: value } });
  const settings = createDefaultSettings();
  for (const model of ['opus[200k]', 'sonnet[1M]']) {
    settings.platforms.claude.defaultModel = model;
    assert.ok(validateSettings(settings).ok);
  }
  settings.platforms.claude.defaultModel = 'opus[3m]';
  assert.equal(validateSettings(settings).ok, false);
  assert.equal(resolve('opus[200K]').contextWindow, 200000);
  assert.equal(resolve('claude-haiku-4-5[1M]').contextWindow, 1000000);
  assert.equal(resolve('opus').contextWindow, 1000000);
  resolve('opus', 800000);
  resolve('opus[200k]', 195000);
  resolve('opus[1m]', 950000);
  assert.equal(resolve('opus', 720000, 'YES').contextWindow, 200000);
  assert.equal(resolve('opus[1m]', null, 'on').contextWindow, 200000);
  assert.equal(resolve('opus[1M]').contextWindow, 950000);
  assert.equal(resolve('opus[200K]').contextWindow, 195000);
  assert.equal(resolve('opus').contextWindow, 800000);
  const disk = JSON.parse(readFileSync(file));
  assert.equal(disk['claude:opus'].contextWindow, 800000);
  assert.equal(disk['claude:opus:disable-1m'], undefined);
  assert.equal(new ModelWindowRegistry(file).resolve('claude', 'opus', { env: {} }).windowSource, 'persisted');
});

test('Claude strict environment, min before percent, injection priority, hidden legacy ticks and disabled', t => {
  const reg = new ModelWindowRegistry(join(temp(t), 'w'));
  const resolve = (pct, flag, configuredCompactWindow, model = 'opus') => reg.resolve('claude', model, {
    env: { DISABLE_AUTO_COMPACT: flag, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '345679', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: pct },
    configuredCompactWindow
  });
  for (const flag of ['1', 'TRUE', 'yes', 'On']) {
    assert.ok(parseEnvBool(flag));
    const r = resolve(50, flag);
    assert.deepEqual([r.compactWindow, r.compactSource, r.compactEnabled], [null, 'disabled', false]);
  }
  for (const flag of ['0','false','off','no','01','2','']) assert.equal(parseEnvBool(flag), false);
  for (const pct of ['0','-10','150','NaN','','Infinity','1x','0.5','0x10',undefined]) {
    assert.equal(resolve(pct, '0').compactWindow, 345679);
  }
  assert.equal(resolve('50').compactWindow, 172839);
  assert.equal(resolve(' 50.5 ').compactWindow, Math.floor(345679 * .505));
  assert.equal(resolve('  ').compactWindow, 345679);
  assert.equal(resolve('50', ' YES ').compactEnabled, false);
  for (const value of ['   ', '123456.5']) {
    assert.equal(reg.resolve('claude', 'opus', {env:{CLAUDE_CODE_AUTO_COMPACT_WINDOW:value}}).compactWindow, 500000);
  }
  assert.equal(resolve('1', '0', 500000, 'opus[200k]').compactWindow, 2000);
  assert.equal(resolve('100', 'no', 100000).compactWindow, 100000);
  for (const n of [50000,99999]) {
    const r = resolve(50, 'false', n);
    assert.deepEqual([r.compactWindow, r.compactEnabled, r.compactSource], [null, true, 'none']);
  }
});

test('Codex bounded TOML and strict positive integer limits, no implicit percentage', t => {
  const dir = temp(t), file = join(dir, 'config.toml');
  const reg = new ModelWindowRegistry(join(dir, 'w'));
  assert.equal(readCodexCompactLimit(dir), null);
  for (const raw of ['[','x=1','model_auto_compact_token_limit=0','model_auto_compact_token_limit="123"',
    'model_auto_compact_token_limit=1.5','model_auto_compact_token_limit=123\n#' + 'x'.repeat(1024 * 1024)]) {
    writeFileSync(file, raw);
    assert.equal(readCodexCompactLimit(dir), null);
  }
  writeFileSync(file, 'model_auto_compact_token_limit = 123_456');
  assert.equal(readCodexCompactLimit(dir), 123456);
  const resolve = configuredCompactWindow => reg.resolve('codex', 'gpt-6', { configuredCompactWindow });
  for (const bad of [undefined, '123', 0, -1, 1.5, Infinity, NaN, true]) assert.equal(resolve(bad).compactWindow, null);
  assert.equal(resolve(999999).compactWindow, 400000);
  assert.equal(resolve(123456).compactWindow, 123456);
});

test('Claude status, summary-free replay and primary modelUsage matching', () => {
  const events = [], phases = [];
  const parser = createClaudeStreamParser({ initialModel: 'main[200k]', onEvent: e => events.push(e),
    onStatusLine: (text, phase) => phases.push([text, phase]) });
  const send = parser.processMessage;
  const start = { type: 'system', subtype: 'status', status: 'compacting' };
  const end = { type: 'system', subtype: 'compact_boundary', uuid: 'u', summary: 'private',
    compact_metadata: { trigger: 'auto', pre_tokens: 132000, summary: 'private' } };
  send(start);
  send({ type: 'assistant', message: { content: [] } });
  send(start);
  send(end);
  send(end);
  assert.deepEqual(phases[0], ['正在整理上下文…', 'compacting']);
  assert.deepEqual(phases.map(p => p[1]), ['compacting','running','compacting','running']);
  assert.deepEqual(events, [{ itemId: 'compact_boundary:uuid:u', type: 'compact_boundary', status: 'completed',
    payload: { trigger: 'auto', preTokens: 132000 } }]);
  send({ ...end, uuid: undefined });
  send({ ...end, uuid: undefined });
  assert.equal(events.length, 2);
  send({ type: 'result', modelUsage: { child: { contextWindow: 1000000 }, other: { contextWindow: 500000 } } });
  assert.equal(parser.state.observedContextWindow, null);
  send({ type: 'result', modelUsage: { child: { contextWindow: 1000000 }, main: { contextWindow: 200000 } } });
  assert.equal(parser.state.observedContextWindow, 200000);
  parser.dispose();
});

test('Codex compaction start, intervening tools, terminal replay and configured usage', async () => {
  const phases = [], events = [], usage = [];
  const stream = appServerEvents({ onEvent: e => events.push(e), onStatusLine: (_, p) => phases.push(p),
    onUsage: u => usage.push(u) }, {});
  stream.setCompactLimit(190000);
  const item = { id: 'x', type: 'contextCompaction', summary: 'private' };
  stream.event('item/started', { item });
  stream.event('item/started', { item: { type: 'commandExecution', id: 'tool' } });
  stream.event('item/completed', { item });
  stream.event('item/completed', { item });
  assert.equal(phases[0], 'compacting');
  assert.equal(phases[1], 'running');
  assert.equal(phases.at(-1), 'running');
  assert.equal(events.filter(e => e.type === 'compact_boundary').length, 1);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  stream.event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 1, outputTokens: 2 },
    modelContextWindow: 150000 } });
  await stream.flush();
  assert.equal(usage[0].compactWindow, 150000);
});

test('SQLite v8 indexed ranges count unique boundaries across turns, hide live and persisted items, clean terminal phases', async t => {
  const cwd = temp(t), paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  t.after(() => db.close());
  const bus = new EventBus(db);
  assert.equal((await db.call('health')).schemaVersion, 8);
  const raw = new DatabaseSync(paths.stateDb);
  t.after(() => raw.close());
  const sql = readFileSync(new URL('../src/db/worker.mjs', import.meta.url), 'utf8')
    .match(/const RUN_SELECT = `([^`]+)`/)[1];
  const plan = raw.prepare('EXPLAIN QUERY PLAN ' + sql + ' WHERE r.session_id = ? ORDER BY r.turn ASC').all('s');
  assert.ok(plan.some(row => /COVERING INDEX.*run_id=.*item_id>.*item_id</.test(row.detail)), JSON.stringify(plan));
  assert.ok(STATUS_PHASES.has('compacting'));
  for (const status of ['running','starting']) assert.equal(statusPhaseForRunStatus(status, 'compacting'), 'compacting');
  const sessionId = 's', permission = 'read-only';
  let count = 0;
  for (const status of [...TERMINAL_RUN_STATUSES].filter(s => s !== 'cancel_unconfirmed').concat('cancel_unconfirmed')) {
    const runId = 'r' + ++count;
    assert.notEqual(statusPhaseForRunStatus(status, 'compacting'), 'compacting');
    await db.call('acceptRun', { session: { sessionId, backend: 'codex', cwd, effectiveCwd: cwd, permission, backendSessionId: 't' },
      run: { runId, status: 'running', permission, promptSummary: 'test' } });
    const boundary = { itemId: 'compact_boundary:a', type: 'compact_boundary', status: 'completed', payload: {} };
    bus.emit(runId, boundary);
    bus.emitStatusLine(runId, count % 2 ? '正在整理上下文…' : '整理中', count % 2 ? 'running' : 'compacting');
    const orch = { db, eventBus: bus, activeRuns: new Map([[runId, { compactCount: 1 }]]) };
    orch.getRunEvents = p => getRunEvents(orch, p);
    const live = await getSessionDetail(orch, { sessionId });
    assert.equal(live.contextWindow.compactCount, count);
    assert.equal(live.latestRunEvents.some(e => e.type === 'compact_boundary'), false);
    await bus.flush({ strict: true });
    await db.call('upsertEventsBatch', { items: [{ ...boundary, runId, seq: 9 }] });
    if (count === 1) {
      const base = { runId, sessionId, backend: 'codex', contextWindow: 300000, contextTokens: 150000 };
      await db.call('upsertUsage', { ...base, compactWindow: 200000, compactSource: 'configured' });
      const read = async () => (await db.call('getSessionDetail', { sessionId })).contextWindow;
      const listed = async () => (await db.call('listSessions', { limit:1 })).sessions[0].contextWindow;
      const configured = await read();
      assert.equal(configured.usedPercent, 50);
      assert.equal(configured.compactWindow, 200000);
      assert.equal(configured.compactEnabled, true);
      assert.deepEqual(await listed(), configured);
      await db.call('upsertUsage', { ...base, contextTokens:0 });
      assert.deepEqual(await read(), { ...configured, usedTokens:0, usedPercent:0 });
      await db.call('upsertUsage', { ...base, compactSource:' none ' });
      assert.equal((await read()).compactWindow, null);
      assert.equal((await listed()).compactSource, 'none');
      await db.call('upsertUsage', { ...base, contextTokens:-1, contextWindow:-2, compactWindow:-3, compactSource:'configured' });
      const invalid = await listed();
      assert.deepEqual([invalid.usedTokens, invalid.maxTokens, invalid.compactWindow, invalid.effectiveMaxTokens], [null,0,null,null]);
      await db.call('upsertUsage', { ...base, compactWindow:200000, compactSource:'configured' });
      await db.call('upsertUsage', { ...base, compactWindow: null, compactSource: 'disabled' });
      const { contextWindow } = await db.call('getSessionDetail', { sessionId });
      assert.equal(contextWindow.compactWindow, null);
      assert.equal(contextWindow.compactEnabled, false);
      assert.equal(contextWindow.usedPercent, 50);
    }
    await db.call('finalizeRun', { sessionId, runId, status });
    const detail = await db.call('getSessionDetail', { sessionId });
    assert.equal(detail.runs.at(-1).compactCount, 1);
    assert.equal(detail.contextWindow.compactCount, count);
    assert.equal((await db.call('listSessions')).sessions[0].contextWindow.compactCount, count);
    assert.doesNotMatch(JSON.stringify(await orch.getRunEvents({runId})), /compacting|正在整理上下文/);
    assert.doesNotMatch(detail.runs.at(-1).statusLine, /整理/);
    assert.notEqual(detail.session.latestStatusPhase, 'compacting');
    const terminal = await getSessionDetail(orch, { sessionId });
    assert.doesNotMatch(JSON.stringify(terminal.latestRunEvents), /compacting|正在整理上下文/);
    assert.equal((await db.call('getRunEvents', { runId })).some(e => e.type === 'compact_boundary'), false);
  }
});

test('Orchestrator live callbacks count unique items before the microbatch and after settlement', async t => {
  const cwd = temp(t), paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const eventBus = new EventBus(db), settingsStore = new SettingsStore(paths.settingsJson);
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const pushes = [];
  eventBus.subscribe(msg => pushes.push(msg));
  const req = new EventEmitter(), chunks = [];
  const res = Object.assign(new EventEmitter(), {writeHead() {}, write:chunk => chunks.push(chunk), end() {}});
  SubagentsDaemon.prototype._handleOwnerSse.call({ eventBus, sseClients:new Set(), _buildCspHeader:() => '' },
    req, res, new URL('http://localhost/events'));
  t.after(() => req.emit('close'));
  const backend = { async execute(ctx) {
    const item = { itemId:'compact_boundary:c', type:'compact_boundary', status:'completed',
      payload:{trigger:'manual', preTokens:1000} };
    ctx.onEvent(item);
    ctx.onEvent(item);
    ctx.onStatusLine('正在整理上下文…', 'compacting');
    ready.resolve();
    await release.promise;
    return { status:'completed', finalText:'ok' };
  } };
  const orch = new Orchestrator({ db, eventBus, settingsStore, paths, backends: { codex: backend } });
  t.after(async () => { release.resolve(); await orch.shutdown(); await db.close(); });
  const { runId, sessionId } = await orch.run({ cwd, backend:'codex', permission:'read-only', prompt:'test' });
  const done = orch.runPromises.get(runId);
  await Promise.race([ready.promise, done]);
  assert.equal(orch.activeRuns.get(runId)?.compactCount, 1);
  assert.doesNotMatch(JSON.stringify(pushes), /compact_boundary/);
  for (const event of [{type:'compact_boundary',itemId:'other'}, {type:'text',itemId:'compact_boundary:hidden'}]) {
    CdpHostBridge.prototype._onBusMessage.call({}, {kind:'event', event});
    eventBus._broadcast({kind:'event', event:{...event,runId}});
  }
  assert.deepEqual(pushes.filter(m => m.event?.type === 'usage_update').map(m => m.event.payload.compactCount), [1]);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.match(chunks.join(''), /"compactCount":1/);
  assert.doesNotMatch(chunks.join(''), /compact_boundary/);
  const live = await orch.getSessionDetail({ sessionId });
  assert.equal(live.runs[0].compactCount, 1);
  const [listed] = (await orch.list()).sessions;
  assert.equal(listed.contextWindow.compactCount, 1);
  assert.equal(listed.latestStatusPhase, 'compacting');
  assert.equal(live.session.latestStatusPhase, 'compacting');
  assert.equal(live.contextWindow.compactCount, 1);
  assert.ok(!live.latestRunEvents.some(e => e.type === 'compact_boundary'));
  release.resolve();
  await done;
  const stored = await orch.getSessionDetail({ sessionId });
  assert.equal(stored.runs[0].compactCount, 1);
  assert.equal(stored.contextWindow.compactCount, 1);
  assert.equal(stored.session.latestStatusPhase, 'done');
});

test('Claude keeps requested window across alias expansion and rejects ambiguous or conflicting observations', t => {
  const file = join(temp(t),'registry.json');
  const reg = new ModelWindowRegistry(file);
  const small = { contextWindow:192000 }, large = { contextWindow:951000 };
  const both = { 'main[200K]':small, 'main[1m]':large };
  for (const [requested, usage, expected] of [
    ['opus[200k]', {'main[1m]':large}, null], ['opus[1m]', {'main[200k]':small}, null],
    ['main', both, null], ['opus[200k]', both, 192000], ['opus[1M]', both, 951000]
  ]) {
    const parser = createClaudeStreamParser({ initialModel:requested,
      resolveWindows:(name, opts) => reg.resolve('claude', name, {...opts, env:{}}) });
    parser.setObservedModel('main');
    parser.processMessage({type:'result', modelUsage:usage, usage:{}});
    assert.equal(parser.state.observedContextWindow, expected);
    if (!expected) assert.deepEqual(reg.observed, {});
    parser.dispose();
  }
  const disk = JSON.parse(readFileSync(file));
  assert.deepEqual(Object.keys(disk).sort(), ['claude:main[1m]', 'claude:main[200k]']);
  assert.equal(disk['claude:main[200k]'].contextWindow, 192000);
  assert.equal(disk['claude:main[1m]'].contextWindow, 951000);
});

test('Claude rejects 1M observations for a 200k target before parsing, saving and reloading', t => {
  const file = join(temp(t), 'registry.json');
  const reg = new ModelWindowRegistry(file);
  const large = { contextWindow: 1_000_000 };
  const model = 'main[200k]';
  reg.recordObserved(model, 192000, 'claude');
  for (const [initialModel, observed, windowEnv] of [
    ['opus[200k]', 'main', {}], ['opus[200k]', 'main[1m]', {}],
    ['opus', model, {}], ['opus[1m]', model, {}], ['main', 'main', { CLAUDE_CODE_DISABLE_1M_CONTEXT: 'YES' }]
  ]) {
    const parser = createClaudeStreamParser({ initialModel, windowEnv,
      resolveWindows: (name, opts) => reg.resolve('claude', name, { ...opts, env: windowEnv }) });
    parser.setObservedModel(observed);
    for (const modelUsage of [{ main: large }, { main: large, 'main[1m]': large }]) {
      parser.processMessage({ type: 'result', modelUsage, usage: {} });
      assert.equal(parser.state.observedContextWindow, null);
    }
    parser.dispose();
  }
  reg.recordObserved(model, 1_000_000, 'claude');
  assert.equal(reg.resolve('claude', model, { runtimeWindow: 1_000_000, env: {} }).contextWindow, 192000);
  const reloaded = new ModelWindowRegistry(file);
  assert.deepEqual(Object.keys(reloaded.observed), ['claude:main[200k]']);
  assert.equal(reloaded.resolve('claude', model, { env: {} }).contextWindow, 192000);
  writeFileSync(file, JSON.stringify({ 'claude:main[200k]': large }));
  assert.equal(new ModelWindowRegistry(file).resolve('claude', model, { env: {} }).contextWindow, 200000);
});

test('Claude main chain owns compaction, retry and result reset silently, anonymous epochs survive replay', () => {
  const phases = [], ids = [];
  const parser = createClaudeStreamParser({onStatusLine:(_,p) => phases.push(p), onEvent:e => {
    if (e.type === 'compact_boundary') ids.push(e.itemId);
  }});
  const send = parser.processMessage;
  const start = {type:'system', subtype:'status', status:'compacting'};
  const end = {type:'system', subtype:'compact_boundary', compact_metadata:{trigger:'auto', pre_tokens:100}};
  send(start);
  send({type:'assistant', parent_tool_use_id:'child', message:{content:[{type:'tool_use',name:'Read',id:'t',input:{}}]}});
  send({type:'stream_event', parent_tool_use_id:'child', event:{type:'message_start'}});
  send({type:'user', parent_tool_use_id:'child', message:{content:[]}});
  send({type:'system', subtype:'api_retry'});
  send(start);
  send({type:'result'});
  send(start);
  assert.deepEqual(phases, ['compacting','compacting','compacting']);
  send(end); send(end); send(start); send(end); send(end);
  assert.deepEqual(ids, ['compact_boundary:fallback:3::auto:100','compact_boundary:fallback:4::auto:100']);
  parser.dispose();
});

test('Codex replay of A cannot close active B, invalid runtime windows fall back without caching', async t => {
  const phases = [], ids = [], metrics = [];
  const reg = new ModelWindowRegistry(join(temp(t),'windows'));
  const stream = appServerEvents({ model:'gpt-6', modelWindows:reg, onUsage:u => metrics.push(u),
    onEvent:e => ids.push(e.itemId), onStatusLine:(_,p) => phases.push(p) }, {});
  const item = (verb,id) => stream.event('item/'+verb, {item:{id,type:'contextCompaction'}});
  item('started','A'); item('completed','A'); item('started','B'); item('completed','A');
  assert.deepEqual(phases, ['compacting','running','compacting']);
  item('completed','B');
  assert.deepEqual(ids, ['compact_boundary:local:A','compact_boundary:local:B']);
  for (const modelContextWindow of [0, NaN, -1, 1.5]) {
    stream.event('thread/tokenUsage/updated', {tokenUsage:{modelContextWindow,
      total:{inputTokens:10,cachedInputTokens:1,outputTokens:2}}});
    await stream.flush();
    assert.equal(metrics.at(-1).contextWindow, 400000);
  }
  assert.deepEqual(reg.observed, {});
});

async function harness(t, execute) {
  const cwd = temp(t), paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath:paths.stateDb, backupsDir:paths.backupsDir,
    workerPath:new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const eventBus = new EventBus(db);
  const orch = new Orchestrator({ paths, db, settingsStore:new SettingsStore(paths.settingsJson),
    eventBus, backends:{codex:{execute}} });
  t.after(async () => { await orch.shutdown(); await db.close(); });
  return { cwd, paths, db, eventBus, orch };
}

function uiUsage(detail, summaryRow, liveUsage) {
  return useUsageSummary({ useMemo: fn => fn() }, { ...detail, summaryRow, liveUsage });
}

test('SQLite list, detail and UI select context by turn across tied timestamps, late writes and empty rows', async t => {
  const { cwd, db } = await harness(t, async () => ({}));
  const sessionId = 's', backend = 'codex', permission = 'read-only';
  const write = (runId, usage) => db.call('upsertUsage', { runId, sessionId, backend, updatedAt: 100, ...usage });
  const check = async (tokens, limit) => {
    const detail = await db.call('getSessionDetail', { sessionId });
    const [row] = (await db.call('listSessions')).sessions;
    assert.deepEqual(row.contextWindow, detail.session.contextWindow);
    assert.equal(row.contextWindow.usedTokens, tokens);
    assert.equal(row.contextWindow.compactWindow, limit);
    const ui = uiUsage(detail, row);
    assert.deepEqual([ui.cwUsed, ui.cwCompact], [tokens, limit ?? 0]);
  };
  for (const runId of ['one', 'two', 'three']) {
    await db.call('acceptRun', { session: { sessionId, backend, cwd, effectiveCwd: cwd, permission },
      run: { runId, status: 'running', permission, promptSummary: 'test' } });
    await db.call('finalizeRun', { sessionId, runId, status: 'completed' });
    await write(runId, { compactSource: 'none', speedTps: 10 });
    if (runId === 'one') {
      await check(null, null);
      await write(runId, { contextTokens: 100, contextWindow: 2000, compactWindow: 900 });
      await check(100, 900);
    } else if (runId === 'two') {
      await check(100, 900);
      await write(runId, { contextTokens: 850, contextWindow: 2000, compactWindow: 1000 });
      await check(850, 1000);
      await write('one', { contextTokens: 500, updatedAt: 200 });
      await check(850, 1000);
    } else {
      await check(850, 1000);
      await write(runId, { contextTokens: 0, contextWindow: 2000, compactSource: 'disabled' });
      await check(0, null);
    }
  }
});

test('session UUID replay counts once across runs, local IDs count per run, resume ignores ephemeral', async t => {
  const seen = [], counts = [];
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let liveUsage;
  const { cwd, paths, db, orch, eventBus } = await harness(t, async ctx => {
    seen.push([ctx.isResume, ctx.ephemeral]);
    await ctx.onBackendSessionId('T');
    for (const key of ['uuid:shared','local:x']) {
      ctx.onEvent({type:'compact_boundary', itemId:'compact_boundary:'+key, payload:{}, status:'completed'});
    }
    if (ctx.isResume) {
      ready.resolve();
      await release.promise;
    }
    return { status:'completed', finalText:'ok' };
  });
  eventBus.subscribe(({ event }) => {
    if (event?.type === 'usage_update') liveUsage = event.payload;
  });
  const raw = new DatabaseSync(paths.stateDb);
  t.after(() => raw.close());
  const sql = readFileSync(new URL('../src/db/worker.mjs', import.meta.url),'utf8')
    .match(/SELECT r\.session_id, COUNT\(DISTINCT CASE[\s\S]*?GROUP BY r\.session_id/)[0];
  const plan = raw.prepare('EXPLAIN QUERY PLAN '+sql).all('["s"]').map(r => r.detail).join('\n');
  assert.match(plan, /SEARCH e USING COVERING INDEX .*run_id=.*item_id>.*item_id</);
  assert.match(plan, /SEARCH r USING INDEX .*session_id=/);
  let sessionId;
  for (const expected of [2,3]) {
    const run = await orch.run(sessionId ? { sessionId, prompt:'again', ephemeral:true }
      : {cwd, backend:'codex', permission:'read-only', prompt:'first'});
    sessionId = run.sessionId;
    const done = orch.runPromises.get(run.runId);
    if (expected === 3) {
      try {
        await Promise.race([ready.promise, done]);
        const active = await orch.getSessionDetail({ sessionId });
        assert.equal(active.runs.at(-1).status, 'running');
        assert.equal(liveUsage.compactCount, 3);
        counts.push(uiUsage(active, (await orch.list()).sessions[0], liveUsage).compactCount);
      } finally {
        release.resolve();
      }
    }
    await done;
    const detail = await orch.getSessionDetail({sessionId});
    assert.equal(detail.runs.at(-1).status, 'completed', detail.runs.at(-1).errorMessage);
    assert.equal(detail.runs.at(-1).compactCount, 2);
    assert.equal(detail.contextWindow.compactCount, expected);
    const [row] = (await db.call('listSessions', {limit:1})).sessions;
    assert.equal(row.contextWindow.compactCount, expected);
    counts.push(uiUsage(detail, row).compactCount);
  }
  assert.deepEqual(counts, [2, 3, 3]);
  assert.deepEqual(seen, [[false,false],[true,false]]);
});

for (const status of ['failed','auth_required','paused_quota','interrupted']) {
  test('compaction is cleared from live and stored state on '+status, async t => {
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const {cwd, orch, eventBus, db} = await harness(t, async ctx => {
      ctx.onStatusLine('正在整理上下文…','compacting');
      ready.resolve();
      await release.promise;
      return {status};
    });
    const {runId,sessionId} = await orch.run({cwd,backend:'codex',permission:'read-only',prompt:'x'});
    const done = orch.runPromises.get(runId);
    await Promise.race([ready.promise, done]);
    const entry = orch.activeRuns.get(runId);
    try {
      assert.equal(entry?.compacting, true);
      if (status === 'interrupted') {
        await orch.abort({runId});
        assert.equal(entry.compacting,false);
        assert.equal((await orch.getSessionDetail({sessionId})).session.latestStatusPhase, 'running');
        const [session] = (await orch.list()).sessions;
        assert.equal(session.latestStatusPhase, 'running');
        assert.equal(session.latestStatusLine, '正在中止运行…');
      }
    } finally { release.resolve(); }
    await done;
    assert.equal(entry.compacting, false);
    const line = eventBus.runItems.get(runId).get('status_line').payload;
    assert.equal(line.phase, statusPhaseForRunStatus(status));
    if (status === 'interrupted') assert.equal(line.text, '已停止');
    const detail = await orch.getSessionDetail({sessionId});
    assert.equal(detail.runs.at(-1).status,status);
    assert.doesNotMatch(JSON.stringify(await db.call('getRunEvents',{runId})), /compacting|正在整理上下文/);
    assert.doesNotMatch(JSON.stringify(detail.latestRunEvents), /compacting|正在整理上下文/);
  });
}

test('daemon restart reconciles orphaned compaction in SQLite, list and event history', async t => {
  const {cwd, db, orch} = await harness(t);
  const sessionId = 'orphan', runId = 'stale', permission = 'read-only';
  await db.call('acceptRun',{session:{sessionId,backend:'codex',cwd,effectiveCwd:cwd,permission},
    run:{runId,status:'running',permission,promptSummary:'test'}});
  await db.call('upsertEventsBatch',{items:[{runId,seq:1,itemId:'status_line',type:'status_line',
    status:'compacting',payload:{text:'正在整理上下文…',phase:'compacting'}}]});
  assert.equal((await db.call('getSession',{sessionId})).latestStatusPhase,'compacting');
  await orch.reconcileOrphans();
  const detail = await orch.getSessionDetail({sessionId});
  assert.ok(TERMINAL_RUN_STATUSES.has(detail.runs[0].status));
  assert.notEqual((await db.call('listSessions')).sessions[0].latestStatusPhase,'compacting');
  assert.doesNotMatch(JSON.stringify(detail), /compacting|正在整理上下文/);
  assert.doesNotMatch(JSON.stringify(await db.call('getRunEvents',{runId})), /compacting|正在整理上下文/);
});
