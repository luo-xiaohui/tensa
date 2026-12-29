import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { planFolderAccess } from '../src/backends/gemini-desktop/folder-access.mjs';

import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDataPaths } from '../src/shared/constants.mjs';
import { dispatchContext } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { gcExpiredTempImageViews } from '../src/backends/gemini-desktop/temp-image-view.mjs';
import { chooseVisionRoute } from '../src/backends/gemini-desktop/vision-folder.mjs';
import { relaySession } from '../src/backends/gemini-desktop/relay-session.mjs';

test('missing folderAccess defaults to off', () => {
  assert.equal(planFolderAccess({cwd:process.env.HOME}).mode, 'off');
});

test('native space writes lock synchronously, status remains available', async () => {
  const pending = Promise.withResolvers();
  const backend = createGeminiDesktopBackend({driver:{}, nativeDriver:{
    isolateSpace:()=>pending.promise,
    recallSpace:async()=>({ok:true,state:'shared-space'}),
    spaceStatus:async()=>({ok:true,state:'transitioning',busy:false})
  }});
  const operation = backend.isolateSpace();
  assert.equal(backend.hasPendingWork(),true);
  assert.equal((await backend.recallSpace()).code,'gemini-busy');
  assert.equal((await backend.spaceStatus()).busy,true);
  assert.equal(backend.authorizeFolder(process.env.HOME).code,'gemini-busy');
  pending.resolve({ok:true,state:'isolated-fullscreen',changed:true});
  assert.equal((await operation).changed,true);
  assert.equal(backend.hasPendingWork(),false);
  assert.equal((await backend.recallSpace()).busy,false);
});

test('an injected driver without space methods reports not-supported', async () => {
  const backend=createGeminiDesktopBackend({driver:{}});
  for (const op of ['spaceStatus','isolateSpace','recallSpace']) assert.equal((await backend[op]()).code,'not-supported');
});

const png = Buffer.from('89504e470d0a1a0a00000000','hex');
function fixture(t, { send, nativeDriver, isolate = false, driver = {}, budgetClock } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'b4-route-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const paths = getDataPaths(join(root,'data'));
  const registryDir = join(paths.geminiDir,'.temp-image-views');
  const shots = join(root,'shots'), relay = join(root,'relay');
  mkdirSync(shots);
  mkdirSync(relay,{mode:0o700});
  for (let i=0;i<10;i++) writeFileSync(join(shots,i+'.png'),Buffer.concat([png,Buffer.from([i])]));
  const calls = [];
  const driverSend = async args => {
    const turn = dirname(args.text.match(/\S+TASK\.md/)[0]);
    const brief = readFileSync(join(turn,'TASK.md'),'utf8');
    const mappings = brief.split('\n').filter(line=>line.startsWith('["') && line.includes('/private/tmp/tensa-view-')).map(line=>JSON.parse(line));
    const nonce = brief.match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
    const deliver = data => writeFileSync(join(turn,'outbox','DONE.json'),JSON.stringify({
      task_id:'gd',turn:1,handoff_nonce:nonce,...data
    }));
    const call = { args, turn, brief, mappings, deliver, nonce, verify:dispatchContext.getStore()?.verifyBeforeSend };
    calls.push(call);
    const receipt = await send?.(call,calls.length);
    return {ok:true,submitted:true,started:true,convId:'conv',...receipt};
  };
  const backend = createGeminiDesktopBackend({
    paths, budgetClock, thinkingReader:null, isScreenLocked:async()=>false, notify(){},
    submissionVerify:{liveVerifyMs:20,totalVerifyMs:60,axProbeTimeoutMs:25},
    driver:{ dispatchNewTask:driverSend, replyToConversation:driverSend, ...driver, ...nativeDriver },
    adminClient:{
      paths:{eventsJsonl:join(root,'events')},
      async issueRun(){return {run_token:'test-run-token',run_secret:'test-run-secret'};},
      async renewRun(){},
      async revokeRun(){return {state:isolate?'pending':'drained',still_alive:[],in_flight_calls:0};}
    },
    watchOutbox(){return Object.assign(new EventEmitter(),{close(){}});}
  });
  const run = (overrides={})=>backend.execute({
    sessionId:'gd',runId:'run',turn:1,prompt:'看图',permission:'read-only',model:'neon',effectiveCwd:root,
    settings:{platforms:{'gemini-desktop':{relayFolders:[relay],visionFolders:[shots]}}},
    images:['shots/'],registerAbortHandler(){},async onBackendSessionId(){},async onUsage(){},onEvent(){},onStatusLine(){},
    ...overrides
  });
  return {root, paths, shots, relay, registryDir, backend, calls, run};
}

