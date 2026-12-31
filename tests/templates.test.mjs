import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS } from '../src/core/ui-router.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { DaemonUdsClient } from '../src/shared/service-client.mjs';
import { fixture } from './m1-harness.mjs';

const draft = { name: ' 查错 ', whenToUse: '发布前', backend: 'claude', model: '', effort: '',
  permission: 'read-only', instructions: '先看测试', worktree: false };
const review = 'cross-review';

async function setup(t) {
  const sent = [];
  const f = await fixture(t, ctx => { sent.push(ctx); });
  const router = new UiRpcRouter({ orchestrator: f.orch, settingsStore: f.orch.settingsStore });
  const rpc = (method, params) => router.invoke({ method, params }, { hostKind: 'workbench' });
  const save = async (overrides = {}) => {
    const reply = await rpc('templates.save', { ...draft, ...overrides });
    assert.ok(reply.template, reply.error);
    return reply.template;
  };
  return { ...f, sent, rpc, save, file: join(f.orch.paths.stateDir, 'templates.json') };
}

test('UI RPC stores only user templates, lists newest first and projects the MCP fields', async t => {
  const { orch, rpc, file, save } = await setup(t);
  for (const method of ['templates.save','templates.list','templates.resolve','templates.remove','workspaces.gitStatus'])
    assert.ok(SUPPORTED_UI_RPC_METHODS.includes(method), method);
  const a = await save(), b = await save({ name: '第二个', backend: '' });
  assert.match(a.id, /^tpl_.+/);
  assert.equal(a.name, '查错');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const stored = JSON.parse(readFileSync(file));
  assert.equal(stored.version, 1);
  assert.equal(stored.templates.length, 2);
  const { templates } = await rpc('templates.list');
  assert.deepEqual(templates.map(x => x.id), [review, b.id, a.id]);
  assert.equal(templates[0].builtin, true);
  assert.deepEqual(await rpc('templates.resolve', { id: a.id }), { backend: 'claude', model: '', effort: '',
    permission: 'read-only', worktree: false, isolateMemory: false, instructions: draft.instructions });
  const daemon = new SubagentsDaemon({ dataDir: orch.paths.root });
  daemon.orchestrator = orch;
  assert.equal((await daemon.getStatus()).capabilities.templatesV1, true);
  let reply;
  await daemon._processUdsMessage({ id: 1, method: 'subagent_list', params: {} }, {
    isAuthenticated: () => true, getRole: () => 'mcp', getPeer: () => ({ hostKind: 'codex', ownerKey: 'codex' }),
    socket: {}, sendLine: response => { reply = response; }
  });
  assert.deepEqual(reply.result.templates, templates.map(({ id, name, whenToUse, backend, permission }) =>
    ({ id, name, whenToUse, backend, permission })));
  assert.equal(reply.result.capabilities.templatesV1, true);
  assert.equal((await rpc('templates.remove', { id: review })).code, 'template-builtin');
  assert.deepEqual(await rpc('templates.remove', { id: a.id }), { removed: true });
  assert.deepEqual(await rpc('templates.remove', { id: a.id }), { removed: false });
  assert.equal((await rpc('templates.resolve', { id: a.id })).code, 'template-not-found');
});

test('settings rewrites preserve templates and refreshing UI capabilities keeps the owner flag', async t => {
  const { save, orch, rpc } = await setup(t);
  const template = await save();
  const store = new SettingsStore(orch.paths.settingsJson);
  store.update({ global: { defaultBackend: 'claude' } }, store.get().version);
  assert.deepEqual((await rpc('templates.list')).templates[1], template);
  const owner = new SubagentsDaemon({ dataDir: orch.paths.root });
  owner.orchestrator = orch;
  const { capabilities } = await owner.getStatus();
  const router = new UiRpcRouter({ orchestrator: orch, settingsStore: store, serviceCapabilities: capabilities });
  for (const method of ['status.get', 'sessions.list', 'panel.preferences']) {
    const result = await router.invoke({ method }, { hostKind: 'workbench' });
    assert.equal(result.capabilities?.templatesV1, true, method);
  }
  const proxy = new UiRpcRouter({ remote: async () => ({ capabilities: {} }) });
  assert.deepEqual((await proxy.invoke({ method: 'status.get' })).capabilities, {});
});

