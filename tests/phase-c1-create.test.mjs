import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';

const peer={hostKind:'claude',ownerKey:'claude'};
const read=(method,params)=>scopeMcpRequest({},peer,'panel.read',{method,params},'test');
test('only read template operations, host recent paths and git summary are exposed',async()=>{
  const spoof={hostKind:'codex',ownerKey:'codex',id:'cross-review',cwd:'/project'};
  assert.deepEqual((await read('templates.resolve',spoof)).params,{id:'cross-review',hostKind:'claude'});
  assert.deepEqual((await read('workspaces.gitStatus',spoof)).params,{cwd:'/project'});
  assert.equal((await read('workspaces.recent',spoof)).params.ownerKey,'claude');
  for (const method of ['templates.save','templates.remove','workspaces.pickDirectory']) await assert.rejects(read(method,spoof));
});
test('home submission uses the public fresh-run schema and retains checks and snapshot selection',async()=>{
  let sent;
  const call=createPanelCall({getHostContext:()=>({}),getHostCapabilities:()=>({serverTools:{},serverResources:{}}),
    callServerTool:async p=>{sent=p;return {content:[{type:'text',text:'{"runId":"r","sessionId":"s"}'}]};}});
  const args={cwd:'/project',prompt:'review',verifyCommands:[{argv:['node','--test']}],worktree:true,worktreeBase:'snapshot'};
  await call('runs.start',{...args,hostKind:'codex',conversationId:'spoof',instructions:'private',templateId:'cross-review'});
  assert.deepEqual(sent,{name:'subagent_run',arguments:{...args,template:'cross-review',waitMs:0}});
});
