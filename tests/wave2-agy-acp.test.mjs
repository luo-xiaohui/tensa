import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createAgyBackend } from '../src/backends/agy/index.mjs';
import { acpPermission, probeAcp } from '../src/backends/agy/acp.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';

// Sanitized subset of agy 1.6.0 initialize. No credentials or external endpoints.
const hello = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.0' },
  agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: true, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} },
    mcpCapabilities: { http: true }, _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true } } } };
function fixture(t, scenario = 'ok') {
  const root = mkdtempSync(join(tmpdir(), 'w2-acp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = getDataPaths(join(root, 'data'));
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const messages = [], events = [], ids = [], usage = [], controller = new AbortController();
  const configOptions = [
    { id: 'model', currentValue: ['resume','load'].includes(scenario) ? 'fake' : 'old', options: [{ value: 'fake' }] },
    { id: 'thought_level', currentValue: 'low', options: [{ name: 'Extra', value: 'extra-id' }] },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }] }
  ];
  let policy, env;
  function acpReplayFactory(input) {
    policy = input.policy;
    env = input.env;
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const send = x => proc.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...x })+'\n');
    const sessionId = scenario === 'fork' ? 'child' : 'A';
    const update = u => send({ method:'session/update', params:{ sessionId, update:u } });
    let pending;
    proc.stdin.on('data', line => {
      const x = JSON.parse(line);
      messages.push(x);
      const reply = result => send({ id:x.id, result });
      if (x.method === 'initialize') {
        const r = structuredClone(hello);
        if (scenario === 'load') delete r.agentCapabilities.sessionCapabilities.resume;
        reply(r);
      } else if (x.method === 'session/set_config_option') {
        configOptions.find(o => o.id === x.params.configId).currentValue = x.params.value;
        reply({configOptions});
      } else if (x.method === 'session/prompt') {
        pending = x.id;
        if (scenario === 'cancel') { queueMicrotask(() => controller.abort()); return; }
        if (scenario === 'eof') { proc.stdout.end(); return; }
        if (scenario === 'empty') { reply({stopReason:'end_turn'}); return; }
        if (scenario === 'drift-mode') {
          update({sessionUpdate:'config_option_update',configOptions:[{id:'mode',currentValue:'auto'}]});
          return;
        }
        if (scenario === 'drift-effort') {
          update({sessionUpdate:'config_option_update',configOptions:[{id:'thought_level',currentValue:'low'}]});
          return;
        }
        if (scenario === 'drift-default-model') {
          update({sessionUpdate:'config_option_update',configOptions:[{id:'model',currentValue:'other-model'}]});
          return;
        }
        update({sessionUpdate:'tool_call',toolCallId:'1',title:'read',rawInput:{password:'secret-value'}});
        if (scenario === 'hung') { reply({stopReason:'end_turn'}); return; }
        send({id:1,method:'session/request_permission',params:{sessionId,options:[{kind:'reject_once',optionId:'reject-id'}]}});
      } else if (x.result?.outcome) {
        update({sessionUpdate:'tool_call_update',toolCallId:'1',status:'completed',rawOutput:'read'});
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'reply'}});
        send({id:pending,result:{stopReason:'end_turn',_meta:{antigravity:{turnUsage:{inputTokens:12,outputTokens:7}}}}});
      } else if (x.method === 'session/cancel') send({id:pending,result:{stopReason:'cancelled'}});
      else if (x.method === 'session/close') reply({});
      else {
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'history'}});
        reply({sessionId,configOptions});
      }
    });
    return proc;
  }
  const context = { runId:'r', model:'fake', effort:'xhigh', permission:'read-only', prompt:'hello', systemPrompt:'sys',
    cwd, effectiveCwd:cwd, startFingerprint:{transport:'acp'}, signal:controller.signal,
    onEvent:e => events.push(e), onUsage:u => usage.push(u), onBackendSessionId:id => ids.push(id) };
  const options = { paths, pluginRoot:join(root,'plugin') };
  const backend = createAgyBackend({ ...options, acpReplayFactory });
  return { options, root, messages, events, ids, usage, context, env:() => env, policy:() => policy, run:extra => backend.execute({...context,...extra}) };
}

test('old settings merge stream-json and reject invalid transport', t => {
  const {root} = fixture(t);
  const settings = createDefaultSettings(), file = join(root,'settings.json');
  assert.equal(settings.platforms.agy.transport,'stream-json');
  delete settings.platforms.agy.transport;
  writeFileSync(file, JSON.stringify(settings));
  const store = new SettingsStore(file);
  assert.equal(store.get().platforms.agy.transport,'stream-json');
  assert.throws(() => store.update({platforms:{agy:{transport:'bad'}}},store.get().version));
});