test('default album maps only the current batch, keeps old pixels through submit, and redacts telemetry',async t=>{
  const {root, relay, calls, run} = fixture(t,{send({args,brief,mappings,verify,deliver},n){
    assert.deepEqual(args.images,[]);
    assert.ok(!args.visionFolder && !args.connectFolders);
    assert.doesNotMatch(args.text+brief,/随附.*原生图片|已补充原生图片|## Attached Images/);
    assert.match(brief,/自带看图工具/);
    assert.equal(mappings.length,n===1?8:2);
    assert.deepEqual(readdirSync(relay),[]);
    for (const [rel,path] of mappings) assert.deepEqual(readFileSync(path),readFileSync(join(root,rel)));
    verify();
    if(n===1){
      assert.match(brief,/还有分批图片/);
      deliver({status:'input_required',requested_images:['shots/8.png','shots/9.png'],result_markdown:'first'});
    } else {
      assert.notEqual(dirname(mappings[0][1]),dirname(calls[0].mappings[0][1]));
      assert.ok(existsSync(calls[0].mappings[0][1]));
      assert.doesNotMatch(brief,/还有分批图片/);
      deliver({status:'completed',result_markdown:'all'});
    }
  }});
  assert.equal((await run()).finalText,'all');
  for(const call of calls) for(const [,path] of call.mappings) assert.ok(!existsSync(path));
  const journal = readFileSync(join(calls[0].turn,'dispatch.json'),'utf8');
  assert.doesNotMatch(journal,/tensa-view-|test-run-token|test-run-secret/);
  const {metrics} = JSON.parse(journal);
  assert.equal(metrics.visionMode,'temp-view');
  assert.equal(metrics.tempViewBatches,2);
  assert.equal(metrics.tempViewBytes,130);
  assert.ok(metrics.tempViewPrepareMs>=0);
});

test('prepare failure precedes nonce and DONE rotation',async t=>{
  const {run,calls,registryDir}=fixture(t,{send({deliver},n){
    assert.equal(n,1);
    chmodSync(registryDir,0o755);
    deliver({status:'input_required',requested_images:['shots/8.png','shots/9.png'],result_markdown:'first'});
  }});
  try {
    const res=await run();
    assert.equal(res.errorCode,'image-temp-tampered');
    const {turn,nonce}=calls[0];
    assert.equal(JSON.parse(readFileSync(join(turn,'outbox','DONE.json'))).handoff_nonce,nonce);
    assert.ok(readFileSync(join(turn,'TASK.md'),'utf8').includes(nonce));
    assert.ok(!existsSync(join(turn,'DONE-1.json')));
  } finally {
    chmodSync(registryDir,0o700);
    gcExpiredTempImageViews({registryDir,maxAgeMs:0});
  }
});

test('before-send hook rejects changed mode, never resends via another transport',async t=>{
  const {run,calls}=fixture(t,{send({verify,mappings}){
    const path=mappings[0][1];
    chmodSync(path,0o644);
    try { verify(); } finally { chmodSync(path,0o600); }
  }});
  await assert.rejects(run(),{code:'image-temp-tampered',phase:'before-send',submitted:false,fallbackSafe:false});
  assert.equal(calls.length,1);
});

test('unknown submission in an isolated slot persists a full lease before cleanup',async t=>{
  const {run,calls,registryDir,backend}=fixture(t,{isolate:true,send(){
    throw Object.assign(Error('lost'),{submissionUnconfirmed:true});
  }});
  const started=Date.now();
  assert.equal((await run()).status,'cancel_unconfirmed');
  const r=JSON.parse(readFileSync(join(registryDir,readdirSync(registryDir)[0])));
  assert.ok(r.notBefore>=started+1800000);
  assert.equal((await backend.isolateSpace()).code,'gemini-busy');
  gcExpiredTempImageViews({registryDir,maxAgeMs:0});
  assert.ok(existsSync(calls[0].mappings[0][1]));
  assert.equal(gcExpiredTempImageViews({registryDir,now:r.notBefore+1,maxAgeMs:0}),1);
});

test('slot acquisition queues behind a space operation and blocks concurrent writes',async t=>{
  const gate=Promise.withResolvers();
  const {backend,run,calls}=fixture(t,{nativeDriver:{
    isolateSpace:()=>gate.promise,spaceStatus:async()=>({ok:true,state:'shared-space'})
  },async send({deliver}){
    assert.equal((await backend.spaceStatus()).busy,true);
    assert.equal((await backend.recallSpace()).code,'gemini-busy');
    deliver({status:'completed',result_markdown:'done'});
  }});
  const op=backend.isolateSpace();
  const result=run({images:[]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,0);
  gate.resolve({ok:true,state:'isolated-space'});
  assert.equal((await op).busy,true);
  assert.equal((await result).finalText,'done');
  assert.equal((await backend.spaceStatus()).busy,false);
});

test('folder authorization and unavailable helper both exclude native writes',async()=>{
  const waiting=Promise.withResolvers();
  let calls=0;
  const backend=createGeminiDesktopBackend({driver:{checkFolder:()=>waiting.promise,
    isNativeAvailable:()=>false,isolateSpace(){calls++;}}});
  const auth=backend.authorizeFolder(process.env.HOME);
  assert.equal((await backend.isolateSpace()).code,'gemini-busy');
  waiting.resolve({ok:true,authorized:true});
  assert.equal(auth.ok,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(backend.folderAuthorizationStatus().phase,'done');
  assert.equal((await backend.isolateSpace()).code,'not-supported');
  assert.equal(calls,0);
});

test('off and temp-view disallow relay acquisition even for configured folders', t=>{
  const {shots,relay,root}=fixture(t);
  const settings={folderAccess:'off',visionFolders:[shots],relayFolders:[relay]};
  assert.deepEqual(chooseVisionRoute({cwd:root,settings,permission:'workspace-write',prompt:'看图'}),{});
  for(const accessMode of ['off','temp-view']){
    const session=relaySession({permission:'read-only',allowRelay:true,accessMode,cwd:shots,
      settings:{...settings,folderAccess:'workspace'},stateDir:join(root,'locks'),runId:'one',notify:assert.fail});
    session.prepare([{}]);
    assert.equal(session.folder,'');
    assert.ok(!existsSync(join(root,'locks')));
  }
});

test('backend GC protects live sessions, upstream runs and expires unprotected orphans after one hour', async t=>{
  const {createTempImageView}=await import('../src/backends/gemini-desktop/temp-image-view.mjs');
  const {backend,registryDir,root,run}=fixture(t,{async send({deliver}){
    await backend.gcExpiredArtifacts({protectedRunIds:new Set(['caller'])});
    assert.equal(readdirSync(registryDir).length,2);
    deliver({status:'completed',result_markdown:'ok'});
  }});
  const original=Date.now();
  const clock=t.mock.method(Date,'now',()=>original-3600001);
  for (const [runId,sessionId] of [['old','gd'],['caller','two'],['third','three']]) {
    createTempImageView({runId,sessionId,turn:1,turnDir:root,registryDir});
  }
  clock.mock.restore();
  await backend.gcExpiredArtifacts({protectedSessionIds:new Set(['gd']),protectedRunIds:new Set(['caller'])});
  assert.equal(readdirSync(registryDir).length,2);
  assert.equal((await run({images:[]})).finalText,'ok');
  await backend.gcExpiredArtifacts();
  assert.deepEqual(readdirSync(registryDir),[]);
});

test('abort while waiting for space changes cancels the queued slot',async t=>{
  const gate=Promise.withResolvers();
  const {backend,run,calls}=fixture(t,{nativeDriver:{recallSpace:()=>gate.promise}});
  const op=backend.recallSpace();
  const abort=new AbortController();
  const task=run({images:[],signal:abort.signal,onStatusLine(_,phase){if(phase==='queued') abort.abort();}});
  await assert.rejects(task,{code:'aborted'});
  gate.resolve({ok:true,state:'shared-space'});
  assert.equal((await op).busy,false);
  assert.equal(calls.length,0);
});

for (const code of ['window-inventory-incomplete','gemini-space-window-unreachable']) {
  for (const at of [1,2]) test('album refuses inventory loss at sidebar read '+at+': '+code, async t=>{
    let reads=0;
    const files=['TASK.md','delivery.json','outbox/DONE.json','outbox/RESULT.md'];
    const read=turn=>files.map(name=>readFileSync(join(turn,name),'utf8').replaceAll('test-run-token','<redacted-after-completion>'));
    let before;
    const {run,calls,registryDir}=fixture(t,{
      driver:{async getSidebar(){
        if (++reads===at) throw Object.assign(Error(code),{code});
        return [{convId:'conv',status:'Ready'}];
      }},
      send({turn,deliver},n){
        if (n>1) { deliver({status:'completed',result_markdown:'unexpected'}); return; }
        writeFileSync(join(turn,'outbox','RESULT.md'),'first');
        deliver({status:'input_required',requested_images:['shots/8.png','shots/9.png']});
        before=read(turn);
      }
    });
    let restored = false;
    const r=await run({onStatusLine(_, phase) {
      if (phase !== 'input_required') return;
      const inventory = JSON.parse(readFileSync(join(registryDir,readdirSync(registryDir)[0])));
      assert.deepEqual(inventory.batches.map(b=>b.round),[0]);
      calls[0].verify();
      restored = true;
    }});
    assert.ok(restored);
    assert.equal(calls.length,1);
    assert.equal(reads,at);
    assert.deepEqual(read(calls[0].turn),before);
    assert.equal(r.errorCode,code);
    assert.equal(r.status,'input_required');
  });
}

for (const method of ['getSubmissionSnapshot', 'getSidebar']) {
  for (const throws of [false, true]) {
    test('pending identity stops album rebind on '+method+' '+(throws?'throw':'return'), async t => {
      const code = throws ? 'window-inventory-incomplete' : 'gemini-space-window-unreachable';
      const log = [];
      const native = createNativeDriver({
        cachedWindow:{pid:7,windowId:11,expectedStartUs:1234567},
        ensureIpPreflight:async()=>{}, withGuiLock:fn=>fn()
      }, {

        runHelper:async cmd=>{ log.push(cmd); return {ok:false,code}; }
      });
      let before;
      const read = turn => ['delivery.json','outbox/DONE.json','outbox/RESULT.md','TASK.md'].map(name =>
        readFileSync(join(turn,name),'utf8').replaceAll('test-run-token','<redacted-after-completion>'));
      const { calls, run } = fixture(t, {
        driver: {
          async [method](args) {
            const refusal = await native[method](args).catch(err=>err);
            if (throws) throw refusal;
            return refusal;
          },
          async replyToConversation() { log.push('send'); return {ok:false,code}; }
        },
        send({ turn, deliver }) {
          writeFileSync(join(turn,'outbox','RESULT.md'),'first eight');
          deliver({ status:'input_required', requested_images:['shots/8.png','shots/9.png'] });
          before = read(turn);
          return {identityPending:true,convId:''};
        }
      });
      const result = await run();
      assert.deepEqual(log,['snapshot']);
      assert.equal(result.errorCode,code);
      assert.equal(calls.length,1);
      assert.equal(result.status,'input_required');
      assert.match(result.finalText,/first eight/);
      assert.deepEqual(read(calls[0].turn),before);
      assert.ok(!existsSync(join(calls[0].turn,'DONE-1.json')));
    });
  }
}

test('final delivery survives a pending identity inventory refusal', async t => {
  let reads = 0;
  const { run } = fixture(t, {
    driver:{ async getSubmissionSnapshot() {
      reads++;
      return {ok:false,code:'window-inventory-incomplete'};
    }},
    send({deliver}) {
      deliver({status:'completed',result_markdown:'final result'});
      return {identityPending:true,convId:''};
    }
  });
  const result = await run({images:[]});
  assert.equal(reads,1);
  assert.equal(result.status,'completed');
  assert.equal(result.finalText,'final result');
});

test('step limit image refusal terminates the first automatic reply', { timeout: 5000 }, async t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1000000});
  let attempts=0;
  const started=Promise.withResolvers();
  const {run}=fixture(t,{
    budgetClock:{nowMono:()=>Date.now()},
    send(){started.resolve();},
    driver:{
      async getSidebar(){return [{convId:'conv',status:'Ready'}];},
      async inspectConversation(){return {ok:true,parsed:{stepLimitPaused:true}};},
      async replyToConversation(){
        attempts++;
        return {ok:false,submitted:false,code:'image-temp-tampered'};
      }
    }
  });
  const pending=run({images:['shots/0.png']});
  await started.promise;
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(45000);
  const result=await pending;
  assert.equal(result.errorCode,'image-temp-tampered');
  assert.equal(result.status,'failed');
  assert.equal(attempts,1);
});

test('an injected driver without a runtime receives per-turn launch guards before dispatch', async t => {
  const guards = { launcherAppPath: '/Applications/Custom Gemini.app', requireTunPrefix: '198.18.', timezoneFile: '/tmp/ai-tz' };
  const events = [];
  const { run } = fixture(t, {
    driver: { updateLaunchGuards(value) { events.push(value); } },
    send({ deliver }) {
      events.push('dispatch');
      deliver({ status: 'completed', result_markdown: 'done' });
    }
  });
  const result = await run({ images: [], settings: { platforms: { 'gemini-desktop': { launchGuards: guards } } } });
  assert.equal(result.finalText, 'done');
  assert.deepEqual(events, [{ ...guards, customLauncher: true }, 'dispatch']);
});
