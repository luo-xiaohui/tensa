import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BuiltinMacAgentHost } from '../src/mac-agent-host/index.mjs';
import { RunRegistry } from '../src/mac-agent-host/run-registry.mjs';
import { MacAgentHostController } from '../src/backends/gemini-desktop/mac-agent-controller.mjs';
import { runNativeMediaTransaction } from '../src/backends/gemini-desktop/native-media.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { CuaGeminiDriver, dispatchContext } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { createGeminiDesktopBackend, GuardedCuaDriver } from '../src/backends/gemini-desktop/index.mjs';
import { createHybridDriver, createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { sha256Hex } from '../src/backends/gemini-desktop/native-attach.mjs';
import { createDisplayWakeKeeper, createMonotonicBudget, createSessionStateReader } from '../src/backends/gemini-desktop/session-guard.mjs';

const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve));
};

const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d66b640000000049454e44ae426082',
  'hex'
);

function makeContext(cwd, overrides = {}) {
  const controller = new AbortController();
  const events = [];
  const statuses = [];
  return {
    controller,
    events,
    statuses,
    ctx: {
      sessionId: 'sess-a2-001',
      runId: 'run-a2-001',
      turn: 1,
      isResume: false,
      prompt: 'Check status',
      permission: 'read-only',
      model: 'neon',
      effectiveCwd: cwd,
      signal: controller.signal,
      registerAbortHandler() {},
      async onBackendSessionId() {},
      async onUsage() {},
      onEvent: ev => events.push(ev),
      onStatusLine: (text, phase) => statuses.push([text, phase]),
      ...overrides
    }
  };
}

function makeManualClock(startWall = 500_000, startMono = 10_000) {
  let wall = startWall;
  let mono = startMono;
  let nextId = 1;
  const timers = new Map();
  const fireDue = () => {
    while (true) {
      let due = null;
      for (const entry of timers.values()) {
        if (entry.at <= mono && (!due || entry.at < due.at)) due = entry;
      }
      if (!due) break;
      timers.delete(due.id);
      due.fn();
    }
  };
  return {
    get wall() { return wall; },
    get mono() { return mono; },
    get activeTimerCount() { return timers.size; },
    advance(wallMs, monoMs = wallMs) {
      wall += wallMs;
      mono += monoMs;
      fireDue();
    },
    clock: {
      nowWall: () => wall,
      nowMono: () => mono,
      setTimeoutFn(fn, ms) {
        const id = nextId++;
        timers.set(id, { id, fn, at: mono + ms });
        return { id, unref() {} };
      },
      clearTimeoutFn(handle) {
        if (handle) timers.delete(handle.id);
      }
    }
  };
}

test('a2: locked pre-dispatch refuses before marking sending/unknown and never falls back to CUA', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tensa-a2-lock-pre-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = getDataPaths(root);
  let hybridNativeCalls = 0;
  let dispatchCalls = 0;
  let sidebarCalls = 0;
  let cuaCalls = 0;

  const nativeStub = {
    async dispatchNewTask() {
      hybridNativeCalls += 1;
      return { ok: false, code: 'screen-locked', phase: 'before-send', uiMutated: false, fallbackSafe: false };
    }
  };
  const cuaStub = {
    async dispatchNewTask() {
      cuaCalls += 1;
      return { ok: true, submitted: true, convId: 'cua-should-not-run' };
    }
  };
  const hybrid = createHybridDriver(cuaStub, nativeStub, { isCuaAvailable: () => true });
  const hybridRes = await hybrid.dispatchNewTask({ text: 'hi' });
  assert.equal(hybridRes.ok, false);
  assert.equal(hybridRes.code, 'screen-locked');
  assert.equal(hybridNativeCalls, 1);
  for (const code of ['screen-locked', 'display-asleep', 'session-state-unknown', 'input-busy']) {
    nativeStub.dispatchNewTask = async () => ({ ok: false, code, phase: 'before-send', uiMutated: false, fallbackSafe: true });
    assert.equal((await hybrid.dispatchNewTask({ text: 'hi' })).code, code);
  }
  assert.equal(cuaCalls, 0, 'a hard refusal must override even an incorrect fallbackSafe flag');

  const backend = createGeminiDesktopBackend({
    paths,
    thinkingReader: null,
    isScreenLocked: async () => true,
    notify() {},
    driver: {
      async dispatchNewTask() {
        dispatchCalls += 1;
        return { ok: true, submitted: true, convId: 'should-not-dispatch' };
      },
      async getSidebar() {
        sidebarCalls += 1;
        return [];
      },
      async stopConversation() { return { ok: true, stopped: true }; }
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'events.jsonl') },
      async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    }
  });

  const { ctx } = makeContext(root);
  const outcome = await backend.execute(ctx);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.errorCode, 'screen-locked');
  assert.equal(dispatchCalls, 0, 'dispatchNewTask must not be called while screen is locked');
  assert.equal(sidebarCalls, 0, 'getSidebar must not be called while screen is locked');

  // Verify the actual turn-1-* dispatch.json exists and never passed through sending/unknown.
  const sessionDir = join(paths.geminiDir, ctx.sessionId);
  const turnDirName = readdirSync(sessionDir).find(name => name.startsWith('turn-1-'));
  assert.ok(turnDirName, 'turn-1-* directory must exist');
  const dispatchPath = join(sessionDir, turnDirName, 'dispatch.json');
  assert.equal(existsSync(dispatchPath), true, 'dispatch.json must exist');
  const dispatch = JSON.parse(readFileSync(dispatchPath, 'utf8'));
  assert.notEqual(dispatch.phase, 'sending');
  assert.notEqual(dispatch.phase, 'unknown');
  assert.ok(dispatch.history.length > 0);
  assert.equal(dispatch.history.some(([phase]) => ['sending', 'unknown'].includes(phase)), false);
});

