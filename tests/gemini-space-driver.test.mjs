import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDriver, createHybridDriver, isFallbackSafe } from '../src/backends/gemini-desktop/native-driver.mjs';
import { dispatchContext } from '../src/backends/gemini-desktop/desktop-runtime.mjs';

import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { sendWhenFree } from '../src/backends/gemini-desktop/busy-wait.mjs';

const target = { pid: 7, windowId: 11, expectedStartUs: 1234567 };
const candidate = { pid: 7, windowId: 11, startUs: 1234567, width: 900, height: 700, hasComposer: true };
const lost = { ok: false, code: 'gemini-space-window-unreachable', phase: 'before-send', uiMutated: false, fallbackSafe: true };
const ready = { ok: true, ready: true };
const snap = { ok: true, md: '', draftLength: 0, attachments: 0 };

function fixture(helper, session = ready) {
  const log = [];
  const forbidden = () => { log.push('forbidden'); throw Error('unexpected fallback, launch or recovery'); };
  const runtime = {
    cachedWindow: null, autoLaunch: true,
    withGuiLock: async fn => { log.push('lock'); return fn(); },
    ensureIpPreflight: async () => {},
    findMainWindow: forbidden, _confirmPersistentDeadlockAsync: forbidden, _recoverDeadlockedGemini: forbidden,
    getSidebar: forbidden, getSidebarEvidence: forbidden, dispatchNewTask: forbidden, inspectConversation: forbidden,
    replyToConversation: forbidden, stopConversation: forbidden
  };
  const native = createNativeDriver(runtime, {
    launchApp: forbidden,
    checkSessionState: async () => { log.push('gate'); return session; },
    runHelper: async (cmd, args, options) => {
      log.push(cmd);
      return helper(cmd, args, options);
    }
  });
  return { driver: createHybridDriver(runtime, native), runtime, log };
}

test('space-status runs once without lock, preflight, gate, discovery or startup', async () => {
  const { driver, log } = fixture((cmd, args, options) => {
    assert.deepEqual(args, {});
    assert.equal(options.timeoutMs, 5000);
    return { ok: true, state: 'not-running', elapsedMs: 10 };
  });
  const status = await driver.spaceStatus();
  assert.deepEqual(log, ['space-status']);
  assert.deepEqual(status, { ok: true, operation: 'space-status', state: 'not-running', elapsedMs: 10,
    reachable: false, fullscreen: null, autoSwoosh: null, stageManagerEnabled: null,
    canIsolate: false, canRecall: false, returned: false, changed: false, returnReason: '' });
});

for (const [method, op] of [['isolateSpace', 'isolate-space'], ['recallSpace', 'recall-space']]) {
  test(op + ' gates fresh unique identity under lock and preserves receipt', async () => {
    const { driver, log, runtime } = fixture((cmd, args, options) => {
      if (cmd === 'discover') return { ok: true, candidates: [candidate] };
      const { deadlineMs, ...identity } = args;
      assert.ok(deadlineMs > Date.now());
      assert.deepEqual(identity, target);
      assert.equal(options.timeoutMs, 22000);
      return { ok: true, state: 'shared-space', changed: true, returned: true, stageManagerEnabled: false, autoSwoosh: false };
    });
    runtime.cachedWindow = { pid: 333, windowId: 999 };
    const res = await driver[method]();
    assert.equal(res.ok, true, res.message);
    assert.equal(res.changed && res.returned, true);
    assert.equal(res.stageManagerEnabled, false);
    assert.equal(res.autoSwoosh, false);
    assert.deepEqual(log, ['lock', 'gate', 'discover', 'gate', op]);
  });

  test(op + ' refuses locked session, ambiguous or missing identity, minimized and unreachable', async () => {
    const gated = fixture(assert.fail, { ok: true, ready: false, locked: true });
    assert.equal((await gated.driver[method]()).code, 'screen-locked');
    assert.deepEqual(gated.log, ['lock', 'gate']);
    for (const [disc, code] of [
      [{ ok: true, candidates: [candidate, { ...candidate, windowId: 12 }] }, 'window-ambiguous'],
      [{ ok: true, candidates: [{ ...candidate, minimized: true }] }, 'gemini-minimized'],
      [{ ok: true, candidates: [{ ...candidate, startUs: null }] }, 'window-identity-mismatch'],
      [lost, lost.code]
    ]) {
      const { driver, log } = fixture(() => disc);
      assert.equal((await driver[method]()).code, code);
      assert.deepEqual(log, ['lock', 'gate', 'discover']);
    }
  });
}

