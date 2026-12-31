import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';

const peer = {hostKind:'codex',ownerKey:'codex'};
const db = {call: async (name,p) => name === 'ownsTargets' && p.ownerKey === 'codex' &&
  p.sessionId === 's' && p.requireRunInSession && p.runIds.every(id => id === 'r')};
const action = {method:'quota.awaitSwitch',sessionId:'s',runId:'r'};
const scope = args => scopeMcpRequest(db, peer, 'panel.write', args, 'test');

test('only clients that hide app tools can call panel_action and its host context comes from extra', async t => {
  const apps={'io.modelcontextprotocol/ui':{}};
  // Claude Code and Codex hide app tools without declaring it, so their first version seen to do so counts.
  for (const [name,version,extensions,ui] of [['test','1',null,false],['test','1',apps,true],
    ['claude-code','2.1.357',null,false],['claude-code','2.1.358',null,true],['claude-code','2.2.0',null,true],['claude-code','x',null,false],
    ['codex-mcp-client','0.179.9',null,false],['codex-mcp-client','0.180.0-alpha.5.1',null,true],['constructor','9.9.9',null,false]]) {
    const seen=[];
    const server=createMcpProxyServer({call:async (method,args)=>{seen.push({method,args});return {ok:true};}}, {enableMcpApp:true});
    const client=new Client({name,version}, {capabilities:extensions?{extensions}:{}});
    const [a,b]=InMemoryTransport.createLinkedPair();
    await server.connect(a);await client.connect(b);
    t.after(async()=>{await client.close();await server.close();});
    const {tools}=await client.listTools();
    const visible=tools.filter(t=>!t._meta?.ui?.visibility);
    assert.equal(visible.length,6);
    assert.ok(visible.reduce((n,t)=>n+t.description.length,0)<=2600);
    assert.equal(tools.length,ui?7:6);
    const send=args=>client.callTool({name:'panel_action',arguments:args,_meta:{threadId:'thread-123'}});
    if(ui){
      assert.deepEqual(tools.find(t=>t.name==='panel_action')._meta.ui.visibility,['app']);
      assert.equal((await send({action:{...action,ownerKey:'claude'}})).isError,true);
      assert.ok(!(await send({action})).isError);
      assert.equal(seen[0].method,'panel.write');
      assert.equal(seen[0].args._hostContext.conversationId,'thread-123');
    } else assert.equal((await send({action})).isError,true);
    assert.equal(seen.length,Number(ui));
  }
});

test('panel.write enforces strict action fields and managed session/run pairing at daemon boundary',async()=>{
  for(const patch of [{runId:'other'},{sessionId:'native:codex:s'},{method:'settings.save'},{method:'ui.rpc'},
    ...['ownerKey','hostKind','_verifiedOwner','trustedUiWake','retryOfSessionId','allowCrossOwnerHandoff','_quotaRetry'].map(k=>({[k]:true}))]){
    await assert.rejects(scope({action:{...action,...patch}}),{code:'host-scope-denied'});
  }
  await assert.rejects(scope({action,ownerKey:'claude'}),{code:'host-scope-denied'});
  assert.equal((await scope({action})).ownerKey,'codex');
});
