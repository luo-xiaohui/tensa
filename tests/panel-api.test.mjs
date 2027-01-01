import test from 'node:test';
import assert from 'node:assert/strict';
import {applyTheme,capabilities,createPanelCall,panelDisplay,panelFailure} from '../src/ui/web/panel-api.mjs';

test('panel uses host theme and only offers supported operations',async()=>{
  const root={style:{},dataset:{}};
  applyTheme(root,{theme:'dark'});
  applyTheme(root,{theme:'unknown'});
  assert.equal(root.style.colorScheme,'dark');
  assert.equal(root.dataset.theme,'dark');
  applyTheme(root,{theme:'light'});
  assert.equal(root.style.colorScheme,'light');
  assert.equal(root.dataset.theme,'light');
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

test('panel queues and takes back follow-ups through the public tool, and tells the daemon what the host allows',async()=>{
  const calls=[],caps={serverResources:{}};
  const app={getHostCapabilities:()=>caps,getHostContext:()=>({availableDisplayModes:['fullscreen']}),
    callServerTool:async request=>{calls.push(request);
      return {content:[{type:'text',text:request.arguments.operation==='enqueue'
        ?'{"sessionId":"s","queued":{"item":{"itemId":"q1","revision":"v1"},"deduplicated":false}}':'{"sessionId":"s","cancelled":true,"remainingCount":0}'}]};},
    readServerResource:async({uri})=>{calls.push(JSON.parse(Buffer.from(uri.split('/').pop(),'base64url')));return {contents:[{text:'{}'}]};}};
  const call=createPanelCall(app);
  await assert.rejects(call('runs.enqueue',{sessionId:'s',prompt:'x'}),/本机工作台/);
  await call('panel.preferences',{});
  caps.serverTools={};
  await call('panel.preferences',{ready:true});
  const timed=calls.pop();
  assert.ok(Number.isSafeInteger(timed.params.host.readyMs));
  assert.equal(timed.params.host.write,true);
  const reply=await call('runs.enqueue',{sessionId:'s',prompt:'next',commandId:'c1',notifyOnComplete:false});
  assert.deepEqual(reply.queued,{itemId:'q1',revision:'v1'});
  assert.equal((await call('runs.queue.cancel',{sessionId:'s',itemId:'q1',expectedRevision:'v1'})).cancelled,true);
  await call('runs.queue.retry',{sessionId:'s',itemId:'q1',expectedRevision:'v1'});
  await assert.rejects(call('runs.queue.update',{}),/本机工作台/);
  assert.deepEqual(calls,[
    {method:'panel.preferences',params:{host:{write:false,fullscreen:true}}},
    {name:'subagent_run',arguments:{operation:'enqueue',sessionId:'s',prompt:'next',idempotencyKey:'c1',notifyOnComplete:false}},
    {name:'subagent_run',arguments:{operation:'enqueue_cancel',sessionId:'s',queueItemId:'q1',expectedRevision:'v1'}},
    {name:'subagent_run',arguments:{operation:'enqueue_resume',sessionId:'s',queueItemId:'q1',expectedRevision:'v1'}}
  ]);
});

test('stopping from the panel holds the queue, and still stops behind an older tool server',async()=>{
  const old='MCP error -32602: Input validation error: Unrecognized key: "pauseQueue"';
  const ok={content:[{type:'text',text:'{"runId":"r","status":"interrupted"}'}]};
  for(const [reply,sent] of [
    [()=>ok,[true]],
    [a=>a.pauseQueue?{isError:true,content:[{type:'text',text:old}]}:ok,[true,undefined]],
    [a=>{if(a.pauseQueue)throw Error(old);return ok;},[true,undefined]]
  ]){
    const seen=[];
    const call=createPanelCall({getHostCapabilities:()=>({serverResources:{},serverTools:{}}),getHostContext:()=>({}),
      callServerTool:async({name,arguments:a})=>{assert.equal(name,'subagent_abort');seen.push(a.pauseQueue);return reply(a);}});
    assert.equal((await call('runs.abort',{runId:'r'})).status,'interrupted');
    assert.deepEqual(seen,sent);
  }
  let tries=0;
  const call=createPanelCall({getHostCapabilities:()=>({serverResources:{},serverTools:{}}),getHostContext:()=>({}),
    callServerTool:async()=>{tries++;throw Error('connection lost');}});
  await assert.rejects(call('runs.abort',{runId:'r'}),/连接已断开.*未自动重发/);
  assert.equal(tries,1,'only a refusal is sent again');
});

test('a panel that opens needs one round trip: the first list comes with the preferences',async()=>{
  const seen=[];let release;
  const app={getHostCapabilities:()=>({serverResources:{},serverTools:{}}),getHostContext:()=>({}),
    callServerTool:async()=>({content:[{type:'text',text:'{"runId":"r"}'}]}),
    readServerResource:async({uri})=>{
      const {method,params}=JSON.parse(Buffer.from(uri.split('/').pop(),'base64url'));
      seen.push([method,params]);
      if(method==='panel.preferences')return {contents:[{text:JSON.stringify({firstList:{conversationId:'c',sessions:[{sessionId:'one'}]}})}]};
      await new Promise(resolve=>{release=resolve;});
      return {contents:[{text:'{"sessions":[]}'}]};
    }};
  const call=createPanelCall(app),list=params=>call('sessions.list',{limit:80,overview:true,...params});
  await call('panel.preferences',{quick:true,start:true});
  assert.deepEqual([seen[0][1].quick,seen[0][1].start],[true,true]);
  assert.equal((await list({conversationId:'c'})).sessions[0].sessionId,'one');
  assert.equal(seen.length,1);
  // Another scope is a real question, asked once even when two parts of the page want it.
  const both=[list({conversationId:''}),list({conversationId:''})];
  await new Promise(setImmediate);
  release();
  const [a,b]=await Promise.all(both);
  assert.equal(a,b);
  assert.equal(seen.length,2);
  // After an action the list that came along is out of date.
  await call('runs.abort',{runId:'r'});
  const fresh=list({conversationId:'c'});
  await new Promise(setImmediate);
  release();
  assert.deepEqual((await fresh).sessions,[]);
});

test('without a known conversation the panel picks its own rows from the newest of all, and asks once for older ones',async()=>{
  const row=(sessionId,conversationId)=>({sessionId,conversationId});
  const run=async(firstList,conversationId)=>{
    const seen=[];
    const app={getHostCapabilities:()=>({serverResources:{}}),getHostContext:()=>({}),
      readServerResource:async({uri})=>{
        const {method}=JSON.parse(Buffer.from(uri.split('/').pop(),'base64url'));
        seen.push(method);
        return {contents:[{text:JSON.stringify(method==='panel.preferences'?{firstList}:{sessions:[row('all','c')]})}]};
      }};
    const call=createPanelCall(app),list=()=>call('sessions.list',{limit:80,overview:true,conversationId});
    void call('panel.preferences',{quick:true,start:true});
    const [a,b]=await Promise.all([list(),list()]);
    const asked=seen.length-1;
    await new Promise(resolve=>setTimeout(resolve,5));
    return {ids:a.sessions.map(s=>s.sessionId),same:b.sessions.length===a.sessions.length,partial:a.partial===true,asked,next:(await list()).sessions[0]?.sessionId};
  };
  const sessions=[row('mine','c'),row('other','d')];
  assert.deepEqual(await run({conversationId:'',sessions,nextCursor:null},'c'),{ids:['mine'],same:true,partial:false,asked:0,next:'mine'});
  assert.deepEqual(await run({conversationId:'',sessions,nextCursor:'1:x'},'c'),{ids:['mine'],same:true,partial:true,asked:0,next:'all'});
  assert.deepEqual((await run({conversationId:'',sessions,nextCursor:'1:x'},'')).ids,['mine','other']);
  // Nothing of this conversation among the newest: an empty list would be a lie.
  assert.deepEqual(await run({conversationId:'',sessions,nextCursor:'1:x'},'old'),{ids:['all'],same:true,partial:false,asked:1,next:'all'});
});

test('the list of the first read outlasts the wait for the conversation, but is used only once after it',async t=>{
  let now=Date.now(),asked=0;
  t.mock.method(Date,'now',()=>now);
  const call=createPanelCall({getHostCapabilities:()=>({serverResources:{}}),getHostContext:()=>({}),
    readServerResource:async({uri})=>{
      const {method}=JSON.parse(Buffer.from(uri.split('/').pop(),'base64url'));
      if(method==='sessions.list')asked+=1;
      return {contents:[{text:JSON.stringify(method==='panel.preferences'?{firstList:{conversationId:'',sessions:[]}}:{sessions:[]})}]};
    }});
  const list=()=>call('sessions.list',{limit:80,overview:true,conversationId:''});
  await call('panel.preferences',{quick:true,start:true});
  now+=1600;
  await list();
  assert.equal(asked,0);
  now+=100;
  await list();
  assert.equal(asked,1);
});

test('a list asked for while the first read is under way comes with it, and a failed first read does not block it',async()=>{
  const seen=[];
  let answer;
  const app={getHostCapabilities:()=>({serverResources:{}}),getHostContext:()=>({}),
    readServerResource:async({uri})=>{
      const {method}=JSON.parse(Buffer.from(uri.split('/').pop(),'base64url'));
      seen.push(method);
      if(method==='panel.preferences')return await new Promise((resolve,reject)=>{answer={resolve:value=>resolve({contents:[{text:JSON.stringify(value)}]}),reject};});
      return {contents:[{text:JSON.stringify({sessions:[{sessionId:'asked'}],served:{at:Date.now(),ms:3}})}]};
    }};
  const open=()=>{const call=createPanelCall(app);
    return [call('panel.preferences',{quick:true,start:true}).catch(()=>{}),call('sessions.list',{limit:80,overview:true,conversationId:'c'})];};
  let [,list]=open();
  await new Promise(setImmediate);
  assert.deepEqual(seen,['panel.preferences'],'no second request');
  answer.resolve({firstList:{conversationId:'c',sessions:[{sessionId:'along'}]}});
  assert.equal((await list).sessions[0].sessionId,'along');
  assert.deepEqual(seen,['panel.preferences']);
  // Without a list for this conversation, or without an answer, it is asked for after all.
  [,list]=open();
  await new Promise(setImmediate);
  answer.resolve({firstList:{conversationId:'other',sessions:[]}});
  assert.equal((await list).sessions[0].sessionId,'asked');
  [,list]=open();
  await new Promise(setImmediate);
  answer.reject(Error('lost'));
  assert.equal((await list).sessions[0].sessionId,'asked');
});

test('unavailableTool immediately prunes dedicated capabilities and notifies once without looping', async () => {
  let changes = 0;
  let statusReads = 0;
  const app = {
    getHostCapabilities: () => ({ serverResources: {}, serverTools: {} }),
    getHostContext: () => ({}),
    readServerResource: async ({ uri }) => {
      const { method } = JSON.parse(Buffer.from(uri.split('/').pop(), 'base64url'));
      if (method === 'panel.status') {
        statusReads++;
        return { contents: [{ text: JSON.stringify({ panelAction: true, supportedMethods: ['sessions.archive', 'runs.steer', 'backend.refreshQuota'] }) }] };
      }
      return { contents: [{ text: '{}' }] };
    },
    callServerTool: async ({ name }) => {
      assert.equal(name, 'panel_action');
      return { isError: true, content: [{ type: 'text', text: 'Unknown tool: panel_action' }] };
    }
  };
  let refreshedStatus = null;
  const call = createPanelCall(app, {
    onCapabilitiesChanged() {
      changes++;
      void call('status.get').then(s => { refreshedStatus = s; });
    }
  });
  const initial = await call('status.get');
  assert.equal(initial.panelAction, true);
  assert.ok(initial.supportedMethods.includes('sessions.archive'));
  assert.ok(initial.supportedMethods.includes('runs.queue.promote'));

  await assert.rejects(call('sessions.archive', { sessionId: 's1', archived: true }), /本机工作台/);
  await new Promise(setImmediate);
  assert.equal(changes, 1, 'onCapabilitiesChanged fires once on degradation');
  assert.equal(statusReads, 2, 'status.get refreshes immediately without looping');
  assert.equal(refreshedStatus?.panelAction, false);
  assert.ok(!refreshedStatus?.supportedMethods.includes('sessions.archive'));
  assert.ok(!refreshedStatus?.supportedMethods.includes('runs.queue.promote'));
  assert.ok(refreshedStatus?.supportedMethods.includes('runs.steer'), 'follow-up tool fallback stays supported');

  // Subsequent call to a pruned dedicated method rejects locally without calling server tool or looping
  await assert.rejects(call('backend.refreshQuota', { backend: 'codex' }), /本机工作台/);
  assert.equal(changes, 1);
  assert.equal(statusReads, 2);
});