test('a2 P1-1: lock occurring after GUI lock (during IP preflight) blocks nativeSend before helper send', async () => {
  let cuaCalls = 0;
  let helperCalls = 0;
  let lockedNow = false;
  let probes = 0;
  const runtime = {
    cachedWindow: { pid: 100, windowId: 200, startUs: 12345 },
    cachedWindowVersion: 1,
    autoLaunch: false,
    async withGuiLock(fn) {
      return await fn();
    },
    async ensureIpPreflight() {
      // Simulate user locking screen AFTER locked() entered GUI lock, during IP preflight.
      lockedNow = true;
    },
    async dispatchNewTask() {
      cuaCalls += 1;
      return { ok: true, submitted: true };
    }
  };
  const native = createNativeDriver(runtime, {
    fallbackPolicy: 'auto',
    checkSessionState: async () => {
      probes += 1;
      return {
        ok: true,
        locked: lockedNow,
        displayAsleep: false,
        onConsole: true,
        ready: !lockedNow
      };
    },
    execHelper: async () => {
      helperCalls += 1;
      return { ok: true, submitted: true };
    },
    isAvailable: () => true
  });

  for (const method of ['dispatchNewTask', 'replyToConversation']) {
    for (const media of [false, true]) {
      lockedNow = false;
      probes = 0;
      const res = await native[method]({ text: 'hello', convId: 'own', ...(media && { connectFolders: ['/tmp'] }) }).catch(err => err);
      assert.equal(res?.code, 'screen-locked', method + ' media=' + media);
      assert.equal(probes, 2, 'must check at GUI entry and after preflight');
    }
  }
  assert.equal(helperCalls, 0, 'no helper including snapshot may run after preflight locks');
  assert.equal(cuaCalls, 0, 'CUA fallback must never run on screen-locked');
});

test('a2 P1-1: last session check blocks Send after snapshot, but a lost Send stays unknown', async () => {
  for (const afterSend of [false, true]) {
    let asleep = false;
    const calls = [];
    const driver = createNativeDriver({
      cachedWindow: { pid: 123, windowId: 234, startUs: 1234 },
      async withGuiLock(fn) { return fn(); },
      async ensureIpPreflight() {}
    }, {
      fallbackPolicy: 'never',
      checkSessionState: async () => ({ ok: true, ready: !asleep, displayAsleep: asleep }),
      async runHelper(cmd) {
        calls.push(cmd);
        if (cmd === 'snapshot') {
          asleep = !afterSend;
          return { ok: true, complete: true, draftLength: 0, attachments: 0, md: '' };
        }
        asleep = true;
        throw Object.assign(new Error('lost reply'), { code: 'display-asleep' });
      }
    });
    await assert.rejects(driver.dispatchNewTask({ text: 'hello' }), err => afterSend
      ? err.code === 'send-unknown' && err.submissionUnconfirmed === true
      : err.code === 'display-asleep' && err.submissionUnconfirmed !== true);
    assert.deepEqual(calls, afterSend ? ['snapshot', 'send'] : ['snapshot']);
  }
});

