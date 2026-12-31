import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

test('panel → MCP Apps → authenticated daemon handler → temporary database isolates two products',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'c1-'));
  const paths=getDataPaths(dir);
  const db=new DbClient({dbPath:paths.stateDb,backupsDir:paths.backupsDir,workerPath:new URL('../src/db/worker.mjs',import.meta.url)});
  await db.start();
  const settingsStore=new SettingsStore(paths.settingsJson);
  const orch=new Orchestrator({db,paths,settingsStore,eventBus:new EventBus(db),backends:{}});
  t.after(async()=>{await orch.shutdown();await db.close();rmSync(dir,{force:true,recursive:true});});
  const daemon=new SubagentsDaemon({dataDir:dir});
  Object.assign(daemon,{db,settingsStore,orchestrator:orch,uiRouter:new UiRpcRouter({orchestrator:orch,settingsStore})});
  const peer={hostKind:'codex',ownerKey:'codex'};
  const server=createMcpProxyServer({async call(method,params){
    let reply;
    await daemon._processUdsMessage({id:1,method,params},{
      isAuthenticated:()=>true,getRole:()=>'mcp',getPeer:()=>peer,socket:{destroyed:false},sendLine:r=>{reply=r;}
    });
    if(!reply.ok)throw Object.assign(Error(reply.error.message),reply.error);
    return reply.result;
  }},{enableMcpApp:true});
  const client=new Client({name:'panel-test',version:'1'},{capabilities:{extensions:{'io.modelcontextprotocol/ui':{}}}});
  const [a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(a);await client.connect(b);
  t.after(async()=>{await client.close();await server.close();});
  const call=createPanelCall({getHostCapabilities:()=>({serverResources:{},serverTools:{}}),getHostContext:()=>({}),
    readServerResource:p=>client.readResource(p),callServerTool:p=>client.callTool(p)});
  for(const ownerKey of ['claude','codex']){
    const sessionId='s_'+ownerKey,runId='r_'+ownerKey,cwd=join(dir,ownerKey);
    mkdirSync(cwd);
    await db.call('acceptRun',{session:{sessionId,ownerKey,backend:'codex',cwd,effectiveCwd:cwd,permission:'read-only'},
      run:{runId,permission:'read-only',promptSummary:'hello'}});
    await db.call('finalizeRun',{runId,sessionId,status:'completed'});
  }
  const status=await call('status.get');
  assert.ok(status.supportedMethods.includes('sessions.archive'));
  assert.deepEqual(status.refreshableBackends, ['codex']);
  const config=await call('settings.get');
  assert.equal(config.settings.hostKind,'codex');
  assert.ok(config.modelCatalog.codex.length);
  assert.ok(!config.status.logPath);
  assert.deepEqual((await call('workspaces.recent')).workspaces.map(w=>w.label),['codex']);
  assert.ok((await call('templates.list')).templates.some(t=>t.id==='cross-review'));
  const usage=await call('usage.insights',{days:7,hostKind:'claude'});
  assert.match(JSON.stringify(usage),/s_codex/);
  assert.doesNotMatch(JSON.stringify(usage),/s_claude/);
  const summary=await call('sessions.handoffSummary',{sessionId:'s_codex',runId:'r_codex',mode:'handoff'});
  assert.ok(summary.summaryPrompt);
  assert.doesNotMatch(JSON.stringify(summary),new RegExp(dir));
  await assert.rejects(call('sessions.archive',{sessionId:'s_claude',archived:true}));
  const preview=await call('sessions.previewArchive');
  assert.equal(preview.eligibleCount,1);
  const result=await call('sessions.clearFinished',{expectedDigest:preview.digest});
  assert.deepEqual(result.clearedSessionIds,['s_codex']);
  await call('sessions.archive',{sessionId:'s_codex',archived:false});
  assert.equal((await db.call('getSession',{sessionId:'s_codex'})).status,'idle');
});
