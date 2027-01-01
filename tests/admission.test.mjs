import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Admission } from '../src/core/admission.mjs';
import { customClaudeServers } from '../src/backends/claude/index.mjs';
import { discoverCodexMcpNames } from '../src/backends/codex/index.mjs';
import { DaemonUdsClient } from '../src/shared/service-client.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';

test('per-product rolling budgets, duplicate expiry and global pending cap',()=>{
  const a=new Admission(), p={ownerKey:'codex',cwd:'/foo',prompt:'ping'};
  for(let i=0;i<3;i++) a.reserve('run',p,0,0)();
  assert.throws(()=>a.reserve('run',p,0,1),{code:'duplicate-dispatch',retryAfterMs:9999});
  a.reserve('run',{...p,ownerKey:'claude'},0,1)();
  a.reserve('run',p,0,10000)();
  for(let i=0;i<26;i++) a.reserve('run',{...p,prompt:String(i)},0,11000)();
  assert.throws(()=>a.reserve('fork',p,0,12000),{code:'host-rate-limit',retryAfterMs:48000});
  const done=a.reserve('run',p,47,60000);
  assert.throws(()=>a.reserve('run',p,47,60001),{code:'queue-full'});
  done();done();
  assert.equal(a.pending,0);
});
test('durable idempotency lookup precedes rate checks and queue reservation',async()=>{
  const calls=[];
  const fake={idempotentRequests:new Map(),db:{call:async name=>{
    calls.push(name);
    if(name==='getIdempotencyKey')return {response:{runId:'saved'}};
    if(name==='getRun')return {runId:'saved',status:'running',turn:1,permission:'read-only'};
    assert.fail('unexpected db call: '+name);
  }}};
  assert.equal((await Orchestrator.prototype._idempotent.call(fake,'run',{idempotencyKey:'x'},assert.fail)).runId,'saved');
  assert.equal(calls[0],'getIdempotencyKey');
});
test('disconnected client retries queries and keyed dispatch but never ambiguous writes',async()=>{
  for(const [method,p,replay] of [['subagent_run',{},false],['subagent_abort',{},false],['subagent_list',{},true],['subagent_run',{idempotencyKey:'x'},true]]){
    const c=new DaemonUdsClient();let calls=0;
    c._ensureConnected=async()=>({});
    c.request=async()=>{if(!calls++)throw Object.assign(new Error('lost'),{code:'connection-lost'});return 'ok';};
    if(replay)assert.equal(await c.call(method,p),'ok');
    else await assert.rejects(c.call(method,p),{code:'outcome-unknown'});
    assert.equal(calls,replay?2:1);
  }
});
test('Claude custom and Codex nested project configuration filter aliases of this plugin',t=>{
  const root=mkdtempSync(join(tmpdir(),'agy-profile-')), project=join(root,'p'), old=process.env.CODEX_HOME;
  process.env.CODEX_HOME=root;
  t.after(()=>{if(old)process.env.CODEX_HOME=old;else delete process.env.CODEX_HOME;rmSync(root,{recursive:true,force:true});});
  mkdirSync(join(project,'.codex'),{recursive:true});mkdirSync(join(project,'.git'));
  writeFileSync(join(root,'config.toml'),'[mcp_servers.aux]\ncommand="test"\n');
  writeFileSync(join(project,'.codex/config.toml'),'mcp_servers = { alias = { args = ["/plugins/agy-subagents/dist/mcp-server.mjs"] } }');
  assert.deepEqual([...discoverCodexMcpNames(join(project,'deep'))],[['aux',false],['alias',true]]);
  const path=join(root,'c.json');
  writeFileSync(path,JSON.stringify({mcpServers:{'agy-subagents':{},other:{},alias:{args:['/agy-subagents/dist/mcp-server.mjs']}}}));
  assert.deepEqual(customClaudeServers(project,path),{other:{}});
});

test('non-string prompts are rejected without taking a reservation', () => {
  const admission = new Admission();
  for (const prompt of [42, {}, ['text']]) {
    assert.throws(() => admission.reserve('run', { prompt }, 0), { code: 'invalid-prompt' });
  }
  assert.equal(admission.pending, 0);
  assert.equal(admission.history.size, 0);
});