for (const mode of ['lock-during-sidebar', 'probe-error', 'lock-after-rotation', 'external-no-rollback', 'external-rejected-rollback', 'builtin-lock-after-rotation', 'builtin-three-rounds']) {
  test('a2 P1-2: preserve prior delivery and retry interrupted rotation: ' + mode, { timeout: 10000 }, async t => {
    const builtin = mode.startsWith('builtin');
    const threeRounds = mode === 'builtin-three-rounds';
    const noRollback = mode === 'external-no-rollback';
    const rejectedRollback = mode === 'external-rejected-rollback';
    const afterRotation = mode.endsWith('lock-after-rotation') || noRollback || rejectedRollback || threeRounds;
    let registeredNonce;
    const sentNonces = [], sentPaths = [];
    const secondRotation = Promise.withResolvers();
    const root = mkdtempSync(join(tmpdir(), `tensa-a2-followup-${mode}-`));
    const manual = makeManualClock(200_000, 10_000);

    const imgPath = join(root, 'extra.png');
    writeFileSync(imgPath, VALID_PNG);
    if (threeRounds) {
      for (const i of [2, 3]) writeFileSync(join(root, 'extra' + i + '.png'), VALID_PNG);
    }

    let sessionMode = 'ready';
    let sidebarCalls = 0;
    let renewDeliveryCalls = 0;
    let replyCalls = 0;
    let outboxDir = '';
    let emitOutbox = () => {};
    let briefPath = '';
    const watchStarted = Promise.withResolvers();

    const settings = { platforms: { 'gemini-desktop': { autoImages: true, hostMode: builtin ? 'builtin' : 'external' } } };
    let hostController, runs, token;
    if (builtin) {
      const paths = getDataPaths(root);
      const host = new BuiltinMacAgentHost({ paths, home: root });
      runs = host.runs = new RunRegistry({ dataDir: paths.root, home: root, hostsys: host.hostsys });
      await runs.ready;
      host.start = async () => {};
      host.ensureBridgeArtifacts = () => ({ ok: true });
      Object.defineProperty(host, 'armed', { value: true });
      hostController = new MacAgentHostController({ builtinHost: host, homeDir: root, settings, env: {} });
      const issue = hostController.issueRun.bind(hostController);
      hostController.issueRun = async spec => {
        const issued = await issue(spec);
        token = issued.run_token;
        return issued;
      };
      const rotate = hostController.rotateDelivery.bind(hostController);
      hostController.rotateDelivery = (...args) => {
        const result = rotate(...args);
        if (++renewDeliveryCalls === (threeRounds ? 2 : 1)) {
          sessionMode = 'locked';
          if (threeRounds) secondRotation.resolve();
        }
        return result;
      };
    }
    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root), hostController,
      thinkingReader: null,
      budgetClock: manual.clock,
      isScreenLocked: async () => {
        if (sessionMode === 'error') throw new Error('session-probe-exploded');
        if (sessionMode === 'locked') return { ok: true, locked: true, displayAsleep: false, onConsole: true, ready: false };
        return { ok: true, locked: false, displayAsleep: false, onConsole: true, ready: true };
      },
      notify() {},
      driver: {
        async dispatchNewTask(args) {
          briefPath = args.text.match(/\S+TASK\.md/)[0];
          return { ok: true, submitted: true, convId: 'conv-img', started: true };
        },
        async replyToConversation(args) {
          replyCalls += 1;
          assert.deepEqual(args.images, []);
          dispatchContext.getStore().verifyBeforeSend();
          const image = readFileSync(briefPath, 'utf8').split('\n').find(line => line.startsWith('["extra'));
          sentPaths.push(JSON.parse(image)[1]);
          assert.ok(existsSync(sentPaths.at(-1)));
          const nonce = readFileSync(briefPath, 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
          sentNonces.push(nonce);
          if (threeRounds && replyCalls < 3) {
            await runs.dispatchTool('subagent_request_images', { _run_token: token, handoff_nonce: nonce,
              paths: 'extra' + (replyCalls + 1) + '.png' }, assert.fail);
          } else if (builtin) {
            await runs.dispatchTool('subagent_complete', { _run_token: token, handoff_nonce: nonce, result: 'done after unlock' }, assert.fail);
          } else {
            assert.equal(registeredNonce, nonce);
            assert.equal(JSON.parse(readFileSync(deliveryPath)).handoff_nonce, nonce);
            writeFileSync(join(outboxDir, 'RESULT.md'), 'done after unlock');
            writeFileSync(join(outboxDir, 'DONE.json'), JSON.stringify({
              task_id: 'sess-a2-001',
              turn: 1,
              handoff_nonce: nonce,
              status: 'completed'
            }));
          }
          emitOutbox('DONE.json');
          return { ok: true, submitted: true };
        },
        async getSidebar() {
          sidebarCalls += 1;
          if (mode === 'lock-during-sidebar' && sidebarCalls === 1) {
            // Lock right before returning Ready so the pre-untilFree check already passed!
            sessionMode = 'locked';
          }
          return [{ convId: 'conv-img', status: 'Ready' }];
        },
        async stopConversation() { return { ok: true, stopped: true }; }
      },
      adminClient: {
        paths: { eventsJsonl: join(root, 'events.jsonl') },
        async issueRun({ delivery }) {
          registeredNonce = delivery.handoff_nonce;
          return { run_token: 'tok', run_secret: 'sec', receipt_bound: true };
        },
        async renewRun(_id, _ttl, delivery) {
          if (delivery) {
            renewDeliveryCalls += 1;
            const previous = registeredNonce;
            registeredNonce = delivery.handoff_nonce;
            if (afterRotation && renewDeliveryCalls === 1) sessionMode = 'locked';
            if (!noRollback) return { ok: true, async rollback() {
              assert.equal(registeredNonce, delivery.handoff_nonce);
              if (rejectedRollback) return false;
              registeredNonce = previous;
            } };
          }
          return { ok: true };
        },
        async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
      },
      watchOutbox(dir, cb) {
        outboxDir = dir;
        emitOutbox = name => cb('change', name);
        watchStarted.resolve();
        return Object.assign(new EventEmitter(), { close() {} });
      }
    });

    const { controller, ctx } = makeContext(root, {
      permission: 'read-only',
      settings
    });
    const promise = backend.execute(ctx);
    t.after(async () => {
      controller.abort();
      await promise.catch(() => {});
      await hostController?.close();
      rmSync(root, { recursive: true, force: true });
    });
    await Promise.race([watchStarted.promise, promise.then(result => assert.fail(JSON.stringify(result)))]);
    await flush();

    // Register a real unseen follow-up screenshot so book.claim succeeds and enters the follow-up pipeline.
    backend.registerScreenshot(ctx.runId, 'extra.png', sha256Hex(VALID_PNG));

    if (threeRounds) {
      for (const i of [2, 3]) backend.registerScreenshot(ctx.runId, 'extra' + i + '.png', sha256Hex(VALID_PNG));
    }
    const initialTaskMd = readFileSync(briefPath, 'utf8');
    const initialNonce = initialTaskMd.match(/Handoff Nonce\*\*: `([^`]+)`/)?.[1];
    assert.ok(initialNonce, 'TASK.md should contain initial handoff nonce');

    if (mode === 'probe-error') sessionMode = 'error';
    const donePath = join(outboxDir, 'DONE.json');
    const deliveryPath = join(dirname(outboxDir), 'delivery.json');
    const initialDelivery = builtin ? null : readFileSync(deliveryPath, 'utf8');
    const row = runs?.runs.get(ctx.runId);
    const initialSlot = row?.deliverySlot;
    writeFileSync(join(outboxDir, 'RESULT.md'), 'partial');
    if (builtin) {
      await runs.dispatchTool('subagent_request_images', { _run_token: token, handoff_nonce: initialNonce, paths: 'extra.png' }, assert.fail);
    } else writeFileSync(donePath, JSON.stringify({
      task_id: ctx.sessionId,
      turn: 1,
      handoff_nonce: initialNonce,
      status: 'input_required',
      requested_images: ['extra.png'],
      summary: 'Need extra.png'
    }));
    const initialDone = readFileSync(donePath, 'utf8');
    emitOutbox('DONE.json');
    await flush(10);

    if (noRollback || rejectedRollback) {
      assert.notEqual(registeredNonce, initialNonce);
      assert.equal(JSON.parse(readFileSync(deliveryPath)).handoff_nonce, registeredNonce);
      const result = await promise;
      assert.equal(result.status, 'input_required');
      assert.equal(result.errorCode, 'delivery-rollback-unavailable');
      assert.ok(readFileSync(briefPath, 'utf8').includes(registeredNonce));
      assert.equal(readFileSync(join(dirname(outboxDir), 'DONE-1.json'), 'utf8'), initialDone);
      assert.equal(readFileSync(join(dirname(outboxDir), 'RESULT-1.md'), 'utf8'), 'partial');
      assert.equal(renewDeliveryCalls, 1);
      assert.equal(replyCalls, 0);
      return;
    }
    if (threeRounds) {
      await Promise.race([secondRotation.promise, promise.then(result => assert.fail(JSON.stringify(result)))]);
      assert.equal(sessionMode, 'locked');
      await flush(8);
      assert.equal(row.deliveryRevision, 2);
      assert.equal(row.deliverySlot.nonce, sentNonces[0]);
      assert.ok(readFileSync(briefPath,'utf8').includes(sentPaths[0]));
      assert.ok(existsSync(sentPaths[0]), 'previous image survives rollback');
      assert.equal(readdirSync(dirname(dirname(sentPaths[0]))).length,1,'rolled back batch was removed');
      assert.equal(JSON.parse(readFileSync(donePath)).handoff_nonce, sentNonces[0]);
      assert.equal(replyCalls, 1);
      sessionMode = 'ready';
      emitOutbox('DONE.json');
      await flush(8);
      manual.advance(2500);
      emitOutbox('DONE.json');
      const result = await promise;
      assert.equal(result.status, 'completed', JSON.stringify(result));
      assert.equal(replyCalls, 3);
      assert.equal(new Set(sentPaths).size,3);
      assert.ok(sentPaths.every(path => !existsSync(path)));
      assert.equal(renewDeliveryCalls, 4);
      assert.equal(row.deliveryRevision, 4);
      const archived = readdirSync(outboxDir).filter(name => name.startsWith('DONE-prev-')).sort();
      assert.deepEqual(archived.map(name => JSON.parse(readFileSync(join(outboxDir, name))).handoff_nonce),
        [initialNonce, ...sentNonces.slice(0, 2)]);
      return;
    }
    if (!builtin) assert.equal(registeredNonce, initialNonce);
    // While blocked, every prior delivery file must be intact.
    assert.equal(existsSync(donePath), true, `${mode}: DONE.json must remain intact`);
    const turnDir = dirname(outboxDir);
    const archives = readdirSync(turnDir).filter(f => /^(DONE-\d+\.json|RESULT-\d+\.md)$/.test(f));
    assert.deepEqual(archives, [], `${mode}: must not create any DONE-*.json archive`);
    assert.equal(readFileSync(briefPath, 'utf8'), initialTaskMd, `${mode}: TASK.md must remain untouched`);
    assert.equal(renewDeliveryCalls, afterRotation ? 1 : 0);
    if (mode !== 'probe-error') {
      assert.equal(sidebarCalls, 1, 'must reach untilFree');
      assert.equal(manual.activeTimerCount, 0, 'lock must pause the active budget');
    }
    assert.equal(replyCalls, 0, `${mode}: replyToConversation must not be called`);

    assert.equal(readFileSync(donePath, 'utf8'), initialDone);
    assert.equal(readFileSync(join(outboxDir, 'RESULT.md'), 'utf8'), 'partial');
    if (builtin) {
      assert.equal(existsSync(deliveryPath), false);
      assert.deepEqual(readdirSync(outboxDir).filter(name => name.includes('-prev-')), []);
      assert.equal(row.deliverySlot, initialSlot);
      assert.equal(row.deliveryRevision, 1);
    } else assert.equal(readFileSync(deliveryPath, 'utf8'), initialDelivery);

    if (afterRotation) {
      sessionMode = 'ready';
      emitOutbox('DONE.json');
      await flush(8);
      manual.advance(2500, 2500);
      emitOutbox('DONE.json');
      const result = await promise;
      assert.equal(result.status, 'completed', JSON.stringify(result));
      assert.equal(result.finalText, 'done after unlock');
      assert.equal(renewDeliveryCalls, 2);
      assert.equal(replyCalls, 1);
      if (builtin) assert.equal(row.deliveryRevision, 2);
    }
  });
}

test('a2 P1-3: image follow-up after unlock resumes budget and enforces lease renewal before rotating/sending', async t => {
  for (const renewOk of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), `tensa-a2-followup-unlock-${renewOk}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const manual = makeManualClock(300_000, 10_000);
    const imgPath = join(root, 'extra.png');
    writeFileSync(imgPath, VALID_PNG);

    let locked = false;
    let renewLeaseCalls = 0;
    let renewDeliveryCalls = 0;
    let replyCalls = 0;
    let timerCountAtReply = -1;
    let outboxDir = '';
    let emitOutbox = () => {};
    let briefPath = '';
    const watchStarted = Promise.withResolvers();

    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root),
      thinkingReader: null,
      budgetClock: manual.clock,
      isScreenLocked: async () => locked,
      notify() {},
      driver: {
        async dispatchNewTask(args) {
          briefPath = args.text.match(/\S+TASK\.md/)[0];
          return { ok: true, submitted: true, convId: 'conv-img', started: true };
        },
        async replyToConversation() {
          replyCalls += 1;
          timerCountAtReply = manual.activeTimerCount;
          const nonce = readFileSync(briefPath, 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
          writeFileSync(join(outboxDir, 'RESULT.md'), 'followup finished');
          writeFileSync(join(outboxDir, 'DONE.json'), JSON.stringify({
            task_id: 'sess-a2-001',
            turn: 1,
            handoff_nonce: nonce,
            status: 'completed'
          }));
          emitOutbox('DONE.json');
          return { ok: true, submitted: true };
        },
        async getSidebar() {
          return [{ convId: 'conv-img', status: 'Ready' }];
        },
        async stopConversation() { return { ok: true, stopped: true }; }
      },
      adminClient: {
        paths: { eventsJsonl: join(root, 'events.jsonl') },
        async issueRun() { return { run_token: 'tok', run_secret: 'sec', receipt_bound: true }; },
        async renewRun(_id, _ttl, delivery) {
          if (delivery) {
            renewDeliveryCalls += 1;
            return { ok: true };
          }
          renewLeaseCalls += 1;
          return renewOk ? { ok: true } : { ok: false, error: 'lease-expired' };
        },
        async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
      },
      watchOutbox(dir, cb) {
        outboxDir = dir;
        emitOutbox = name => cb('change', name);
        watchStarted.resolve();
        return Object.assign(new EventEmitter(), { close() {} });
      }
    });

    const { ctx } = makeContext(root, {
      permission: 'read-only',
      settings: { platforms: { 'gemini-desktop': { autoImages: true } } }
    });
    const promise = backend.execute(ctx);
    await watchStarted.promise;
    await flush();

    backend.registerScreenshot(ctx.runId, 'extra.png', sha256Hex(VALID_PNG));
    const initialNonce = readFileSync(briefPath, 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];

    // Lock right as follow-up request arrives
    locked = true;
    writeFileSync(join(outboxDir, 'DONE.json'), JSON.stringify({
      task_id: ctx.sessionId,
      turn: 1,
      handoff_nonce: initialNonce,
      status: 'input_required',
      requested_images: ['extra.png'],
      summary: 'Need extra.png'
    }));
    emitOutbox('DONE.json');
    await flush(8);
    assert.equal(manual.activeTimerCount, 0, 'hard budget timer must be paused while locked during follow-up');

    // Stay locked for 40 minutes, then unlock!
    manual.advance(40 * 60_000, 40 * 60_000);
    locked = false;
    // Wake the 2500ms sleep via outbox poke + advance past 2000ms wake grace
    emitOutbox('DONE.json');
    await flush(8);
    manual.advance(2_500, 2_500);
    emitOutbox('DONE.json');
    await flush(10);

    const outcome = await promise;
    assert.ok(renewLeaseCalls >= 1, 'must renew lease immediately on unlock before follow-up');
    if (!renewOk) {
      // Prior delivery stays intact, never sent follow-up!
      assert.equal(replyCalls, 0, 'must not send follow-up when lease renewal fails');
      assert.equal(renewDeliveryCalls, 0, 'must not rotate delivery when lease renewal fails');
      assert.equal(existsSync(join(outboxDir, 'DONE.json')), true, 'prior DONE.json must remain intact');
      // Because reconcileReceipt(true) sees the prior valid input_required DONE.json, or fails with mac-agent-lease-expired:
      assert.ok(
        outcome.errorCode === 'mac-agent-lease-expired' || outcome.status === 'input_required',
        `expected lease-expired or preserved prior delivery, got ${JSON.stringify(outcome)}`
      );
    } else {
      assert.equal(outcome.status, 'completed');
      assert.equal(replyCalls, 1);
      assert.equal(timerCountAtReply, 1, 'hard budget timer must be re-armed BEFORE sending follow-up');
    }
  }
});