test('verifyBeforeSend is synchronous after final gate, refuses before native send or CUA', async () => {
  const { driver, runtime, log } = fixture(() => snap);
  runtime.cachedWindow = target;
  const refusal = { ...lost, code: 'image-temp-tampered' };
  assert.equal(isFallbackSafe(refusal), false);
  const result = await dispatchContext.run({ verifyBeforeSend() {
    log.push('verify');
    throw Object.assign(new Error('changed'), refusal);
  } }, () => driver.dispatchNewTask({ text: 'hello' }).catch(err => err));
  assert.equal(result.code, refusal.code);
  assert.equal(result.submitted, false);
  assert.equal(result.fallbackSafe, false);
  assert.deepEqual(log.slice(-3), ['snapshot', 'gate', 'verify']);
});

test('unreachable refuses discovery, cached read/write, media and interface without retries', async () => {
  assert.equal(isFallbackSafe(lost), false);
  for (const [method, args, cmd] of [
    ['dispatchNewTask', { text: 'x' }, 'discover'],
    ['dispatchNewTask', { text: 'x' }, 'snapshot'],
    ['dispatchNewTask', { text: 'x', images: ['/a.png'] }, 'prepare'],
    ['inspectConversation', { convId: 'id' }, 'inspect'],
    ['getSidebar', {}, 'snapshot'], ['getSidebarEvidence', {}, 'discover'],
    ['checkInterface', {}, 'discover'], ['stopConversation', { convId: 'id' }, 'stop']
  ]) {
    const { driver, runtime, log } = fixture(() => lost);
    if (cmd !== 'discover' || method === 'checkInterface') runtime.cachedWindow = target;
    const result = await driver[method](args).catch(err => err);
    assert.equal(result.code, lost.code, method);
    assert.equal(result.fallbackSafe, false, method);
    assert.equal(runtime.cachedWindow, null);
    assert.deepEqual(log.filter(e => !['gate', 'lock'].includes(e)), [cmd]);
  }
});

test('unreachable on rediscovery supersedes stale cached failures, including media', async () => {
  for (const [method, args] of [['getSidebar', {}], ['dispatchNewTask', { text: 'x', images: ['/a.png'] }]]) {
    const { driver, runtime, log } = fixture(cmd => cmd === 'discover' ? lost : { ...lost, code: 'window-lost' });
    runtime.cachedWindow = target;
    const res = await driver[method](args).catch(err => err);
    assert.equal(res.code, lost.code);
    assert.equal(res.fallbackSafe, false);
    assert.equal(log.at(-1), 'discover');
    assert.equal(runtime.cachedWindow, null);
  }
});

test('reply verifies immediately after followup and preserves structured refusal', async () => {
  const { driver, runtime, log } = fixture(assert.fail);
  runtime.cachedWindow = target;
  const res = await dispatchContext.run({ verifyBeforeSend() {
    log.push('verify');
    throw Object.assign(new Error('file changed'), { phase: 'before-send', code: 'image-temp-tampered' });
  } }, () => driver.replyToConversation({ convId: 'id', text: 'x', checkBeforeFollowup: () => log.push('followup') }));
  assert.equal(res.code, 'image-temp-tampered');
  assert.equal(res.submitted, false);
  assert.equal(res.fallbackSafe, false);
  assert.deepEqual(log.slice(-3), ['gate', 'followup', 'verify']);
});

