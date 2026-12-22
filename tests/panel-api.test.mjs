import test from 'node:test';
import assert from 'node:assert/strict';
import {applyTheme,capabilities,createPanelCall,panelDisplay,panelFailure} from '../src/ui/web/panel-api.mjs';

test('panel uses host theme and only offers supported operations',async()=>{
  const root={style:{}};
  applyTheme(root,{theme:'dark'});
  applyTheme(root,{theme:'unknown'});
  assert.equal(root.style.colorScheme,'dark');
  applyTheme(root,{theme:'light'});
  assert.equal(root.style.colorScheme,'light');
  const caps={};
  const app={getHostCapabilities:()=>caps,getHostContext:()=>({availableDisplayModes:['inline']})};
  const call=createPanelCall(app);
  assert.deepEqual(capabilities(app),{read:false,write:false,fullscreen:false});
  await assert.rejects(call('sessions.list'),/本机工作台/);
  caps.serverResources={};
  await assert.rejects(call('runs.start',{}),/本机工作台/);
  await assert.rejects(call('sessions.archive',{}),/本机工作台/);
  await assert.rejects(call('settings.save',{}),/本机工作台/);
  await assert.rejects(call('runs.events',{runId:'a'.repeat(6500)}),/查询过长/);
  app.readServerResource=async ({uri})=>{
    assert.ok(uri.startsWith('agy-view://local/'));
    const body=JSON.parse(Buffer.from(uri.split('/').pop(),'base64url'));
    assert.deepEqual(body,{method:'sessions.detail',params:{sessionId:'会话a'}});
    return {contents:[{text:'{"runs":[]}'}]};
  };
  assert.deepEqual(await call('sessions.detail',{sessionId:'会话a'}),{runs:[]});
});

test('panel delegates actions exactly once, preserves host denials, never replays an unknown write',async()=>{
  const calls=[];
  const app={getHostCapabilities:()=>({serverTools:{},serverResources:{}}),
    getHostContext:()=>({availableDisplayModes:['inline','fullscreen']}),
    callServerTool:async request=>{
      calls.push(request);
      return {content:[{type:'text',text:'{"sessionId":"s","runId":"r"}'}]};
    }};
  const call=createPanelCall(app);
  assert.equal(capabilities(app).fullscreen,true);
  await call('runs.start',{sessionId:'s',prompt:'test',idempotencyKey:'k'});
  await call('runs.fork',{sessionId:'s',prompt:'fork'});
  assert.deepEqual(calls,[
    {name:'subagent_run',arguments:{sessionId:'s',prompt:'test',idempotencyKey:'k',waitMs:0}},
    {name:'subagent_fork',arguments:{sessionId:'s',prompt:'fork'}}
  ]);
  app.callServerTool=async request=>{
    calls.push(request);
    return {isError:true,content:[{type:'text',text:'{"code":"limited","error":"busy","retryAfterMs":100}'}]};
  };
  await assert.rejects(call('runs.abort',{runId:'r'}),{code:'limited',retryAfterMs:100});
  app.callServerTool=async request=>{calls.push(request);return {content:[]};};
  await assert.rejects(call('runs.start',{prompt:'test'}),{code:'outcome-unknown'});
  assert.equal(calls.length,4);
});

test('panel follows host display changes, including a newer notification arriving before the reply',async()=>{
  let reply,view;
  const modes=[];
  const display=panelDisplay({
    getHostContext:()=>({displayMode:'fullscreen',availableDisplayModes:['inline','fullscreen']}),
    requestDisplayMode:({mode})=>new Promise(resolve=>{modes.push(mode);reply=()=>resolve({mode});})
  },next=>{view=next;});
  assert.deepEqual(view,{expanded:true,fullscreen:true});
  display.update({displayMode:'inline'});
  const pending=display.toggle();
  display.update({displayMode:'inline'});
  reply();
  await pending;
  assert.equal(view.expanded,false);
  const again=display.toggle();
  display.update({theme:'dark'});
  reply();
  await again;
  assert.equal(view.expanded,true);
  const collapse=display.toggle();
  reply();
  await collapse;
  assert.equal(view.expanded,false);
  assert.deepEqual(modes,['fullscreen','fullscreen','inline']);
  display.update({availableDisplayModes:['inline']});
  await assert.rejects(display.toggle(),/不支持/);
});

test('panel separates host resource denials, auth 401, transport errors and malformed responses',()=>{
  for(const error of [{status:401}, Error('HTTP 401'), Error('unauthorized'), {code:'unauthorized'}])
    assert.equal(panelFailure(error),'unauthorized');
  for(const error of [{code:'host-scope-denied'}, Error('MCP error -32000: host-scope-denied'),
    Error('Session or run is unavailable to this host.'), {data:{code:'host-scope-denied'}},Error('HTTP 403'),{status:403}])
    assert.equal(panelFailure(error),'denied');
  for(const error of [Error('Connection closed'),Error('请求超时: sessions.list'),{code:-32001}])
    assert.equal(panelFailure(error),'reconnecting');
  assert.equal(panelFailure(new SyntaxError('unexpected token')),'read_error');
});

test('settings opener uses only the fixed loopback landing page and respects host refusal',async()=>{
  const {requestLocalSettings,settingsDestination}=await import('../src/ui/web/panel-api.mjs');
  const calls=[];
  const app={getHostCapabilities:()=>({openLinks:{}}),openLink:async args=>{calls.push(args);return {isError:true};}};
  for(const port of [0,65536,'1234','1234/path',null,1.5,NaN,'443@other.invalid']){
    assert.equal(settingsDestination(port),null);
    assert.equal(await requestLocalSettings(app,port),false);
  }
  assert.equal(await requestLocalSettings(app,54321),false);
  assert.deepEqual(calls,[{url:'http://127.0.0.1:54321/console?tab=settings'}]);
  app.getHostCapabilities=()=>({});
  assert.equal(await requestLocalSettings(app,54321),false);
  assert.equal(calls.length,1);
});