test('a2 P1-4: markProgress must not swallow sleep jump; backend still triggers immediate renewRun', async t => {
  // Part A: pure MonotonicBudget sticky pendingWake
  const manual = makeManualClock(500_000, 10_000);
  const budget = createMonotonicBudget({
    hardTimeoutMs: 60_000,
    idleTimeoutMs: 30_000,
    wakeGraceMs: 2_000,
    sleepJumpThresholdMs: 15_000,
    ...manual.clock,
    onHardTimeout() {}
  });
  manual.advance(2 * 60 * 60_000, 500);
  budget.markProgress();
  assert.equal(budget.hasPendingWake(), true, 'markProgress must preserve pendingWake after sleep jump');
  assert.equal(budget.inWakeGrace(), true);
  assert.equal(budget.remainingHardBudgetMs(), 59_500);
  budget.clearPendingWake();
  assert.equal(budget.hasPendingWake(), false);
  budget.dispose();

  // Part B: backend-level immediate renewRun even when outbox progress fires BEFORE next loop tick
  const root = mkdtempSync(join(tmpdir(), 'tensa-a2-sleep-progress-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bm = makeManualClock(500_000, 10_000);
  let renewCalls = 0;
  let outboxDir = '';
  let emitOutbox = () => {};
  const watchStarted = Promise.withResolvers();

  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    thinkingReader: null,
    budgetClock: bm.clock,
    isScreenLocked: async () => false,
    notify() {},
    driver: {
      async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conv-sleep', started: true }; },
      async getSidebar() { return [{ convId: 'conv-sleep', status: 'In progress' }]; },
      async stopConversation() { return { ok: true, stopped: true }; }
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'events.jsonl') },
      async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
      async renewRun() {
        renewCalls += 1;
        return { ok: false, error: 'expired-after-sleep' };
      },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox(dir, cb) {
      outboxDir = dir;
      emitOutbox = name => cb('change', name);
      watchStarted.resolve();
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });

  const { ctx, statuses } = makeContext(root);
  const promise = backend.execute(ctx);
  await watchStarted.promise;
  await flush(6);

  // Lid-close sleep jump (+2h wall, +500ms mono), immediately followed by progress.json event
  bm.advance(2 * 60 * 60_000, 500);
  writeFileSync(join(outboxDir, 'progress.json'), JSON.stringify({ phase: 'running', message: 'resumed step' }));
  emitOutbox('progress.json');
  await t.waitFor(() => assert.ok(statuses.some(([text]) => text === 'resumed step')));
  assert.equal(renewCalls, 0, 'progress observer must run before the next delivery loop');
  emitOutbox(null);

  const outcome = await promise;
  assert.equal(renewCalls, 1, 'must still invoke immediate renewRun once even after progress event');
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.errorCode, 'mac-agent-lease-expired');
});