test('hybrid refuses mislabelled thrown and returned space failures before CUA availability checks', async () => {
  for (const op of ['dispatchNewTask', 'getSidebar']) {
    for (const throws of [false, true]) {
      const native = { cachedWindow: target, [op]() {
        if (throws) throw Object.assign(new Error('lost'), lost);
        return lost;
      } };
      const driver = createHybridDriver({}, native, { isCuaAvailable: assert.fail });
      const res = await driver[op]({}).catch(err => err);
      assert.equal(res.code, lost.code);
      assert.equal(res.fallbackSafe, false);
      assert.equal(native.cachedWindow, null);
    }
  }
});

test('modal, unknown minimization and incomplete inventories never issue space writes', async () => {
  for (const [disc, code] of [
    [{ candidates: [candidate, { subrole: 'AXDialog' }] }, 'approval-pending'],
    [{ candidates: [candidate], blocked: true }, 'approval-pending'],
    [{ candidates: [{ ...candidate, minimized: null }] }, 'window-inventory-incomplete'],
    [{ candidates: [candidate], discoveryComplete: false }, 'window-inventory-incomplete']
  ]) {
    const { driver, log } = fixture(() => ({ ok: true, ...disc }));
    assert.equal((await driver.isolateSpace()).code, code);
    assert.deepEqual(log, ['lock', 'gate', 'discover']);
  }
});

for (const code of [lost.code, 'window-inventory-incomplete']) {
  test('resume must stop at the first hard sidebar refusal: ' + code, async () => {
    const { driver, runtime, log } = fixture(() => ({...lost,code}));
    runtime.cachedWindow = target;
    await assert.rejects(sendWhenFree({
      deadline:Date.now()+5000, readState:()=>driver.getSidebar(),
      send:()=>driver.replyToConversation({convId:'id',text:'resume'})
    }), {code});
    assert.deepEqual(log, ['lock','snapshot']);
  });
}

for (const scenario of ['ready','existing','lost','timeout','wrong-start','read-error']) {
  test('launch inventory: '+scenario, async () => {
    let clock = 1, reads = 0, launches = 0;
    const runtime = {
      autoLaunch:true, withGuiLock:fn=>fn(), ensureIpPreflight:async()=>({launcherAppPath:'fake'}),
      pluginLaunchedPids:new Map(), _findGeminiAppPidsAsync:async()=>launches?[7]:[],
      async _trackLaunchPids(launch) {
        launch.tracked.add(7);
        launch.record = {startUs:candidate.startUs,causalConfirmed:true};
        this.pluginLaunchedPids.set(7,launch.record);
      }
    };
    const driver = createNativeDriver(runtime, {
      fallbackPolicy:'never', now:()=>clock, launchTimeoutMs:300, launchPollIntervalMs:100,
      sleep:async ms=>{clock+=ms;},launchApp:async()=>{ launches++; },
      runHelper:async cmd=>{
        if (cmd === 'send') return {ok:true,submitted:true};
        assert.equal(cmd,'discover');
        reads++;
        if (scenario==='existing') return lost;
        if (reads===1) return {ok:false,code:'gemini-not-running'};
        if (scenario==='lost') return lost;
        if (scenario==='ready' && reads===4) return {ok:true,candidates:[candidate]};
        return {ok:false,code:'window-inventory-incomplete',initializing:scenario!=='read-error',
          pid:7,startUs:scenario==='wrong-start'?1:candidate.startUs};
      }
    });
    const r = await driver.replyToConversation({convId:'id',text:'x'}).catch(e=>e);
    assert.equal(launches, scenario==='existing'?0:1);
    if (scenario==='ready') assert.equal(r.submitted,true);
    else assert.equal(r.code, scenario==='timeout'?'gemini-launch-timeout':
      ['existing','lost'].includes(scenario)?lost.code:'window-inventory-incomplete');
    assert.equal(reads, scenario==='existing'?1:['ready','timeout'].includes(scenario)?4:2);
  });
}