test('strict create-only validation, 50 user templates and corrupt file recovery', async t => {
  const { save, rpc, file, orch } = await setup(t);
  const invalid = async (patch, code = 'template-invalid') =>
    assert.equal((await rpc('templates.save', { ...draft, ...patch })).code, code);
  for (const patch of [{ name: ' ' }, { name: '字'.repeat(61) }, { whenToUse: 'a'.repeat(201) },
    { instructions: 'x'.repeat(4001) }, { backend: 'missing' }, { model: 1 }, { effort: [] },
    { worktree: 1 }, { permission: 'root' }, { verifyCommands: [] }, { isolateMemory: false }]) await invalid(patch);
  await invalid({ id: review }, 'template-builtin');
  await invalid({ name: ' 跨家审查 ' }, 'template-name-taken');
  const first = await save();
  await invalid({ id: first.id });
  await invalid({ name: '查错' }, 'template-name-taken');
  for (let i = 1; i < 50; i++) await save({ name: String(i) });
  await invalid({ name: '多一个' }, 'template-limit');
  for (const text of ['{', '{"version":1,"templates":[{}]}']) {
    writeFileSync(file, text);
    assert.deepEqual((await rpc('templates.list')).templates.map(x => x.id), [review]);
    assert.ok(readdirSync(orch.paths.stateDir).some(name => name.startsWith('templates.json.') &&
      readFileSync(join(orch.paths.stateDir, name), 'utf8') === text));
  }
  await save();
});

test('cross-review checks effective model families, enablement, probes and model cooldowns', async t => {
  const { rpc, orch, settings, adapter } = await setup(t);
  const resolve = (hostKind, hostModel) => rpc('templates.resolve', { id: review, hostKind, hostModel });
  assert.equal((await resolve('workbench')).backend, 'claude');
  assert.equal((await resolve('agy', 'default')).code, 'template-family-unknown');
  assert.equal((await resolve('agy', 'claude-opus')).code, 'template-no-reviewer');
  orch.backends.agy = adapter;
  Object.assign(settings.platforms.agy, { enabled: true, defaultModel: 'claude-sonnet' });
  assert.equal((await resolve('claude')).code, 'template-no-reviewer');
  settings.platforms.agy.defaultModel = 'gemini-pro';
  const r = await resolve('claude');
  const params = { template: review, ownerKey: 'claude', backend: 'agy', model: 'claude-opus', prompt: '审查' };
  await assert.rejects(orch.run(params), { code: 'template-no-reviewer' });
  settings.platforms.agy.defaultModel = 'claude-sonnet';
  settings.global.allowCallerModelOverride = false;
  await assert.rejects(orch.run({ ...params, model: 'gemini-pro' }), { code: 'template-no-reviewer' });
  settings.global.allowCallerModelOverride = true;
  assert.equal(r.backend, 'agy');
  assert.equal(r.model, 'gemini-pro');
  assert.equal(r.permission, 'read-only');
  assert.equal(r.isolateMemory, true);
  for (const part of ['P0','P3','文件:行号','触发步骤','最小修法','没验证','不凑数']) assert.ok(r.instructions.includes(part));
  settings.platforms.agy.enabled = false;
  assert.equal((await resolve('claude')).code, 'template-no-reviewer');
  orch.backends['gemini-desktop'] = adapter;
  Object.assign(settings.platforms['gemini-desktop'], { enabled: true, defaultModel: 'neon' });
  orch.probeCache = { ts: Date.now(), value: { 'gemini-desktop': { available: false } } };
  assert.equal((await resolve('claude')).code, 'template-no-reviewer');
  orch.probeCache.value = {};
  orch.quotaGuard.getActive = (key, now, model) => key === 'gemini-desktop' && model === 'neon';
  assert.equal((await resolve('claude')).code, 'template-no-reviewer');
  settings.platforms['gemini-desktop'].defaultModel = 'helium';
  assert.equal((await resolve('claude')).backend, 'gemini-desktop');
});

test('agy cannot switch to the host family while a cross-review waits for admission', async t => {
  const { orch, cwd, settings, adapter, sent } = await setup(t);
  orch.backends.agy = adapter;
  Object.assign(settings.platforms.agy, { enabled: true, defaultModel: 'gemini-pro' });
  settings.global.allowCallerModelOverride = false;
  const reserve = orch._reserve.bind(orch);
  orch._reserve = async (...args) => {
    settings.platforms.agy.defaultModel = 'claude-sonnet';
    return reserve(...args);
  };
  await assert.rejects(orch.run({ template: review, ownerKey: 'claude', cwd, prompt: '检查改动' }),
    { code: 'template-no-reviewer' });
  assert.equal(sent.length, 0);
});