test('a2 P1-5: shared session state reader isolates per-caller AbortSignal', async () => {
  let calls = 0;
  let resolveHelper;
  let helperSignalSeen = 'unset';
  const reader = createSessionStateReader({
    execHelperFn: async (_path, _cmd, _payload, opts) => {
      calls += 1;
      helperSignalSeen = opts?.signal ?? null;
      return await new Promise(resolve => { resolveHelper = resolve; });
    }
  });

  const acA = new AbortController();
  const acB = new AbortController();
  const pA = reader.read({ signal: acA.signal });
  const pB = reader.read({ signal: acB.signal });
  assert.equal(calls, 1, 'concurrent callers must coalesce into one helper call');
  assert.equal(helperSignalSeen, null, 'shared helper call must not bind caller A signal');

  acA.abort();
  await assert.rejects(() => pA, err => err?.code === 'ABORT_ERR' || err?.name === 'AbortError');
  assert.equal(acB.signal.aborted, false);

  resolveHelper({ ok: true, locked: false, displayAsleep: false, onConsole: true, ready: true, sampledAtMs: 42 });
  const snapB = await pB;
  assert.equal(snapB.ok, true);
  assert.equal(snapB.ready, true);
  assert.equal(calls, 1, 'helper must still execute only once');
});

test('a2 P1-6: lease renewal failure with nativeAccess attempts desktop stop and isolates slot if unstoppable', async t => {
  for (const stopOk of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), `tensa-a2-lease-stop-${stopOk}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const manual = makeManualClock(400_000, 10_000);
    let locked = false;
    let stops = 0;
    let emitOutbox = () => {};
    const watchStarted = Promise.withResolvers();

    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root),
      thinkingReader: null,
      budgetClock: manual.clock,
      isScreenLocked: async () => locked,
      notify() {},
      driver: {
        async dispatchNewTask({ resolveDelivery }) {
          resolveDelivery?.(root);
          return { ok: true, submitted: true, convId: 'conv-native', started: true, connectedFolder: root };
        },
        async getSidebar() {
          return [{ convId: 'conv-native', status: 'In progress' }];
        },
        async stopConversation() {
          stops += 1;
          return stopOk ? { ok: true, stopped: true } : { ok: false, stopped: false };
        }
      },
      adminClient: {
        paths: { eventsJsonl: join(root, 'events.jsonl') },
        async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
        async renewRun() { return { ok: false, error: 'expired' }; },
        async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
      },
      watchOutbox(_dir, cb) {
        emitOutbox = name => cb('change', name);
        watchStarted.resolve();
        return Object.assign(new EventEmitter(), { close() {} });
      }
    });

    const { ctx } = makeContext(root, {
      permission: 'workspace-exec',
      settings: { platforms: { 'gemini-desktop': { folderAccess: 'workspace', authorizedFolders: [root] } } }
    });
    const promise = backend.execute(ctx);
    await watchStarted.promise;
    await flush(6);

    // Trigger lock -> unlock -> renewRun({ ok: false })
    locked = true;
    emitOutbox(null);
    await flush(6);
    locked = false;
    emitOutbox(null);
    await flush(10);

    const outcome = await promise;
    assert.ok(stops >= 1, `stopOk=${stopOk}: must attempt desktop stop when nativeAccess is active`);
    if (!stopOk) {
      assert.equal(outcome.status, 'cancel_unconfirmed', 'must keep slot isolated when desktop stop cannot be confirmed');
      assert.equal(backend.releaseIsolatedRun(ctx.runId), true);
    } else {
      assert.equal(outcome.status, 'failed', 'must preserve failed status instead of overwriting with interrupted');
      assert.equal(outcome.errorCode, 'mac-agent-lease-expired');
    }
  }
});

test('a2 P2-1: display wake keeper recovers helper after exit while concurrent runs remain active', async () => {
  const spawned = [];
  let now = 1_000;
  const keeper = createDisplayWakeKeeper({
    verifyFn: () => ({ ok: true }),
    nowFn: () => now,
    baseBackoffMs: 10,
    minHealthyRuntimeMs: 60_000,
    spawnFn() {
      const child = new EventEmitter();
      child.stdinEnded = false;
      child.killed = false;
      child.alive = true;
      child.stdin = {
        on() {},
        end() { child.stdinEnded = true; child.alive = false; }
      };
      child.kill = () => { child.killed = true; child.alive = false; };
      child.unref = () => {};
      spawned.push(child);
      return child;
    }
  });

  keeper.acquire('run_A');
  keeper.acquire('run_A');
  assert.equal(keeper.activeCount(), 1);
  assert.equal(spawned.length, 1);

  // Simulate helper hitting its 2h safety cap and exiting while run_A is still active
  now += 2 * 60 * 60_000;
  spawned[0].alive = false;
  spawned[0].emit('exit', 0, null);

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(keeper.activeCount(), 1);
  assert.equal(spawned.length, 2, 'run_A alone must restart the helper');
  assert.equal(spawned[1].alive, true);

  // run_B joins and run_A releases: helper must be alive again for run_B!
  keeper.acquire('run_B');
  keeper.release('run_A');
  assert.equal(keeper.activeCount(), 1);
  assert.equal(spawned.length, 2);
  assert.equal(spawned.at(-1).alive, true, 'restarted helper must be alive while run_B is active');

  keeper.release('run_B');
  assert.equal(keeper.activeCount(), 0);
  assert.equal(spawned.at(-1).stdinEnded, true);
  keeper.dispose();
});

for (const inheritPause of [false, true]) test('a2 P2-5: persistent unknown ends at hard timeout, inherited lock=' + inheritPause, { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tensa-a2-unknown-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manual = makeManualClock(600_000, 10_000);
  let probeFail = false, locked = false;
  let emitOutbox = () => {};
  const watchStarted = Promise.withResolvers();

  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    thinkingReader: null,
    budgetClock: manual.clock,
    isScreenLocked: async () => probeFail
      ? { ok: false, locked: false, displayAsleep: false, onConsole: true, ready: false, error: 'helper-broken' }
      : { ok: true, locked, displayAsleep: false, onConsole: true, ready: !locked },
    notify() {},
    driver: {
      async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conv-unk', started: true }; },
      async getSidebar() { return [{ convId: 'conv-unk', status: 'In progress' }]; },
      async stopConversation() { return { ok: true, stopped: true }; }
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'events.jsonl') },
      async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox(_dir, cb) {
      emitOutbox = name => cb('change', name);
      watchStarted.resolve();
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });

  const { ctx } = makeContext(root, {
    settings: { platforms: { 'gemini-desktop': { hardTimeoutMs: 60_000, idleTimeoutMs: 30_000 } } }
  });
  const promise = backend.execute(ctx);
  await watchStarted.promise;
  await flush(6);

  if (inheritPause) {
    locked = true;
    emitOutbox(null);
    await flush();
    assert.equal(manual.activeTimerCount, 0);
    manual.advance(90_000);
  }
  // Subsequent probes persistently fail (ok: false)
  probeFail = true;
  emitOutbox(null);
  await flush(6);

  if (inheritPause) {
    assert.equal(manual.activeTimerCount, 0);
    manual.advance(-90_000, 60_000); // wall clock rollback cannot extend the cap
    emitOutbox(null);
    await flush();
  }
  assert.equal(manual.activeTimerCount, 1);
  // No outbox event after expiry: the deadline itself has to wake the delivery loop.
  manual.advance(65_000, 65_000);
  assert.equal(manual.activeTimerCount, 0);
  const outcome = await promise;
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.errorCode, 'gemini-hard-timeout');
});

test('a2: session state reader shares inflight promise without stale 12s caching', async () => {
  let calls = 0;
  let resolveFirst;
  const reader = createSessionStateReader({
    execHelperFn: async () => {
      calls += 1;
      if (calls === 1) {
        return await new Promise(r => { resolveFirst = r; });
      }
      return { ok: true, locked: true, displayAsleep: false, onConsole: true, ready: false, sampledAtMs: 2 };
    }
  });

  const p1 = reader.read();
  const p2 = reader.read();
  assert.equal(calls, 1, 'concurrent callers must coalesce inflight snapshot');
  resolveFirst({ ok: true, locked: false, displayAsleep: false, onConsole: true, ready: true, sampledAtMs: 1 });
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.equal(s1.ready, true);
  assert.equal(s2.ready, true);

  const s3 = await reader.read();
  assert.equal(calls, 2, 'must not serve stale 12s cache');
  assert.equal(s3.locked, true);
  assert.equal(s3.ready, false);
});

for (const stage of ['find', 'refind', 'second-image', 'detach-error', 'detach-gate']) {
  test('a2 native media session gate: ' + stage, async () => {
    let blocked = false, finds = 0, leases = 0;
    const calls = [];
    const detach = stage.startsWith('detach');
    const runtime = {
      async ensureIpPreflight() {},
      pasteboard: { async withImageOnPasteboard(img, paste) { leases++; return paste({}); } }
    };
    const { res } = await runNativeMediaTransaction({
      mode: 'new', runtime, args: { images: [{}, {}], connectFolders: detach ? ['/tmp/images'] : null },
      locked: async (_, fn) => fn({}),
      checkSessionGate: async () => blocked ? { ok: false, code: 'screen-locked', uiMutated: false } : null,
      resolveWindow: async () => {
        finds++;
        blocked = stage === 'find' || (stage === 'refind' && finds === 2);
        return { pid: 1, windowId: finds };
      },
      windowTargetPayload: () => ({}), clearCachedWindowIfLost: () => true,
      fallbackPolicy: 'never', formatNativeNeverError: r => r.code, isFallbackSafe: () => false,
      run: async op => {
        calls.push(op);
        if (op === 'prepare' && stage === 'refind' && finds === 1) return { ok: false, uiMutated: false };
        if (op === 'prepare' && detach) {
          blocked = stage === 'detach-gate';
          return { ok: false, code: blocked ? 'prepare-failed' : 'display-asleep',
            folderSelectionAttempted: true, selectedFolder: '/tmp/images', uiMutated: true };
        }
        if (op === 'paste-image') blocked = true;
        return { ok: true, folderForegroundMs: 37 };
      },
      nativeSend: async () => ({ ok: false, code: 'unexpected-send' })
    });
    if (detach) {
      assert.deepEqual(calls, ['prepare']);
      assert.deepEqual(runtime.leftoverFolders.folders, ['/tmp/images']);
    } else if (stage === 'second-image') {
      assert.equal(leases, 1);
      assert.deepEqual(calls, ['prepare', 'paste-image']);
      assert.equal(res.causeCode, 'screen-locked');
      assert.equal(res.code, 'composer-cleanup-required');
      assert.equal(res.pastedCount, 1);
      assert.equal(res.pasteAttempted, true);
      assert.equal(res.uiMutated, true);
      assert.equal(res.folderForegroundMs, 37);
    } else {
      assert.deepEqual(calls, stage === 'find' ? [] : ['prepare']);
      assert.equal(res.code, 'screen-locked');
      assert.equal(res.uiMutated, false);
      assert.equal(res.pastedCount, 0);
      assert.equal(res.pasteAttempted, false);
    }
  });
}

for (const kind of ['reply', 'C1', 'N1', 'media']) {
  test('DONE during final probe prevents native Send: ' + kind, async () => {
    let probes = 0, done = false;
    const calls = [];
    const delivery = new Error('delivery already received');
    const media = kind === 'media';
    const driver = createNativeDriver({
      cachedWindow: { pid: 123, windowId: 234, startUs: 1234 },
      async withGuiLock(fn) { return fn(); },
      async ensureIpPreflight() {},
      pasteboard: { async withImageOnPasteboard(img, paste) { return paste({}); } }
    }, {
      fallbackPolicy: 'never',
      async checkSessionState() {
        if (++probes === (media ? 5 : 3)) done = true;
        return { ok: true, ready: true };
      },
      async runHelper(cmd) {
        calls.push(cmd);
        return cmd === 'send' ? { ok: true, submitted: true } : { ok: true };
      }
    });
    const res = await driver.replyToConversation({
      convId: 'own', text: '[GD:123456-' + kind + '] continue',
      ...(media && { images: [{}] }),
      checkBeforeFollowup() { if (done) throw delivery; }
    }).catch(err => err);
    assert.ok(done);
    assert.deepEqual(calls, media ? ['prepare', 'paste-image'] : []);
    if (media) assert.equal(res.code, 'composer-cleanup-required');
    else assert.equal(res, delivery);
  });
}

for (const desktopDriver of ['auto', 'cua']) {
  for (const reason of ['missing', 'source-mismatch']) {
    test('CUA session fallback ' + desktopDriver + ' ' + reason, async t => {
      const root = mkdtempSync(join(tmpdir(), 'tensa-cua-session-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      let state, sends = 0, calls = 0;
      const reader = createSessionStateReader({
        execHelperFn: async () => { throw Object.assign(Error(reason), {
          code: reason === 'missing' ? 'native-helper-failed' : 'native-helper-untrusted', reason
        }); },
        systemProbe: async () => {
          calls++;
          if (!state) throw Error('no console');
          return { ok: true, locked: false, displayAsleep: false, onConsole: true, ...state };
        }
      });
      const settings = { platforms: { 'gemini-desktop': { desktopDriver } } };
      const backend = createGeminiDesktopBackend({
        paths: getDataPaths(root), sessionStateReader: reader, thinkingReader: null, notify() {},
        probeServices: {
          desktopVersion: async () => '1', cuaInstalled: () => true,
          verifyHelper: () => ({ ok: false, reason }), probeCuaDaemon: async () => ({ windows: [] }),
          guardOptions: { launcherAppPath: root, aiTzFile: join(root, 'tz'), exec: async () => '' }
        },
        adminClient: {
          paths: { eventsJsonl: join(root, 'events.jsonl') },
          async health() { return { ok: true }; },
          async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
          async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
        },
        driver: {
          async dispatchNewTask() {
            sends++;
            throw Object.assign(Error('test dispatch reached'), { code: 'gemini-auth-required' });
          }
        }
      });
      for (const [sample, expected] of [
        [{}, 'gemini-auth-required'], [{ locked: true }, 'screen-locked'],
        [{ onConsole: false }, 'screen-locked'], [{ displayAsleep: true }, 'display-asleep'],
        [null, 'session-state-unknown']
      ]) {
        state = sample;
        const probe = await backend.probe(settings, { forceRefresh: true });
        assert.equal(probe.activeDriver, 'cua');
        assert.equal(probe.available, Boolean(sample), JSON.stringify(probe));
        const { ctx } = makeContext(root, { settings, runId: 'run-' + calls, sessionId: 's-' + calls });
        assert.equal((await backend.execute(ctx)).errorCode, expected);
      }
      assert.equal(sends, 1);
    });
  }
}

for (const kind of ['reply', 'C1', 'N1', 'media', 'tampered']) {
  test('CUA final guard prevents run_script: ' + kind, async t => {
    const queue = new AbortController();
    const { signal } = new AbortController();
    const deliveryReady = new Error('delivery already received');
    const win = { pid: 123, windowId: 234 };
    const text = '[GD:abc-1:' + kind + '] continue';
    let prepared = kind === 'reply' || kind === 'tampered', done = false, submissions = 0;
    const driver = new GuardedCuaDriver({
      async checkSessionState() {
        if (prepared) {
          await Promise.resolve();
          done = true;
          queue.abort();
        }
        return { ok: true, ready: true };
      }
    });
    const lock = t.mock.method(driver.runtime, 'withGuiLock');
    driver.cachedWindow = win;
    driver.ensureIpPreflight = async () => {};
    driver.disableAgentCursor = async () => {};
    driver._confirmSelectedConversation = async () => ({ confirmed: false });
    driver._pasteImagesUnlocked = async () => { prepared = true; return 1; };
    // Keep the real guard and window verification. Only fake the CUA transport.
    t.mock.method(CuaGeminiDriver.prototype, 'callCua', async (tool, args, opts) => {
      if (tool === 'list_windows') {
        return { windows: [{ pid: win.pid, window_id: win.windowId, bounds: { width: 900, height: 700 } }] };
      }
      assert.equal(tool, 'run_script');
      if (args.script.includes(text)) {
        submissions++;
        assert.equal(opts.signal, null);
        return { value: { ok: true, submitted: true } };
      }
      if (kind !== 'media') prepared = true;
      return { value: { ok: true, title: 'task', prepared: true } };
    });
    const result = await dispatchContext.run({ verifyBeforeSend() {
      assert.equal(kind, 'tampered');
      assert.equal(done, true);
      throw deliveryReady;
    } }, () => driver.replyToConversation({
      convId: 'own', text, signal, queueSignal: queue.signal,
      ...(kind !== 'reply' && { taskRoot: '/tasks/abc', shortTag: 'abc' }),
      ...(kind === 'media' && { images: [{}] }),
      checkBeforeFollowup() { if (done && kind !== 'tampered') throw deliveryReady; }
    })).catch(err => err);
    assert.equal(done, true, result?.message);
    assert.equal(submissions, 0);
    assert.equal(lock.mock.calls[0].arguments[1], queue.signal);
    assert.equal(result, deliveryReady);
    assert.equal(result.beforeScript, true);
    assert.notEqual(result.submissionUnconfirmed, true);
  });
}

test('CUA fallback checks session availability across probe-error and axTrusted:false', async t => {
  for (const scenario of [
    { name: 'probe-error', runProbe: async () => { throw Error('probe failed'); }, snap: { ok: false, ready: false }, expectAvailable: false },
    { name: 'ax-untrusted-unknown', runProbe: async () => ({ ok: true, axTrusted: false }), snap: { ok: false, ready: false }, expectAvailable: false },
    { name: 'ax-untrusted-locked', runProbe: async () => ({ ok: true, axTrusted: false }), snap: { ok: true, locked: true, displayAsleep: false, onConsole: true, ready: false }, expectAvailable: true }
  ]) {
    const root = mkdtempSync(join(tmpdir(), `tensa-cua-probe-${scenario.name}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let sessionReads = 0;
    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root), driver: {},
      sessionStateReader: { async read() { sessionReads += 1; return scenario.snap; } },
      adminClient: { async health() { return { ok: true }; } },
      probeServices: {
        desktopVersion: async () => '1', cuaInstalled: () => true,
        verifyHelper: () => ({ ok: true }), runProbe: scenario.runProbe,
        probeCuaDaemon: async () => ({ windows: [] }),
        guardOptions: { launcherAppPath: root, aiTzFile: join(root, 'tz'), exec: async () => '' }
      }
    });
    const result = await backend.probe({ desktopDriver: 'auto' });
    assert.equal(result.activeDriver, 'cua', scenario.name);
    assert.equal(sessionReads, 1, scenario.name);
    assert.equal(result.available, scenario.expectAvailable, scenario.name);
    assert.equal(result.checks.sessionState.ok, scenario.snap.ok, scenario.name);
    if (!scenario.expectAvailable) assert.match(result.error, /session-state-unknown/, scenario.name);
  }
});