for (const aborted of [false,true]) {
  test('post-send incomplete media inventory stops polling and cache restore, aborted='+aborted, async () => {
    const ctrl = new AbortController();
    let reads = 0;
    const runtime = {cachedWindow:target,cachedWindowVersion:1,withGuiLock:fn=>fn(),ensureIpPreflight:async()=>{}};
    const driver = createNativeDriver(runtime,{identityTimeoutMs:50, identityIntervalMs:5,runHelper:async cmd=>{
      if (cmd==='prepare') return {ok:true};
      if (cmd==='send') {
        if (aborted) ctrl.abort();
        return {ok:true,submitted:true};
      }
      reads++;
      return {...lost,code:'window-inventory-incomplete'};
    }});
    const r = await driver.dispatchNewTask({text:'x',connectFolders:[process.cwd()],signal:ctrl.signal});
    assert.equal(r.submitted,true);
    assert.equal(reads,1);
    assert.equal(runtime.cachedWindow,null);
  });
}

for (const phase of ['lock','discovery','pre-write','after-write']) {
  test('space deadline: '+phase, async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
    const runtime = new DesktopRuntime();
    const hold = Promise.withResolvers();
    const occupied = phase==='lock' && runtime.withGuiLock(()=>hold.promise);
    let checks=0, writes=0, restored=false;
    const nativeDriver = createNativeDriver(runtime,{
      checkSessionState:async()=>{
        if (++checks===2 && phase==='pre-write') t.mock.timers.tick(21000);
        return ready;
      },
      runHelper:async(cmd,args,opts)=>{
        if (cmd==='discover') {
          if (phase==='discovery') t.mock.timers.tick(30001);
          return {ok:true,candidates:[candidate]};
        }
        writes++;
        assert.ok(args.deadlineMs > Date.now() && args.deadlineMs < 130000);
        t.mock.timers.tick(30001);
        assert.ok(!opts.signal?.aborted);
        restored=true;
        return {ok:true,changed:true,returned:true};
      }
    });
    const backend=createGeminiDesktopBackend({driver:{},nativeDriver});
    const op=backend.isolateSpace();
    if (occupied) {
      t.mock.timers.tick(30001);
      hold.resolve();
      await occupied;
    }
    const r=await op;
    assert.equal(writes,phase==='after-write'?1:0);
    if (writes) assert.ok(r.returned && restored);
    else assert.equal(r.code,'gemini-space-transition-timeout');
    assert.equal(backend.hasPendingWork(),false);
  });
}

test('space request budgets use UI time, reject late arrivals, and cap invalid deadlines', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
  const writes=[];
  const nativeDriver={async isolateSpace({deadlineMs}){
    writes.push(deadlineMs);
    return {ok:true,state:'isolated-fullscreen'};
  }};
  const backend=createGeminiDesktopBackend({driver:{},nativeDriver});
  const deadlineMs=Date.now()+30000;
  t.mock.timers.tick(20001);
  assert.equal((await backend.isolateSpace({deadlineMs})).code,'gemini-space-transition-timeout');
  t.mock.timers.tick(10000);
  assert.equal((await backend.isolateSpace({deadlineMs})).code,'gemini-space-transition-timeout');
  assert.deepEqual(writes,[]);
  for (const value of [null,Infinity,NaN,'1',999999,Date.now()+12000]) {
    await backend.isolateSpace({deadlineMs:value});
  }
  assert.deepEqual(writes,[...Array(5).fill(Date.now()+28000),Date.now()+12000]);
});