test('probe sends only initialize, caches by binary and reports failure on timeout', async t => {
  const {root,options} = fixture(t);
  const bin=join(root,'agy'), trace=join(root,'trace');
  writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
if (process.argv[2] === '--version') console.log('1.6.0');
else require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  require('node:fs').appendFileSync(${JSON.stringify(trace)},line+'\n');
  console.log(JSON.stringify({jsonrpc:'2.0',id:JSON.parse(line).id,result:${JSON.stringify(hello)}}));
});`, {mode:0o700});
  const backend=createAgyBackend({...options,agyBin:bin});
  const [a,b]=await Promise.all([backend.probe(),backend.probe()]);
  assert.deepEqual(a,b);
  for(const key of ['available','resume','fork','systemPromptAppend','turnUsage','load','image']) assert.equal(a.acp[key],true);
  assert.equal(a.acp.policyVerified,false);
  assert.equal(JSON.parse(readFileSync(trace,'utf8')).method,'initialize');
  writeFileSync(bin,'#!'+process.execPath+'\nsetInterval(()=>{},500);');
  await assert.rejects(probeAcp(bin,30),{code:'rpc-timeout'});
});

test('production ACP selection always fails closed for all four permissions', async t => {
  const f=fixture(t);
  const backend=createAgyBackend(f.options);
  for (const permission of ['read-only','workspace-write','workspace-exec','full-access']) {
    await assert.rejects(backend.execute({...f.context,permission,acpReplayFactory:()=>{throw Error('untrusted')}}),
      {code:'transport-not-enabled'});
  }
});

for (const scenario of ['new','resume','load','fork']) test('ACP replay ' + scenario, async t => {
  const f=fixture(t,scenario);
  const result=await f.run({isResume:['load','resume'].includes(scenario),backendSessionId:'A',
    isFork:scenario==='fork',forkFromBackendSessionId:'A'});
  assert.deepEqual(result,{status:'completed',finalText:'reply'});
  assert.ok(f.policy().permissions.deny.includes('mcp(*)'));
  assert.deepEqual(f.ids,[scenario==='fork'?'child':'A']);
  assert.equal(f.messages[1].method,'session/'+scenario);
  assert.deepEqual(f.messages.filter(x=>x.method==='session/set_config_option').map(x=>x.params.value),
    ['resume','load'].includes(scenario) ? ['extra-id'] : ['fake','extra-id']);
  assert.equal(f.messages.find(m=>m.method==='session/prompt').params.prompt[0].text,scenario==='new'?'sys\n\nhello':'hello');
  assert.equal(f.messages.find(x=>x.result?.outcome).result.outcome.optionId,'reject-id');
  assert.ok(!JSON.stringify(f.events).includes('secret-value'));
  assert.equal(f.usage[0].inputTokens,12);
  assert.equal(f.messages.at(-1).method,'session/close');
});

test('cancel settles original prompt and denies outstanding permission', async t => {
  const f=fixture(t,'cancel');
  assert.equal((await f.run()).status,'interrupted');
  assert.ok(f.messages.some(m=>m.method==='session/cancel' && !('id' in m)));
  assert.equal(acpPermission({options:[{kind:'reject_once',optionId:'x'}]},true).outcome.outcome,'cancelled');
});

for(const [scenario,code] of [['empty','agy-empty-output'],['hung','agy-incomplete-tools'],['eof','rpc-eof']]) {
  test('ACP rejects '+scenario,async t=>assert.equal((await fixture(t,scenario).run()).errorCode,code));
}

test('ACP refuses model drift before a resumed prompt', async t => {
  const f = fixture(t,'mismatch');
  const result = await f.run({isResume:true, backendSessionId:'A'});
  assert.equal(result.errorCode,'agy-resume-model-mismatch');
  assert.ok(!f.messages.some(m=>m.method==='session/prompt'));
});

test('ACP live config_option_update blocks mode, effort and resolved-default model drift', async t => {
  const modeRes = await fixture(t, 'drift-mode').run();
  assert.equal(modeRes.errorCode, 'policy-mismatch');
  const effortRes = await fixture(t, 'drift-effort').run();
  assert.equal(effortRes.errorCode, 'policy-mismatch');
  const defaultModelRes = await fixture(t, 'drift-default-model').run({ model: 'default', effort: '' });
  assert.equal(defaultModelRes.errorCode, 'agy-resume-model-mismatch');
});

test('ACP probe uses short negative cache TTL on transient failure', async t => {
  const { root, options } = fixture(t);
  const bin = join(root, 'agy-flaky'), flag = join(root, 'attempt');
  writeFileSync(flag, '0');
  writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('1.6.0'); process.exit(0); }
const n = Number(fs.readFileSync(${JSON.stringify(flag)}, 'utf8')) + 1;
fs.writeFileSync(${JSON.stringify(flag)}, String(n));
if (n === 1) process.exit(1);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  console.log(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result: ${JSON.stringify(hello)} }));
});`, { mode: 0o700 });
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const backend = createAgyBackend({ ...options, agyBin: bin });
  const first = await backend.probe();
  assert.equal(first.acp.available, false);
  const cachedFail = await backend.probe();
  assert.equal(cachedFail.acp.available, false);
  assert.equal(readFileSync(flag, 'utf8'), '1');
  now += 31_000;
  const recovered = await backend.probe();
  assert.equal(recovered.acp.available, true);
  assert.equal(readFileSync(flag, 'utf8'), '2');
});

test('executeAcp terminates real child process group on guard failure', async t => {
  const { root, options, context } = fixture(t);
  let childPid = 0;
  const script = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: ${JSON.stringify(hello)} }));
  else if (m.method === 'session/new') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'A', configOptions: [{ id: 'model', currentValue: 'fake', options: [{ value: 'fake' }] }] } }));
  else if (m.method === 'session/prompt') {
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'A', update: { sessionUpdate: 'tool_call', toolCallId: '1', title: 'subagent_run' } } }));
  }
});
setInterval(() => {}, 10_000);
`;
  const backend = createAgyBackend({
    ...options,
    acpReplayFactory: () => {
      const child = spawn(process.execPath, ['-e', script], { cwd: root, detached: true, stdio: 'pipe' });
      childPid = child.pid;
      return child;
    }
  });
  const res = await backend.execute({ ...context, effort: '' });
  assert.equal(res.errorCode, 'recursion-guard');
  assert.ok(childPid > 0);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
});

test('agy ACP opts into memory isolation per run', async t => {
  for (const memoryIsolated of [true, false]) {
    const f = fixture(t);
    await f.run({ startFingerprint: { transport: 'acp', memoryIsolated } });
    assert.equal(f.env().AGY_DISABLE_MEMORY, memoryIsolated ? '1' : undefined);
  }
});
