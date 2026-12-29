import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';

test('native: abort while another operation owns the GUI never enters desktop operations', async () => {
  let touched = 0;
  const touch = async () => { touched++; throw Error('unexpected desktop access'); };
  const runtime = new DesktopRuntime({ checkPreflight: touch });
  const driver = createNativeDriver(runtime, {runHelper:touch});
  const start = Promise.withResolvers(), end = Promise.withResolvers();
  const owner = runtime.withGuiLock(async () => { start.resolve(); await end.promise; });
  await start.promise;
  const controller = new AbortController();
  const args = {convId:'only-test', text:'unused', shortTag:'test', taskRoot:'/not-a-real-task', signal:controller.signal};
  const calls = ['dispatchNewTask','replyToConversation','getSidebar','inspectConversation','stopConversation'];
  const settled = Promise.allSettled(calls.map(name=>driver[name](args)));
  let tail = 0;
  const next = runtime.withGuiLock(() => {tail++});
  controller.abort();
  try {
    const outcome = await Promise.race([settled, new Promise(resolve=>setTimeout(resolve,300,'timeout').unref())]);
    assert.notEqual(outcome,'timeout','all waiting operations should abort before the owner finishes');
    for (const [index,r] of outcome.entries()) {
      assert.equal(r.status, 'rejected', calls[index]);
      assert.equal(r.reason?.code, 'ABORT_ERR', calls[index]);
    }
    assert.equal(tail,0);
    assert.equal(getEventListeners(controller.signal,'abort').length,0);
  } finally {
    end.resolve();
    await Promise.all([owner,settled,next]);
  }
  assert.equal(tail,1);
  assert.equal(touched,0);
});

for (const method of ['dispatchNewTask','replyToConversation']) {
  test(method + ': cancellation concurrent with a successful pre-send read must prevent native Send', async () => {
    const controller = new AbortController();
    const runtime = new DesktopRuntime({checkPreflight:async()=>({checkedAt:Date.now()})});
    const preReadCmd = method === 'dispatchNewTask' ? 'snapshot' : 'discover';
    if (method === 'dispatchNewTask') runtime.cachedWindow = {pid:111,windowId:2};
    const calls = [];
    const driver = createNativeDriver(runtime, {runHelper:async cmd=>{
      calls.push(cmd);
      if (cmd !== preReadCmd) throw Error('must not launch Send');
      controller.abort();
      if (cmd === 'discover') {
        return {ok:true,candidates:[{pid:111,windowId:2,title:'Gemini — Task',width:800,height:600,hasComposer:true,hasSidebar:true}]};
      }
      return {ok:true,md:'',complete:true,draftLength:0,attachments:0,selectedConvId:'test'};
    }});
    await assert.rejects(driver[method]({convId:'test',text:'unused',signal:controller.signal}),{code:'ABORT_ERR'});
    assert.deepEqual(calls,[preReadCmd]);
  });
}

test('mandatory relay cannot degrade to a plain text task or an attachment', async () => {
  const runtime = new DesktopRuntime();
  let touched = 0;
  runtime.withGuiLock = async () => { touched++; throw Error('unexpected lock'); };
  const driver = createNativeDriver(runtime, {runHelper:async () => { touched++; assert.fail(); }});
  for (const props of [{},{visionFolder:'   '},{visionFolder:'/test',images:[{relPath:'test.png'}]}]) {
    const args = {convId:'test',text:'unused',requireVisionFolder:true,...props};
    await assert.rejects(driver.dispatchNewTask(args),{code:'vision-unconfirmed'});
    const result = await driver.replyToConversation(args);
    assert.equal(result.code,'vision-unconfirmed');
    assert.equal(result.ok,false);
  }
  assert.equal(touched,0);
});

test('lost inspect response after selection never navigates twice', async () => {
  const rt = new DesktopRuntime();
  rt.cachedWindow = {pid:11,windowId:23};
  let calls = 0;
  const driver = createNativeDriver(rt, {runHelper:async (cmd,args) => {
    calls++;
    assert.equal(cmd,'inspect');
    assert.equal(args.windowId,23);
    throw Object.assign(Error('lost'), {code:'window-lost', uiMutated:true, navigationAttempted:true});
  }});
  const r = await driver.inspectConversation({convId:'target'});
  assert.equal(r.ok,false);
  assert.equal(r.navigationAttempted,true);
  assert.equal(r.fallbackSafe,false);
  assert.equal(calls,1);
});