test('locked review runs once, including replay after a reviewer becomes unavailable', async t => {
  const { orch, cwd, finish, sent, settings } = await setup(t);
  const p = { template: review, cwd, prompt: '检查改动', ownerKey: 'codex', idempotencyKey: 'review' };
  for (const patch of [{ permission: 'workspace-exec' }, { isolateMemory: false }])
    await assert.rejects(orch.run({ ...p, ...patch }), { code: 'template-locked' });
  await assert.rejects(orch.run({ ...p, ownerKey: '' }), { code: 'template-family-unknown' });
  const [accepted, concurrent] = await Promise.all([orch.run(p), orch.run(p)]);
  assert.equal(concurrent.runId, accepted.runId);
  await finish(accepted);
  assert.equal(sent[0].permission, 'read-only');
  assert.equal(sent[0].startFingerprint.memoryIsolated, true);
  assert.ok(sent[0].prompt.endsWith('\n\n---\n\n检查改动'));
  settings.platforms.claude.enabled = false;
  assert.equal((await orch.run(p)).runId, accepted.runId);
  assert.equal(sent.length, 1);
});

test('identity sees the task, launch sees instructions once, durable retries survive edits and deletion', async t => {
  const { orch, cwd, db, file, save, rpc, sent, finish, settings } = await setup(t);
  const { id } = await save({ worktree: true, model: 'claude-sonnet', permission: 'full-access' });
  const claims = [];
  orch.wakeupManager = { resolveVerifiedOwner({ prompt }) {
    claims.push(prompt);
    return { verified: true, conversationId: 'mine' };
  }, onRunTerminal: async () => {}, armBatch: async () => ({ wakeArmed: false }) };
  settings.platforms.claude.permissionCeiling = 'read-only';
  const p = { template: id, prompt: '原任务', cwd, worktree: false, model: 'claude-opus',
    notifyOnComplete: false, idempotencyKey: 'stable' };
  const accepted = await orch.run(p);
  const row = await finish(accepted);
  assert.deepEqual(claims, [p.prompt]);
  assert.equal(row.promptSummary, p.prompt);
  assert.equal(sent[0].title, p.prompt);
  assert.equal(sent[0].permission, 'read-only');
  assert.equal(sent[0].model, p.model);
  assert.equal(sent[0].prompt, '先看测试\n\n---\n\n原任务');
  const storedPrompt = await db.call('getRunPrompt', accepted);
  assert.equal(storedPrompt.prompt, sent[0].prompt);
  assert.deepEqual(storedPrompt.composition, { templateId: id, prompt: p.prompt, instructions: draft.instructions });
  const saved = JSON.parse(readFileSync(file));
  saved.templates[0].instructions = '已修改';
  writeFileSync(file, JSON.stringify(saved));
  assert.equal((await orch.run(p)).runId, accepted.runId);
  await rpc('templates.remove', { id });
  assert.equal((await orch.run({ ...p, waitMs: 0 })).runId, accepted.runId);
  for (const patch of [{ prompt: '另一个任务' }, { template: 'tpl_other' }, { worktree: undefined }])
    await assert.rejects(orch.run({ ...p, ...patch }), { code: 'idempotency-conflict' });
  await assert.rejects(orch.run({ ...p, idempotencyKey: 'other' }), { code: 'template-not-found' });
  const follow = { sessionId: accepted.sessionId, prompt: '继续' };
  await assert.rejects(orch.run({ ...follow, template: id }), { code: 'template-on-resume' });
  await finish(await orch.run(follow));
  assert.deepEqual(sent.map(ctx => ctx.prompt), ['先看测试\n\n---\n\n原任务', '继续']);
});

test('the template separator and instructions are sent verbatim, with a nonempty task required', async t => {
  const { orch, cwd, save, sent, finish } = await setup(t);
  for (const instructions of ['', '  保留缩进']) {
    const { id } = await save({ name: instructions || '仅配置', instructions });
    await assert.rejects(orch.run({ cwd, template: id, prompt: '  ' }), { code: 'invalid-prompt' });
    await finish(await orch.run({ cwd, template: id, prompt: '任务' }));
    assert.equal(sent.at(-1).prompt, instructions ? instructions + '\n\n---\n\n任务' : '任务');
  }
});

test('matching prefixes keep the original summary and explicit backend works for an unknown host', async t => {
  const { orch, cwd, save, sent, finish } = await setup(t);
  const { id } = await save({ instructions: '检查全部改动', backend: 'codex' });
  const task = { cwd, prompt: '检查', backend: 'claude' };
  const row = await finish(await orch.run({ ...task, template: id }));
  assert.equal(row.promptSummary, task.prompt);
  assert.equal(sent[0].prompt, '检查全部改动\n\n---\n\n检查');
  const explicit = await finish(await orch.run({ ...task, template: review }));
  assert.equal(explicit.memoryIsolated, true);
});

