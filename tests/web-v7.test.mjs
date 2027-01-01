import { localTransport } from './m3-local-transport.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { UiPushHub } from '../src/ui/shared/push-hub.mjs';

test('first SSE ready does not invalidate initial detail calls, next ready revalidates',()=>{
  let calls=0,resets=0;
  const hub=new UiPushHub({refreshSessions:async()=>calls++,reconnect:()=>resets++,handlePush:()=>{}});
  hub.ready();
  assert.equal(calls,1);assert.equal(resets,0);
  hub.disconnected();hub.ready();assert.equal(resets,1);hub.dispose();
});

test('web workbench uses v7 views on owner and proxy and requires authentication even for snapshots',async t=>{
  const {start,fetch}=localTransport(t);
  const dataDir=mkdtempSync(join(tmpdir(),'v7-'));
  const opts={allowTestPeers:true,dataDir,uiToken:'test-ui'};
  const d=new SubagentsDaemon(opts),s=new SubagentsDaemon(opts);
  t.after(async()=>{await s.stop();await d.stop();rmSync(dataDir,{force:true,recursive:true});});
  for(const proc of [d,s]){
    await start(proc);
    const base='http://127.0.0.1:'+proc.boundPort;
    const request=token=>fetch(base+'/api/rpc',{method:'POST',headers:{'Content-Type':'application/json','X-Sidecar-Token':token},body:JSON.stringify({method:'sessions.list'})});
    assert.equal((await request('wrong')).status,401);
    assert.deepEqual((await (await request('test-ui')).json()).sessions,[]);
    for(const route of ['/','/console','/embed']){
      const html=await (await fetch(base+route)).text();
      assert.match(html,/data-agysub-root="web"/);
      if(route!=='/')assert.doesNotMatch(html,/preload.js/);
    }
  }
  for(const file of ['web/main','shared/api','shared/safe-markdown','shared/status-meta']){
    const src=readFileSync(new URL('../src/ui/'+file+'.mjs',import.meta.url),'utf8');
    assert.doesNotMatch(src,/innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML/);
  }
});

import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';

test('MCP panel resources share product scope and cannot reach admin RPC, settings or credentials',async t=>{
  const peer={hostKind:'claude',ownerKey:'claude'};
  const db={call:async(name,p)=>name==='ownsTargets'&&p.ownerKey==='claude'&&(p.sessionId==='mine'||p.runIds[0]==='saved')};
  const srv=createMcpProxyServer({call:(method,args)=>scopeMcpRequest(db,peer,method,args,'conn')});
  const client=new Client({name:'panel-test',version:'1'});
  const [a,b]=InMemoryTransport.createLinkedPair();
  await srv.connect(a);await client.connect(b);
  t.after(async()=>{await client.close();await srv.close();});
  const {tools}=await client.listTools();
  assert.equal(tools.length,6);
  const uri=tools.find(t=>t.name==='subagent_list')._meta.ui.resourceUri;
  const html=(await client.readResource({uri})).contents[0];
  assert.equal(html.mimeType,'text/html;profile=mcp-app');
  assert.match(html.text,/agy-view/);
  assert.doesNotMatch(html.text,/console-exchange|X-Sidecar-Token|\/api\/rpc|\/preload.js|<script src=/i);
  const read=async(method,params={})=>{
    const query=Buffer.from(JSON.stringify({method,params})).toString('base64url');
    return JSON.parse((await client.readResource({uri:'agy-view://local/'+query})).contents[0].text);
  };
  assert.equal((await read('sessions.list',{ownerKey:'codex'})).params.ownerKey,'claude');
  assert.equal((await read('runs.events',{runId:'saved'})).params.runId,'saved');
  for(const method of ['sessions.detail','runs.events','runs.prompt','worktree.inspect','runs.queue.get',
    'settings.get','settings.save','worktree.apply','runs.abort','ui.rpc','daemon.drain','host.register']){
    await assert.rejects(read(method,{sessionId:'other',runId:'other'}),/unavailable to this host/);
  }
});

test('panel settings projection contains only display fields, no raw configuration or diagnostic output',async()=>{
  const {panelPreferences}=await import('../src/core/host-scope.mjs');
  const {createDefaultSettings}=await import('../src/shared/profiles.mjs');
  const settings=createDefaultSettings();
  settings.global.internal='CANARY';
  settings.platforms.codex.allowedMcpServers=['CANARY'];
  settings.worktree={copyDependencies:['CANARY']};
  const prefs=panelPreferences(settings,'claude',{claude:{available:true,error:'CANARY'},codex:{available:false,version:'CANARY'}});
  assert.deepEqual(Object.keys(prefs).sort(),['global','hostKind','platforms','settingsVersion']);
  assert.equal(prefs.hostKind,'claude');
  assert.equal(prefs.platforms.claude.available,true);
  assert.equal(prefs.platforms.codex.available,false);
  assert.equal(prefs.platforms.agy.available,null);
  assert.equal(Object.keys(prefs.platforms).length,4);
  assert.doesNotMatch(JSON.stringify(prefs),/CANARY|worktree|mcpServers|ticket|token/i);
  const clean=await scopeMcpRequest({}, {hostKind:'claude',ownerKey:'claude'},'panel.read',
    {method:'panel.preferences',params:{ownerKey:'codex',admin:true,force:true}},'test');
  assert.deepEqual(clean,{method:'panel.preferences',params:{}});
});

test('native folder chooser is restricted to a local console session and serialized; cancel returns empty',async t=>{
  const {start,fetch}=localTransport(t);
  const dataDir=mkdtempSync(join(tmpdir(),'picker-'));
  const d=new SubagentsDaemon({dataDir,allowTestPeers:true,standalone:true,uiToken:'sidecar'});
  t.after(async()=>{await d.stop();rmSync(dataDir,{recursive:true,force:true});});
  await start(d);
  let finish,started;
  const opened=new Promise(resolve=>{started=resolve;});
  d._pickDirectory=()=>new Promise(resolve=>{finish=resolve;started();});
  const base='http://127.0.0.1:'+d.boundPort;
  const request=(token,origin=base)=>fetch(base+'/api/pick-directory',{method:'POST',headers:{origin,'X-Sidecar-Token':token}});
  assert.equal((await request('wrong')).status,401);
  assert.equal((await request('sidecar')).status,403);
  const ticket=new URLSearchParams(new URL(d._issueConsoleTicket({}).url).hash.slice(1)).get('ticket');
  const {token}=d._exchangeConsoleTicket(ticket);
  assert.equal((await request(token,'null')).status,403);
  await assert.rejects(scopeMcpRequest(d.db,{hostKind:'codex',ownerKey:'codex'},'panel.read',{method:'pick-directory'},'local'));
  const first=request(token);
  await opened;
  assert.equal((await request(token)).status,409);
  finish('/Users/test/中文 文件夹');
  assert.deepEqual(await (await first).json(),{path:'/Users/test/中文 文件夹'});
  d._pickDirectory=async()=>'';
  assert.deepEqual(await (await request(token)).json(),{path:''});
});
