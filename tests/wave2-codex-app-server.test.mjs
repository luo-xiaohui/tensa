import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createCodexBackend } from '../src/backends/codex/index.mjs';
import { denyServerRequest, classifySteerError } from '../src/backends/codex/app-server.mjs';
import { codexFailure } from '../src/backends/codex/app-server-events.mjs';

function fixture(t, scenario = 'ok') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'w2-codex-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo'), brainDir = join(root, 'brain'), bin = join(root, 'codex');
  const trace = join(root, 'trace'), image = join(brainDir, 'tempmediaStorage', 'a.png');
  mkdirSync(cwd);
  mkdirSync(join(brainDir, 'tempmediaStorage'), { recursive: true });
  writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
const trace = x => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(x)+'\n');
const scenario = ${JSON.stringify(scenario)};
const args = process.argv.slice(2);
trace({ args });
if (args[0] === 'exec') { process.stdin.resume(); return; }
const send = x => console.log(JSON.stringify(x));
const threadId = 'T', turnId = 'U';
const note = (method,params) => send({method,params:{threadId,turnId,...params}});
const finish = status => note('turn/completed',{turn:{id:turnId,status,items:[]}});
let n=0;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const x=JSON.parse(line), p=x.params, reply=result=>send({id:x.id,result});
  trace(x);
  switch (x.method) {
    case 'initialize': if (scenario === 'stall-init') { setInterval(() => {}, 1000); break; } reply({userAgent:'fake'}); break;
    case 'config/read': reply({config:{web_search:scenario==='unsafe'?'live':'disabled'}}); break;
    case 'thread/start': case 'thread/resume': case 'thread/fork':
      reply({thread:{id:scenario==='collision'?p.threadId:threadId},cwd:p.cwd,model:p.model,approvalPolicy:'never',
        sandbox:{type:({'read-only':'readOnly','workspace-write':'workspaceWrite','danger-full-access':'dangerFullAccess'})[p.sandbox]}});
      break;
    case 'turn/start':
      for (const i of p.input) if (i.type==='localImage') trace({mode:fs.statSync(i.path).mode&511});
      note('turn/started',{turn:{id:turnId,status:'inProgress'}});
      reply({turn:{id:turnId,status:'inProgress'}});
      if (scenario==='eof') process.exit(0);
      if (scenario==='stream-fail') {
        note('item/agentMessage/delta', {itemId:'partial',delta:'pending'});
        break;
      }
      send({id:1,method:'item/commandExecution/requestApproval',params:{}});
      break;
    case 'turn/steer':
      if (scenario==='lost') process.exit(0);
      if (scenario==='late') {
        finish('completed');
        setTimeout(()=>reply({turnId}),40);
        break;
      }
      if (scenario==='review') {
        send({id:x.id,error:{code:-32600,message:'cannot steer a review turn',
          data:{codexErrorInfo:{activeTurnNotSteerable:{turnKind:'review'}}}}});
        finish('completed');
        break;
      }
      if (++n===1) note('item/started',{item:{type:'userMessage',clientId:p.clientUserMessageId,id:'user'}});
      else reply({turnId});
      if (n===3) finish('completed');
      break;
    case 'turn/interrupt': reply({}); finish('interrupted'); break;
    default:
      if (x.result?.decision!=='decline') return;
      send({method:'account/rateLimits/updated',params:null});
      note('error',{willRetry:true,error:{message:'429'}});
      note('item/started',{item:{id:'c',type:'commandExecution',command:'pwd'}});
      note('item/completed',{item:{id:'c',type:'commandExecution',command:'pwd',exitCode:0,aggregatedOutput:'ok'}});
      for(const delta of ['你','好']) note('item/agentMessage/delta',{itemId:'m',delta});
      note('item/completed',{item:{id:'m',type:'agentMessage',text:'你好',phase:'final_answer'}});
      note('item/completed',{item:{id:'other',type:'agentMessage',text:'extra',phase:'commentary'}});
      note('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:100,cachedInputTokens:60,outputTokens:20,reasoningOutputTokens:5},
        last:{totalTokens:90},modelContextWindow:120000}});
      if(scenario==='ok') finish('completed');
  }
});
`, { mode: 0o700 });
  const settings = createDefaultSettings();
  const paths = getDataPaths(join(root, 'data'));
  const backend = createCodexBackend({ paths, codexBin: bin, hostMediaOpts: { brainDir } });
  const statuses = [], events = [], usage = [], ids = [], ready = Promise.withResolvers();
  const controller = new AbortController();
  const ctx = { settings, runId: 'run', effectiveCwd: cwd, model: 'fake', effort: 'high', prompt: 'request',
    permission: 'read-only', startFingerprint: { transport: 'app-server' }, signal: controller.signal,
    modelWindows: { resolve: () => ({}) }, onStatusLine(...args) { statuses.push(args); }, registerAbortHandler() {}, async onProcessLaunched() {},
    async onBackendSessionId(id) { ids.push(id); }, onEvent(e) { events.push(e); }, async onUsage(u) { usage.push(u); },
    registerSteerHandler(h) { ready.resolve(h); return () => {}; } };
  return { ctx, statuses, events, usage, ids, ready, controller, image, run: extra => backend.execute({ ...ctx, ...extra }),
    trace: () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) };
}

for (const [permission, method] of [['read-only','start'],['workspace-exec','resume'],['full-access','fork']]) {
  test('App Server ' + method + ' checks policy, identity, tools and image lifecycle', async t => {
    const f = fixture(t);
    const timers = t.mock.method(globalThis, 'setTimeout');
    const result = await f.run({ permission, images: [f.image], isResume: method === 'resume', backendSessionId: method === 'resume' ? 'T' : '',
      isFork: method === 'fork', forkFromBackendSessionId: 'parent' });
    assert.deepEqual(result, { status: 'completed', finalText: '你好' });
    assert.deepEqual(f.statuses.at(-1), ['已完成', 'done']);
    assert.equal(timers.mock.calls.filter(c => c.arguments[1] === 30000).length, 3);
    assert.deepEqual(f.ids, ['T']);
    const frames = f.trace();
    assert.ok(frames[0].args.includes('web_search="disabled"'));
    assert.deepEqual(frames.slice(1,6).map(x => x.method), ['initialize','initialized','config/read','thread/'+method,'turn/start']);
    const path = frames[5].params.input[1].path;
    assert.notEqual(path, f.image);
    assert.equal(frames[6].mode, 0o600);
    assert.equal(existsSync(path), false);
    assert.equal(f.events.filter(e => e.type === 'tool_call_update').length, 1);
    assert.equal(f.events.filter(e => e.type === 'text_delta').at(-1).payload.text, '你好');
    if (method === 'start') assert.deepEqual([f.usage[0].inputTokens, f.usage[0].cacheReadTokens,
      f.usage[0].contextTokens, f.usage[0].contextWindow], [40,60,90,120000]);
  });
  test('exec explicit disabled ' + permission, async t => {
    const f = fixture(t);
    const execSettings = createDefaultSettings();
    execSettings.platforms.codex.experimentalAppServer = false;
    await f.run({ permission, settings: execSettings, startFingerprint: {}, allowWebSearch: false });
    assert.ok(f.trace()[0].args.includes('web_search="disabled"'));
  });
}

test('App Server streams reasoning/text deltas, updates status lines, falls back to commentary, and upgrades legacy exec resume', async t => {
  const { appServerEvents } = await import('../src/backends/codex/app-server-events.mjs');
  const events = [], statuses = [];
  const e = appServerEvents({
    model: 'gpt-6.3-astra',
    effectiveCwd: '/tmp',
    onEvent: ev => events.push(ev),
    onStatusLine: (msg, phase) => statuses.push([phase, msg])
  }, { webSearch: 'live' });

  e.event('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: '第一步' });
  e.event('item/reasoning/summaryPartAdded', { itemId: 'r1' });
  e.event('item/reasoning/textDelta', { itemId: 'r1', delta: '第二步' });
  e.event('item/completed', { item: { id: 'r1', type: 'reasoning' } });
  e.event('item/started', { item: { id: 'w1', type: 'webSearch', query: 'codex app-server' } });
  e.event('item/completed', { item: { id: 'w1', type: 'webSearch', query: 'codex app-server', status: 'completed' } });
  e.event('item/agentMessage/delta', { itemId: 'm1', delta: '分析中' });
  e.event('item/completed', { item: { id: 'm1', type: 'agentMessage', text: '分析完成', phase: 'commentary' } });

  assert.equal(e.finalText, '分析完成');
  assert.equal(events.find(ev => ev.type === 'thinking_done')?.payload?.text, '第一步\n\n第二步');
  assert.ok(statuses.some(([, m]) => m === 'Codex 正在思考…'));
  assert.ok(statuses.some(([, m]) => m.includes('正在联网搜索: codex app-server')));
  assert.ok(statuses.some(([, m]) => m === 'Codex 正在生成回复…'));

  // Legacy exec session resumes via App Server when experimentalAppServer is enabled (default).
  const f = fixture(t);
  const res = await f.run({
    isResume: true,
    backendSessionId: 'T',
    startFingerprint: { transport: 'exec' }
  });
  assert.equal(res.status, 'completed');
  assert.equal(f.trace()[0].args[0], 'app-server');
});

test('timer delivery errors fail the turn and leave a terminal status', { timeout:6000 }, async t => {
  const f = fixture(t, 'stream-fail');
  const result = await f.run({ onEvent() { throw Object.assign(new Error('sink failed'), {code:'sink-failed'}); } });
  assert.equal(result.errorCode, 'sink-failed');
  assert.equal(f.statuses.at(-1)[1], 'error');
});

test('same turn accepts three steers, including clientId-only receipt', { timeout: 6000 }, async t => {
  const f = fixture(t, 'steer');
  const result = f.run();
  const handle = await f.ready.promise;
  for (let n = 1; n <= 3; n++) assert.equal((await handle.steer({
    commandId: 'c' + n, expectedTurnId: 'U', prompt: 'change'
  })).kind, 'accepted');
  assert.equal((await result).status, 'completed');
  assert.equal(f.trace().filter(x => x.method === 'turn/start').length, 1);
  assert.equal(f.trace().filter(x => x.method === 'turn/steer').length, 3);
});

test('signal sends interrupt before process cleanup', { timeout: 6000 }, async t => {
  const f = fixture(t, 'interrupt');
  const result = f.run();
  await f.ready.promise;
  f.controller.abort();
  assert.equal((await result).status, 'interrupted');
  assert.deepEqual(f.statuses.at(-1), ['已中断', 'error']);
  assert.equal(f.trace().filter(x => x.method === 'turn/interrupt').length, 1);
});

for (const [scenario,code] of [['unsafe','policy-mismatch'], ['collision','fork-id-collision'], ['eof','rpc-eof']]) {
  test('fail closed on ' + scenario, async t => {
    const f = fixture(t, scenario);
    const r = await f.run({ isFork: true, forkFromBackendSessionId: 'P' });
    assert.equal(r.errorCode, code);
    assert.equal(f.statuses.at(-1)[1], 'error');
    if (scenario !== 'eof') assert.ok(!f.trace().some(m => m.method === 'turn/start'));
  });
}

test('deny modern, legacy and dynamic approval requests', () => {
  for (const m of ['commandExecution','fileChange']) assert.equal(denyServerRequest('item/'+m+'/requestApproval').decision, 'decline');
  assert.deepEqual(denyServerRequest('item/permissions/requestApproval'), { permissions: {}, scope: 'turn' });
  assert.equal(denyServerRequest('item/tool/call').success, false);
  assert.deepEqual(denyServerRequest('item/tool/requestUserInput'), { answers: {} });
  assert.equal(denyServerRequest('mcpServer/elicitation/request').action, 'decline');
  assert.equal(denyServerRequest('applyPatchApproval').decision, 'abort');
  assert.equal(denyServerRequest('execCommandApproval').decision, 'abort');
  assert.equal(denyServerRequest('account/chatgptAuthTokens/refresh'), undefined);
});

test('error classification separates steering, overload, quota and auth', () => {
  for (const turnKind of ['compact','review']) assert.equal(classifySteerError({ code:-32600,
    data:{codexErrorInfo:{activeTurnNotSteerable:{turnKind}}} }).turnKind, turnKind);
  assert.equal(classifySteerError({ code:-32600, message:'no active turn to steer' }).reason, 'no-active-turn');
  assert.equal(classifySteerError({ code:-32600, message:'input must not be empty' }).safeToRedispatch, false);
  assert.equal(classifySteerError({ code:-32600, message:'expected active turn id A but found B' }).reason, 'turn-mismatch');
  assert.deepEqual(classifySteerError({ code:'rpc-backpressure' }),
    { kind:'rejected', reason:'backpressure', safeToRedispatch:true });
  assert.equal(classifySteerError({ code:'rpc-timeout' }).kind, 'unknown');
  for (const code of ['usageLimitExceeded','rateLimitExceeded','projectSpendLimitExceeded','apiKeySpendLimitExceeded','organizationSpendLimitExceeded']) {
    assert.equal(codexFailure({codexErrorInfo:code}).quotaInfo.isQuota, true);
  }
  assert.equal(codexFailure({codexErrorInfo:'unauthorized'}).status, 'auth_required');
  assert.equal(codexFailure({codexErrorInfo:'serverOverloaded', message:'429'}).errorCode, 'server-overloaded');
});

test('paged history only accepts matching userMessage evidence', async () => {
  const { reconcileSteers } = await import('../src/backends/codex/app-server.mjs');
  const confirmed = [];
  await reconcileSteers({
    listUnknownSteers:async()=>[{turnId:'U',commandId:'c'}],
    onSteerEvidence:x=>confirmed.push(x)
  },{request:async(method,p)=>{
    assert.equal(method,'thread/items/list');
    return p.cursor ? {data:[{turnId:'U',item:{type:'userMessage',clientId:'c'}}]}
      : {data:[{turnId:'V',item:{type:'userMessage',clientId:'c'}}],nextCursor:'next'};
  }},'T');
  assert.deepEqual(confirmed,[{turnId:'U',commandId:'c'}]);
});

test('resume usage uses a monotonic baseline and skips inherited fork totals without one', async () => {
  const {appServerEvents}=await import('../src/backends/codex/app-server-events.mjs');
  const writes=[];
  const ctx={isResume:true,onUsage:u=>writes.push(u)};
  const e=appServerEvents(ctx,{baseline:{input:100,cached:45,output:40,thinking:4}});
  const p={tokenUsage:{total:{inputTokens:160,cachedInputTokens:80,outputTokens:53,reasoningOutputTokens:8},last:{totalTokens:134}}};
  e.event('thread/tokenUsage/updated',p);
  e.event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:120,cachedInputTokens:50,outputTokens:42}}});
  await e.flush();
  assert.deepEqual([writes[0].inputTokens,writes[0].cacheReadTokens,writes[0].outputTokens,writes[0].thinkingTokens],[25,35,13,4]);
  const fork=appServerEvents({...ctx,isResume:false,isFork:true},{});
  fork.event('thread/tokenUsage/updated',p);
  await fork.flush();
  assert.equal(writes.length,1);
});

for (const [scenario, expected] of [['lost','unknown'],['late','accepted'],['review','rejected']]) {
  test('stdio steer receipt race: ' + scenario, {timeout: 8000}, async t => {
    const f = fixture(t, scenario);
    const result = f.run();
    const handle = await f.ready.promise;
    const receipt = await handle.steer({ commandId:'x', prompt:'change', expectedTurnId:'U' });
    assert.equal(receipt.kind, expected);
    if (scenario === 'review') assert.equal(receipt.turnKind, 'review');
    if (scenario === 'lost') assert.equal(receipt.safeToRedispatch, false);
    assert.equal((await result).status, scenario === 'lost' ? 'failed' : 'completed');
    assert.equal(f.trace().filter(x => x.method === 'turn/steer').length, 1);
  });
}

test('initialize timeout terminates the App Server group immediately', async t => {
  const f = fixture(t, 'stall-init');
  const original = globalThis.setTimeout;
  const waits = [];
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    waits.push(ms);
    return original(callback, ms === 30_000 ? 3000 : ms, ...args); // time enough for the process to come up on a slow machine
  });
  let pid;
  await f.run({ onProcessLaunched: ev => { pid = ev.pid; } });
  assert.equal(f.trace().at(-1).method, 'initialize');
  assert.ok(waits.includes(30_000));
  assert.ok(!waits.includes(2000));
  assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
});