test('quota recovery and fresh redispatch reuse the stored prompt once after deletion', async t => {
  const { orch, cwd, db, save, rpc, sent, finish, adapter } = await setup(t);
  const { id } = await save();
  const execute = adapter.execute;
  adapter.execute = async ctx => {
    await execute(ctx);
    return { status: 'paused_quota', errorCode: 'quota-exceeded' };
  };
  const original = await orch.run({ template: id, cwd, prompt: '发布' });
  assert.equal((await finish(original)).status, 'paused_quota');
  adapter.execute = execute;
  orch.quotaGuard.clear('claude');
  await rpc('templates.remove', { id });
  const request = { retryOfRunId: original.runId, backend: 'claude', cwd, permission: 'read-only' };
  const retry = await orch.run(request);
  const row = await finish(retry);
  assert.equal((await orch.run(request)).runId, retry.runId);
  const { prompt } = await db.call('getRunPrompt', { runId: retry.runId });
  await finish(await orch.run({ cwd, backend: 'claude', permission: 'read-only', prompt }));
  assert.deepEqual(sent.map(x => x.prompt), Array(3).fill('先看测试\n\n---\n\n发布'));
  assert.equal(row.promptSummary, '发布');
});

test('UI prefilled tasks retain the original multiline summary, including internal separators', async t => {
  const { cwd, rpc, sent, finish } = await setup(t);
  const task = '\n  检查任务\n\n---\n\n保留后文';
  const instructions = '  模板要求\n\n---\n\n检查任务';
  const prompt = instructions + '\n\n---\n\n' + task;
  const accepted = await rpc('runs.start', { hostKind: 'workbench', backend: 'claude', cwd, instructions, prompt: task });
  const row = await finish(accepted);
  assert.equal(sent[0].prompt, prompt);
  assert.equal(row.promptSummary, task);
});

test('MCP accepts template only on fresh runs and checks the current connection before sending', async t => {
  const client = new Client({ name: 'test', version: '1' });
  const calls = [];
  const server = createMcpProxyServer({ call: async (_, p) => { calls.push(p); return { runId: 'r' }; } }, { enableMcpApp: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const run = args => client.callTool({ name: 'subagent_run', arguments: { template: review, prompt: 'task', ...args } });
  for (const patch of [{ sessionId: 's' }, { operation: 'enqueue' }, { operation: 'worktree_apply' }])
    assert.equal(JSON.parse((await run(patch)).content[0].text).code, 'template-on-resume');
  assert.equal((await run({ instructions: 'not allowed' })).isError, true);
  assert.equal((await run({})).structuredContent.runId, 'r');
  assert.deepEqual(calls.map(p => p.template), [review]);
  assert.equal(calls[0].instructions, undefined);
  const uds = new DaemonUdsClient({});
  uds.conn = { sock: { write: () => assert.fail('sent to old service') }, pending: new Map() };
  await assert.rejects(uds.request(uds.conn, 'subagent_run', calls[0]), { code: 'template-backend-incompatible' });
});

test('read-only git status counts a staged rename once and individual untracked files', async t => {
  const { rpc, cwd } = await setup(t);
  const status = () => rpc('workspaces.gitStatus', { cwd });
  assert.deepEqual(await status(), { isRepo: false });
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd });
  git('init', '-q');
  writeFileSync(join(cwd, 'a'), 'a');
  git('add', 'a');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'init');
  git('mv', 'a', 'new name');
  for (const name of ['b', '换\n行']) writeFileSync(join(cwd, name), '');
  const before = statSync(join(cwd, '.git/index')).mtimeMs;
  assert.deepEqual(await status(), { isRepo: true, dirtyTracked: 1, untracked: 2 });
  assert.equal(statSync(join(cwd, '.git/index')).mtimeMs, before);
});

test('UI instructions are bounded, separated and part of the receipt', async t => {
  const { cwd, rpc, sent, finish } = await setup(t);
  const input = { hostKind: 'workbench', backend: 'claude', cwd, prompt: '任务', idempotencyKey: 'ui-plan' };
  for (const instructions of [123, 'x'.repeat(4001)]) {
    assert.equal((await rpc('runs.start', { ...input, instructions })).code, 'invalid-params');
  }
  const accepted = await rpc('runs.start', { ...input, instructions: '先测' });
  assert.equal((await finish(accepted)).promptSummary, input.prompt);
  assert.equal(sent[0].prompt, '先测\n\n---\n\n任务');
  assert.equal((await rpc('runs.start', { ...input, instructions: '后测' })).code, 'idempotency-conflict');
});

