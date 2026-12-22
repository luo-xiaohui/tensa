import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';

for (const route of ['native', 'cua']) {
  test(route + ': abort while another driver owns the GUI never enters desktop operations', async () => {
    let touched = 0;
    const touch = async () => { touched++; throw Error('unexpected desktop access'); };
    const cua = new CuaGeminiDriver({ checkPreflight: touch });
    cua._execScriptUnlocked = cua.findMainWindow = cua._runOnConversationUnlocked = touch;
    const driver = route === 'native' ? createNativeDriver(cua, {runHelper:touch}) : cua;
    const start = Promise.withResolvers(), end = Promise.withResolvers();
    const owner = cua.withGuiLock(async () => { start.resolve(); await end.promise; });
    await start.promise;
    const controller = new AbortController();
    const args = {convId:'only-test', text:'unused', shortTag:'test', taskRoot:'/not-a-real-task', signal:controller.signal};
    const calls = ['dispatchNewTask','replyToConversation','getSidebar','inspectConversation','stopConversation'];
    const settled = Promise.allSettled(calls.map(name=>driver[name](args)));
    let tail = 0;
    const next = cua.withGuiLock(() => {tail++});
    controller.abort();
    try {
      const outcome = await Promise.race([settled, new Promise(resolve=>setTimeout(resolve,300,'timeout').unref())]);
      assert.notEqual(outcome,'timeout','all waiting operations should abort before the owner finishes');
      for (const [index,r] of outcome.entries()) {
        // CUA stop uses the same structured error contract as non-cancellation failures.
        if (calls[index] === 'stopConversation' && r.status === 'fulfilled') {
          assert.equal(r.value.ok,false);
          assert.equal(r.value.code,'ABORT_ERR');
          continue;
        }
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
}

for (const method of ['dispatchNewTask','replyToConversation']) {
  test(method + ': cancellation concurrent with a successful pre-send read must prevent native Send', async () => {
    const controller = new AbortController();
    const cua = new CuaGeminiDriver({checkPreflight:async()=>({checkedAt:Date.now()})});
    const preReadCmd = method === 'dispatchNewTask' ? 'snapshot' : 'discover';
    if (method === 'dispatchNewTask') cua.cachedWindow = {pid:111,windowId:2};
    const calls = [];
    const driver = createNativeDriver(cua, {runHelper:async cmd=>{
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

test('mandatory relay cannot degrade to a plain text task or an attachment on either driver', async () => {
  const cua = new CuaGeminiDriver();
  let touched = 0;
  cua.withGuiLock = async () => { touched++; throw Error('unexpected lock'); };
  const native = createNativeDriver(cua,{runHelper:async()=>{ touched++; throw Error('unexpected helper'); }});
  for (const driver of [cua,native]) {
    for (const props of [{},{visionFolder:'   '},{visionFolder:'/test',images:[{relPath:'test.png'}]}]) {
      const args = {convId:'test',text:'unused',requireVisionFolder:true,...props};
      await assert.rejects(driver.dispatchNewTask(args),{code:'vision-unconfirmed'});
      const result = await driver.replyToConversation(args);
      assert.equal(result.code,'vision-unconfirmed');
      assert.equal(result.ok,false);
    }
  }
  assert.equal(touched,0);
});

test('lost inspect response after selection only re-reads the confirmed window without navigating again', async () => {
  for (const variant of ['same','changed','abort','no-id','truncated','missing','stop','unrelated','abort-read']) {
    const ac = new AbortController();
    const win = {pid:11,windowId:23};
    let reads = 0, scripts = 0;
    const driver = new CuaGeminiDriver({
      readSelectedConversation:async()=>null,
      readPinnedSnapshot:async (target,signal)=>{
        reads++;
        assert.deepEqual(target,win);
        assert.equal(signal,ac.signal);
        if(variant==='missing') throw Error('window unavailable');
        if(variant==='abort-read') ac.abort();
        return {ok:true,complete:true,truncated:variant==='truncated',md:'- [1] AXStaticText (Done)',
          selectedConvId:variant==='changed'?'other':variant==='no-id'?'':'target'};
      }
    });
    driver._ensureWindowUnlocked = async () => win;
    const lost = Object.assign(Error(variant==='unrelated'?'other failure':'cua run_script failed: click AX -25200'),
      {code:'cua-script-failed'});
    driver._execScriptUnlocked = async (js, options) => {
      scripts++;
      options.onWindowUsed(win);
      if(variant==='abort') ac.abort();
      throw lost;
    };
    const args = {convId:'target',signal:ac.signal};
    if(variant==='same') assert.equal((await driver.inspectConversation(args)).ok,true);
    else if(variant==='stop') assert.equal((await driver.stopConversation(args)).ok,false);
    else await assert.rejects(driver.inspectConversation(args),e=>e===lost);
    assert.equal(scripts,1,variant);
    assert.equal(reads,['stop','abort','unrelated'].includes(variant)?0:1,variant);
  }
});