test('post-send identity snapshot refusal propagates identityRefusalCode and prevents follow-up discover', async t => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { getDataPaths } = await import('../src/shared/constants.mjs');
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d66b640000000049454e44ae426082', 'hex');

  for (const code of ['gemini-space-window-unreachable', 'window-inventory-incomplete']) {
    for (const withMedia of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), 'tensa-b4-postsend-refusal-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      mkdirSync(join(root, 'shots'));
      for (let i = 0; i < 9; i++) writeFileSync(join(root, 'shots', `${i}.png`), Buffer.concat([png, Buffer.from([i])]));
      let discovers = 0;
      let sends = 0;
      let snapshots = 0;
      let cuaCalls = 0;
      let pasteCount = 0;
      const runtime = {
        cachedWindow: { pid: process.pid, windowId: 7, startUs: 12345 },
        cachedWindowVersion: 1,
        autoLaunch: false,
        withGuiLock: async fn => fn(),
        ensureIpPreflight: async () => {},
        pasteboard: {
          async withImageOnPasteboard(_img, fn) {
            return await fn({ ok: true });
          }
        },
        async dispatchNewTask() { cuaCalls += 1; return { ok: true, submitted: true }; },
        async replyToConversation() { cuaCalls += 1; return { ok: true, submitted: true }; }
      };
      const nativeDriver = createNativeDriver(runtime, {
        isAvailable: () => true,
        fallbackPolicy: 'auto',
        checkSessionState: async () => ({ ok: true, locked: false, displayAsleep: false, onConsole: true, ready: true }),
        execHelper: async (_path, cmd) => {
          if (cmd === 'discover') { discovers += 1; return { ok: true, candidates: [{ pid: process.pid, windowId: 7, startUs: 12345, width: 920, height: 680, hasComposer: true, minimized: false }] }; }
          if (cmd === 'prepare') return { ok: true, phase: 'prepared', sidebarBefore: [], attachmentCount: 0, attachmentKeys: [] };
          if (cmd === 'paste-image') { pasteCount += 1; return { ok: true, attachmentCount: pasteCount, attachmentKeys: Array.from({ length: pasteCount }, (_, i) => `k${i}`) }; }
          if (cmd === 'send') { sends += 1; return { ok: true, submitted: true, sendState: 'confirmed', started: true, sidebarBefore: [] }; }
          if (cmd === 'snapshot') {
            snapshots += 1;
            if (snapshots === 1 && !withMedia) {
              return { ok: true, complete: true, md: '', draftLength: 0, attachments: 0, folders: 0, newChat: true, approvalPending: false };
            }
            return { ok: false, code, phase: 'before-send', submitted: false, fallbackSafe: false };
          }
          return { ok: true };
        }
      });

      const backend = createGeminiDesktopBackend({
        paths: getDataPaths(root),
        driver: nativeDriver,
        thinkingReader: null,
        isScreenLocked: async () => false,
        notify() {},
        adminClient: {
          paths: { eventsJsonl: join(root, 'events.jsonl') },
          async issueRun() { return { run_token: 'tok', run_secret: 'sec', receipt_bound: true }; },
          async renewRun() { throw new Error('must not rotate delivery'); },
          async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
        },
        watchOutbox(dir) {
          const nonce = readFileSync(join(dir, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
          writeFileSync(join(dir, 'RESULT.md'), 'first eight ok');
          writeFileSync(join(dir, 'DONE.json'), JSON.stringify({
            task_id: 's-postsend',
            turn: 1,
            handoff_nonce: nonce,
            status: 'input_required',
            requested_images: ['shots/8.png']
          }));
          return { close() {} };
        }
      });

      const out = await backend.execute({
        sessionId: 's-postsend',
        runId: 'r-postsend',
        turn: 1,
        prompt: 'check album',
        permission: 'read-only',
        model: 'neon',
        effectiveCwd: root,
        images: ['shots/'],
        settings: { platforms: { 'gemini-desktop': { autoImages: true, ...(withMedia ? { tempImageView: false } : {}) } } },
        registerAbortHandler() {},
        async onBackendSessionId() {},
        async onUsage() {},
        onEvent() {},
        onStatusLine() {}
      });
      assert.equal(out.errorCode, code, `${code} withMedia=${withMedia}`);
      assert.match(out.finalText, /first eight ok/);
      assert.equal(discovers, 0, `${code} withMedia=${withMedia}: must not trigger discover after post-send refusal`);
      assert.equal(sends, 1, `${code} withMedia=${withMedia}: must not resend`);
      assert.equal(cuaCalls, 0, `${code} withMedia=${withMedia}: must not fall back to CUA`);
      assert.equal(runtime.cachedWindow, null, `${code} withMedia=${withMedia}: cache must remain cleared`);
    }
  }
});