test('cross review without backend ignores an unrelated model', async t => {
  const { orch, settings, cwd, finish, sent } = await setup(t);
  await finish(await orch.run({ cwd, template: review, model: 'gpt-a', ownerKey: 'codex', prompt: '检查' }));
  assert.equal(sent[0].model, settings.platforms.claude.defaultModel);
});

test('quota replay recognizes whitespace and never expands a deleted template twice', async t => {
  const { orch, cwd, save, rpc, adapter, finish, sent } = await setup(t);
  const { id } = await save({ instructions: '  前缀' });
  const execute = adapter.execute;
  adapter.execute = async ctx => { await execute(ctx); return { status: 'paused_quota', errorCode: 'quota-exceeded' }; };
  const start = await orch.run({ cwd, template: id, prompt: '任务' });
  await finish(start); adapter.execute = execute;
  orch.quotaGuard.clear('claude');
  await rpc('templates.remove', { id });
  const result = await finish(await orch.run({ cwd, retryOfRunId: start.runId, template: id, backend: 'claude',
    prompt: sent[0].prompt.trim(), replayOriginalPrompt: true }));
  assert.equal(result.promptSummary, '任务');
  assert.equal(sent[1].prompt, sent[0].prompt);
});

test('UI quota replay preserves task, template id and instructions across retries', async t => {
  const { cwd, rpc, sent, finish, adapter, orch, db } = await setup(t);
  const composition = { instructions: '  指令  ', prompt: '  正文  ', templateId: 'tpl_quota' };
  const execute = adapter.execute;
  adapter.execute = async ctx => { await execute(ctx); return { status: 'paused_quota', errorCode: 'quota-exceeded' }; };
  const route = { hostKind: 'workbench', cwd, backend: 'claude', permission: 'read-only' };
  const original = await rpc('runs.start', { ...route, ...composition });
  await finish(original);
  adapter.execute = execute;
  orch.quotaGuard.clear('claude');
  const retry = await rpc('runs.start', { ...route, prompt: composition.prompt.trim(),
    replayOriginalPrompt: true, retryOfRunId: original.runId });
  await finish(retry);
  assert.equal(sent[1].prompt, sent[0].prompt);
  assert.deepEqual((await db.call('getRunPrompt', retry)).composition, composition);
});

test('failed atomic rename cleans its temporary file', async t => {
  const { orch, file } = await setup(t);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(file, { recursive: true });
  assert.throws(() => orch.templates.write([]));
  assert.ok(!readdirSync(orch.paths.stateDir).some(f => f.endsWith('.tmp')));
});

test('UI review cannot loosen either lock and redaction never persists private instructions', async t => {
  const { cwd, rpc, finish, db } = await setup(t);
  const input = { cwd, hostKind: 'workbench', backend: 'claude', templateId: review,
    permission: 'read-only', isolateMemory: true, instructions: '检查', prompt: '任务' };
  for (const patch of [{ permission: 'workspace-exec' }, { isolateMemory: false }])
    assert.equal((await rpc('runs.start', { ...input, ...patch })).code, 'template-locked');
  const accepted = await rpc('runs.start', { ...input, instructions: 'Bearer supersecrettoken123456789' });
  const row = await finish(accepted);
  const saved = await db.call('getRunPrompt', accepted);
  assert.equal(saved.requiresOriginal, true);
  assert.equal(saved.composition, undefined);
  assert.doesNotMatch(JSON.stringify([row, saved]), /supersecrettoken/);
});

test('a version check that ran out of time keeps the last answer', async t => {
  const { orch } = await setup(t);
  let answer = { available: true, bin: '/x/agy', version: '1.6.7' };
  orch.backends.agy = { probe: async () => answer };
  assert.equal((await orch.probeBackends({ force: true })).agy.available, true);
  answer = { available: false, bin: '/x/agy', timedOut: true, error: 'Command failed: agy --version' };
  const busy = (await orch.probeBackends({ force: true })).agy;
  assert.deepEqual([busy.available, busy.version, busy.timedOut], [true, '1.6.7', true]);
  assert.match(busy.error, /电脑正忙/);
  answer = { available: false, error: 'agy not found' };
  assert.equal((await orch.probeBackends({ force: true })).agy.available, false);
});
