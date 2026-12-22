import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { join } from 'node:path';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { dispatchJournal } from '../src/backends/gemini-desktop/dispatch-journal.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

function assertAbortError(err) {
  assert.ok(err instanceof Error, `expected Error, got ${typeof err}`);
  assert.equal(err.name, 'AbortError');
  assert.equal(err.code, 'ABORT_ERR');
}

test('withGuiLock preserves FIFO ordering and mutual exclusion', async () => {
  const driver = new CuaGeminiDriver();
  const gate1 = deferred();
  const gate2 = deferred();
  const events = [];
  let active = 0;

  const p1 = driver.withGuiLock(async () => {
    active += 1;
    assert.equal(active, 1);
    events.push('start-1');
    await gate1.promise;
    events.push('end-1');
    active -= 1;
    return 'r1';
  });

  const p2 = driver.withGuiLock(async () => {
    active += 1;
    assert.equal(active, 1);
    events.push('start-2');
    await gate2.promise;
    events.push('end-2');
    active -= 1;
    return 'r2';
  });

  const p3 = driver.withGuiLock(async () => {
    active += 1;
    assert.equal(active, 1);
    events.push('start-3');
    events.push('end-3');
    active -= 1;
    return 'r3';
  });

  await flushMicrotasks();
  assert.deepEqual(events, ['start-1']);

  gate1.resolve();
  await flushMicrotasks();
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2']);

  gate2.resolve();
  assert.deepEqual(await Promise.all([p1, p2, p3]), ['r1', 'r2', 'r3']);
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
});

test('withGuiLock rejects immediately on pre-aborted signal without calling fn or leaking listeners', async () => {
  const driver = new CuaGeminiDriver();

  // Idle lock
  const acIdle = new AbortController();
  acIdle.abort('already-cancelled');
  let calledIdle = false;
  await assert.rejects(
    driver.withGuiLock(() => {
      calledIdle = true;
      return 'nope';
    }, acIdle.signal),
    err => {
      assertAbortError(err);
      assert.equal(err.cause, 'already-cancelled');
      return true;
    }
  );
  assert.equal(calledIdle, false);
  assert.equal(getEventListeners(acIdle.signal, 'abort').length, 0);

  // Busy lock
  const hold = deferred();
  const active = driver.withGuiLock(() => hold.promise);
  const acBusy = new AbortController();
  acBusy.abort();
  let calledBusy = false;
  await assert.rejects(
    driver.withGuiLock(() => {
      calledBusy = true;
    }, acBusy.signal),
    err => {
      assertAbortError(err);
      return true;
    }
  );
  assert.equal(calledBusy, false);
  assert.equal(getEventListeners(acBusy.signal, 'abort').length, 0);

  hold.resolve('done');
  assert.equal(await active, 'done');
});

test('withGuiLock cancels head, middle, and tail waiters promptly without calling fn or disturbing active op', async () => {
  const driver = new CuaGeminiDriver();
  const hold = deferred();
  const executed = [];
  const abortedCalled = [];

  const acHead = new AbortController();
  const acMid = new AbortController();
  const acTail = new AbortController();
  const acKeep1 = new AbortController();
  const acKeep2 = new AbortController();

  const pActive = driver.withGuiLock(async () => {
    executed.push('active');
    await hold.promise;
    return 'active-ok';
  });

  const pHead = driver.withGuiLock(() => {
    abortedCalled.push('head');
  }, acHead.signal);

  const pKeep1 = driver.withGuiLock(() => {
    executed.push('keep1');
    assert.equal(getEventListeners(acKeep1.signal, 'abort').length, 0);
    return 'keep1-ok';
  }, acKeep1.signal);

  const pMid = driver.withGuiLock(() => {
    abortedCalled.push('mid');
  }, acMid.signal);

  const pKeep2 = driver.withGuiLock(() => {
    executed.push('keep2');
    assert.equal(getEventListeners(acKeep2.signal, 'abort').length, 0);
    return 'keep2-ok';
  }, acKeep2.signal);

  const pTail = driver.withGuiLock(() => {
    abortedCalled.push('tail');
  }, acTail.signal);

  assert.equal(getEventListeners(acHead.signal, 'abort').length, 1);
  assert.equal(getEventListeners(acMid.signal, 'abort').length, 1);
  assert.equal(getEventListeners(acTail.signal, 'abort').length, 1);
  assert.equal(getEventListeners(acKeep1.signal, 'abort').length, 1);
  assert.equal(getEventListeners(acKeep2.signal, 'abort').length, 1);

  // Abort head, middle, and tail while active op is still holding the lock
  acHead.abort();
  acMid.abort();
  acTail.abort();

  await assert.rejects(pHead, err => { assertAbortError(err); return true; });
  await assert.rejects(pMid, err => { assertAbortError(err); return true; });
  await assert.rejects(pTail, err => { assertAbortError(err); return true; });

  assert.equal(getEventListeners(acHead.signal, 'abort').length, 0);
  assert.equal(getEventListeners(acMid.signal, 'abort').length, 0);
  assert.equal(getEventListeners(acTail.signal, 'abort').length, 0);
  assert.deepEqual(executed, ['active']);
  assert.deepEqual(abortedCalled, []);

  // Release active op: only keep1 and keep2 run in FIFO order
  hold.resolve();
  assert.deepEqual(await Promise.all([pActive, pKeep1, pKeep2]), ['active-ok', 'keep1-ok', 'keep2-ok']);
  assert.deepEqual(executed, ['active', 'keep1', 'keep2']);
  assert.deepEqual(abortedCalled, []);
  assert.equal(getEventListeners(acKeep1.signal, 'abort').length, 0);
  assert.equal(getEventListeners(acKeep2.signal, 'abort').length, 0);
});

test('withGuiLock does not release lock early when signal aborts after fn has entered', async () => {
  const driver = new CuaGeminiDriver();
  const gate1 = deferred();
  const gate2 = deferred();
  const order = [];

  const ac1 = new AbortController();
  const ac2 = new AbortController();

  const p1 = driver.withGuiLock(async () => {
    order.push('enter-1');
    await gate1.promise;
    order.push('exit-1');
    return '1';
  }, ac1.signal);

  const p2 = driver.withGuiLock(async () => {
    order.push('enter-2');
    await gate2.promise;
    order.push('exit-2');
    return '2';
  }, ac2.signal);

  const p3 = driver.withGuiLock(async () => {
    order.push('enter-3');
    return '3';
  });

  await flushMicrotasks();
  assert.deepEqual(order, ['enter-1']);
  assert.equal(getEventListeners(ac1.signal, 'abort').length, 0);

  // Abort p1 AFTER it has entered fn1 -> must NOT release lock early
  ac1.abort();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, ['enter-1']);

  // Finish p1 -> p2 enters
  gate1.resolve();
  assert.equal(await p1, '1');
  await flushMicrotasks();
  assert.deepEqual(order, ['enter-1', 'exit-1', 'enter-2']);
  assert.equal(getEventListeners(ac2.signal, 'abort').length, 0);

  // Abort p2 AFTER it has entered fn2 -> must NOT let p3 overtake p2
  ac2.abort();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, ['enter-1', 'exit-1', 'enter-2']);

  gate2.resolve();
  assert.deepEqual(await Promise.all([p2, p3]), ['2', '3']);
  assert.deepEqual(order, ['enter-1', 'exit-1', 'enter-2', 'exit-2', 'enter-3']);
});

test('withGuiLock recovers cleanly when active fn throws synchronously or rejects asynchronously', async () => {
  const driver = new CuaGeminiDriver();
  const order = [];

  const p1 = driver.withGuiLock(() => {
    order.push('sync-throw');
    throw new Error('boom-sync');
  });

  const p2 = driver.withGuiLock(async () => {
    order.push('async-reject');
    await flushMicrotasks();
    throw new Error('boom-async');
  });

  const p3 = driver.withGuiLock(async () => {
    order.push('ok');
    return 42;
  });

  await assert.rejects(p1, /boom-sync/);
  await assert.rejects(p2, /boom-async/);
  assert.equal(await p3, 42);
  assert.deepEqual(order, ['sync-throw', 'async-reject', 'ok']);
});

test('withGuiLock handles new requests arriving while queued and during interleaved cancellations', async () => {
  const driver = new CuaGeminiDriver();
  const gate1 = deferred();
  const gate3 = deferred();
  const order = [];

  const p1 = driver.withGuiLock(async () => {
    order.push('op1');
    await gate1.promise;
    return 'op1';
  });

  const ac2 = new AbortController();
  const p2 = driver.withGuiLock(() => {
    order.push('op2');
  }, ac2.signal);

  const p3 = driver.withGuiLock(async () => {
    order.push('op3');
    await gate3.promise;
    return 'op3';
  });

  ac2.abort();
  await assert.rejects(p2, err => { assertAbortError(err); return true; });

  // New requests arrive while op1 is still running
  const ac4 = new AbortController();
  const p4 = driver.withGuiLock(() => {
    order.push('op4');
  }, ac4.signal);

  const p5 = driver.withGuiLock(async () => {
    order.push('op5');
    return 'op5';
  });

  ac4.abort();
  await assert.rejects(p4, err => { assertAbortError(err); return true; });

  gate1.resolve();
  await flushMicrotasks();
  assert.deepEqual(order, ['op1', 'op3']);

  // Another request arrives while op3 is running
  const p6 = driver.withGuiLock(async () => {
    order.push('op6');
    return 'op6';
  });

  gate3.resolve();
  assert.deepEqual(await Promise.all([p1, p3, p5, p6]), ['op1', 'op3', 'op5', 'op6']);
  assert.deepEqual(order, ['op1', 'op3', 'op5', 'op6']);
});

test('withGuiLock preserves measure("lockMs") per AsyncLocalStorage journal and skips cancelled waiters', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gui-lock-journal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const makeJournal = name => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return dispatchJournal(dir, { sessionId: name, runId: name }, Date.now());
  };

  const driver = new CuaGeminiDriver();
  const j1 = makeJournal('j1');
  const j2 = makeJournal('j2');
  const j3 = makeJournal('j3');
  const hold = deferred();

  const p1 = j1.run(() => driver.withGuiLock(async () => {
    await hold.promise;
    return 'j1';
  }));

  const ac3 = new AbortController();
  const p3 = j3.run(() => driver.withGuiLock(() => 'j3', ac3.signal));
  const p2 = j2.run(() => driver.withGuiLock(() => 'j2'));

  await new Promise(resolve => setTimeout(resolve, 25));
  ac3.abort();
  await assert.rejects(p3, err => { assertAbortError(err); return true; });

  hold.resolve();
  assert.deepEqual(await Promise.all([p1, p2]), ['j1', 'j2']);
  assert.ok(j2.metrics.lockMs >= 15, `expected j2.metrics.lockMs >= 15, got ${j2.metrics.lockMs}`);
  assert.equal(j3.metrics.lockMs, 0);
  assert.ok(j1.metrics.lockMs < j2.metrics.lockMs, `expected j1.lockMs (${j1.metrics.lockMs}) < j2.lockMs (${j2.metrics.lockMs})`);
});

test('driver call sites wire signal into withGuiLock and reject while queued without touching GUI or preflight', async () => {
  let preflightCalls = 0;
  let cuaCalls = 0;
  let execCalls = 0;
  const driver = new CuaGeminiDriver({
    checkPreflight: async () => {
      preflightCalls += 1;
      return { ok: true, launcherAppPath: '/tmp/Custom Gemini.app', tz: 'America/Los_Angeles', checkedAt: Date.now() };
    }
  });
  driver.callCua = async () => {
    cuaCalls += 1;
    throw new Error('callCua must not be invoked for cancelled waiter');
  };
  driver._execScriptUnlocked = async () => {
    execCalls += 1;
    throw new Error('_execScriptUnlocked must not be invoked for cancelled waiter');
  };

  const hold = deferred();
  const active = driver.withGuiLock(() => hold.promise);

  const cases = [
    {
      name: 'runLockedScript',
      run: signal => driver.runLockedScript('return 1;', { signal }),
      expectThrow: true
    },
    {
      name: 'getSidebar',
      run: signal => driver.getSidebar({ signal }),
      expectThrow: true
    },
    {
      name: 'dispatchNewTask (text)',
      run: signal => driver.dispatchNewTask({ text: 'hello', signal }),
      expectThrow: true
    },
    {
      name: 'dispatchNewTask (images)',
      run: signal => driver.dispatchNewTask({ text: 'hello', images: [{ relPath: 'a.png' }], signal }),
      expectThrow: true
    },
    {
      name: 'replyToConversation (task-bound text)',
      run: signal => driver.replyToConversation({ convId: 'c1', text: 'hi', shortTag: 'tag1', taskRoot: '/tmp/task', signal }),
      expectThrow: true
    },
    {
      name: 'replyToConversation (generic)',
      run: signal => driver.replyToConversation({ convId: 'c1', text: 'hi', signal }),
      expectThrow: true
    },
    {
      name: 'replyToConversation (images)',
      run: signal => driver.replyToConversation({ convId: 'c1', text: 'hi', images: [{ relPath: 'a.png' }], signal }),
      expectThrow: true
    },
    {
      name: 'inspectConversation',
      run: signal => driver.inspectConversation({ convId: 'c1', signal }),
      expectThrow: true
    },
    {
      name: 'detachVisionFolder',
      run: signal => driver.detachVisionFolder({ convId: 'c1', shortTag: 'tag1', taskRoot: '/tmp/task', folder: 'imgs', signal }),
      expectThrow: true
    },
    {
      name: 'stopConversation',
      run: signal => driver.stopConversation({ convId: 'c1', signal }),
      expectThrow: false
    }
  ];

  const pending = cases.map(c => {
    const ac = new AbortController();
    return { ...c, ac, promise: c.run(ac.signal) };
  });

  for (const item of pending) {
    assert.equal(getEventListeners(item.ac.signal, 'abort').length, 1, `${item.name} should register abort listener`);
  }

  // Abort all queued operations while the lock is still held
  for (const item of pending) {
    item.ac.abort();
  }

  for (const item of pending) {
    if (item.expectThrow) {
      await assert.rejects(item.promise, err => {
        assertAbortError(err);
        return true;
      }, `${item.name} should reject with AbortError`);
    } else {
      const res = await item.promise;
      assert.equal(res.ok, false);
      assert.equal(res.code, 'ABORT_ERR');
    }
    assert.equal(getEventListeners(item.ac.signal, 'abort').length, 0, `${item.name} should clean up abort listener`);
  }

  assert.equal(preflightCalls, 0);
  assert.equal(cuaCalls, 0);
  assert.equal(execCalls, 0);

  hold.resolve('released');
  assert.equal(await active, 'released');
});

test('requireVisionFolder rejects missing, blank, or image-conflicting folder before locking or UI calls', async () => {
  let lockCalls = 0;
  let preflightCalls = 0;
  let execCalls = 0;
  let cuaCalls = 0;
  const driver = new CuaGeminiDriver({
    checkPreflight: async () => {
      preflightCalls += 1;
      return { ok: true, launcherAppPath: '/tmp/Custom Gemini.app', tz: 'America/Los_Angeles', checkedAt: Date.now() };
    }
  });
  const origLock = driver.withGuiLock.bind(driver);
  driver.withGuiLock = (...args) => {
    lockCalls += 1;
    return origLock(...args);
  };
  driver._execScriptUnlocked = async () => {
    execCalls += 1;
    throw new Error('must not run script');
  };
  driver.callCua = async () => {
    cuaCalls += 1;
    throw new Error('must not call cua');
  };

  // Hold the lock directly so any attempt to acquire it would block forever
  const hold = deferred();
  const owner = origLock(() => hold.promise);

  const invalidCases = [
    { label: 'missing visionFolder', extra: { requireVisionFolder: true } },
    { label: 'empty visionFolder', extra: { requireVisionFolder: true, visionFolder: '' } },
    { label: 'whitespace visionFolder', extra: { requireVisionFolder: true, visionFolder: '   \t\n ' } },
    { label: 'non-empty images with requireVisionFolder', extra: { requireVisionFolder: true, visionFolder: '/tmp/relay', images: [{ relPath: 'a.png' }] } }
  ];

  for (const { label, extra } of invalidCases) {
    await assert.rejects(
      driver.dispatchNewTask({ text: 'hello', ...extra }),
      err => {
        assert.equal(err?.code, 'vision-unconfirmed', `dispatchNewTask (${label})`);
        return true;
      }
    );

    const replyRes = await driver.replyToConversation({ convId: 'c1', text: 'hi', ...extra });
    assert.equal(replyRes.ok, false, `replyToConversation (${label})`);
    assert.equal(replyRes.code, 'vision-unconfirmed', `replyToConversation (${label})`);
    assert.equal(typeof replyRes.error, 'string');
    assert.ok(replyRes.error.length > 0);
  }

  assert.equal(lockCalls, 0);
  assert.equal(preflightCalls, 0);
  assert.equal(execCalls, 0);
  assert.equal(cuaCalls, 0);

  hold.resolve('done');
  await owner;
});

test('requireVisionFolder guard does not break normal attachments, keepFolder, or valid relay flows', async () => {
  const driver = new CuaGeminiDriver();
  const routed = [];
  driver._dispatchNewTaskWithImages = async args => {
    routed.push({ fn: '_dispatchNewTaskWithImages', requireVisionFolder: args.requireVisionFolder, visionFolder: args.visionFolder, images: args.images.length });
    return { ok: true, submitted: true };
  };
  driver._replyWithImages = async args => {
    routed.push({ fn: '_replyWithImages', requireVisionFolder: args.requireVisionFolder, visionFolder: args.visionFolder, images: args.images.length });
    return { ok: true, submitted: true };
  };
  driver._runOnConversation = async () => {
    routed.push({ fn: '_runOnConversation' });
    return { ok: true, submitted: true };
  };

  // Normal inline attachments
  await driver.dispatchNewTask({ text: 'img', images: [{ relPath: 'a.png' }] });
  await driver.replyToConversation({ convId: 'c1', text: 'img', images: [{ relPath: 'a.png' }] });

  // keepFolder follow-up without visionFolder
  await driver.replyToConversation({ convId: 'c1', text: 'keep', keepFolder: '/tmp/relay' });

  // Valid required vision folder relay flow
  await driver.dispatchNewTask({ text: 'relay', requireVisionFolder: true, visionFolder: '/tmp/relay', images: [] });
  await driver.replyToConversation({ convId: 'c1', text: 'relay', requireVisionFolder: true, visionFolder: '/tmp/relay', images: [] });

  assert.deepEqual(routed, [
    { fn: '_dispatchNewTaskWithImages', requireVisionFolder: false, visionFolder: '', images: 1 },
    { fn: '_replyWithImages', requireVisionFolder: false, visionFolder: '', images: 1 },
    { fn: '_runOnConversation' },
    { fn: '_dispatchNewTaskWithImages', requireVisionFolder: true, visionFolder: '/tmp/relay', images: 0 },
    { fn: '_replyWithImages', requireVisionFolder: true, visionFolder: '/tmp/relay', images: 0 }
  ]);
});

test('slow dispatch announces the GUI queue once and clears it on grant without affecting FIFO', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'], now:1000});
  const driver = new CuaGeminiDriver();
  const hold = deferred();
  const messages = [];
  const active = driver.withGuiLock(() => hold.promise);
  driver.ensureIpPreflight = async () => {};
  driver._execScriptUnlocked = async () => ({ok:true,submitted:true});
  const task = driver.dispatchNewTask({text:'qa', onStatus:s => messages.push(s)});
  t.mock.timers.tick(899);
  assert.deepEqual(messages, []);
  t.mock.timers.tick(4000);
  assert.deepEqual(messages, ['正在等待 Gemini 窗口空闲…']);
  hold.resolve();
  await active;
  assert.ok((await task).submitted);
  t.mock.timers.tick(5000);
  assert.deepEqual(messages, ['正在等待 Gemini 窗口空闲…','正在核对 Gemini 会话…']);
});

test('cancelled and short GUI waits never publish stale queue messages', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const driver = new CuaGeminiDriver();
  const hold = deferred();
  const active = driver.withGuiLock(() => hold.promise);
  const signal = new AbortController();
  const messages = [];
  const cancelled = driver.withGuiLock(() => assert.fail(), signal.signal, s => messages.push(s));
  const next = driver.withGuiLock(() => 1, null, s => messages.push(s));
  signal.abort();
  await assert.rejects(cancelled, {name:'AbortError'});
  hold.resolve();
  await active;
  assert.equal(await next, 1);
  t.mock.timers.tick(5000);
  assert.deepEqual(messages, []);
});

for (const native of [false, true]) {
  for (const op of ['getSidebar', 'inspectConversation']) {
    test(`${native ? 'native' : 'CUA'} ${op}: delivery withdraws a queued probe but never interrupts admitted GUI work`, async () => {
      const gui = new CuaGeminiDriver();
      gui.cachedWindow = { pid: 99, windowId: 101 };
      const entered = deferred(), finish = deferred();
      const run = new AbortController(), current = new AbortController(), next = new AbortController();
      const opts = probe => ({ convId: 'target', signal: run.signal, queueSignal: AbortSignal.any([run.signal, probe.signal]) });
      let calls = 0;
      const read = async ({ signal }) => {
        calls++;
        entered.resolve(signal);
        await finish.promise;
        return { ok: true, selectedConvId: 'target', md: '' };
      };
      gui._execScriptUnlocked = async (_, opts) => (await read(opts)).md;
      gui._runOnConversationUnlocked = read;
      const driver = native ? createNativeDriver(gui, { runHelper: (_, args, opts) => read(opts) }) : gui;
      const active = driver[op](opts(current));
      const activeSignal = await entered.promise;
      const queued = driver[op](opts(next));
      let passed = false;
      const peer = gui.withGuiLock(() => { passed = true; });
      current.abort();
      next.abort();
      await assert.rejects(queued, { name: 'AbortError' });
      assert.equal(activeSignal, run.signal);
      assert.equal(activeSignal.aborted, false);
      assert.equal(passed, false);
      finish.resolve();
      await Promise.all([active, peer]);
      assert.equal(passed, true);
      assert.equal(calls, 1);
      assert.equal(gui._guiWaiters.length, 0);
    });
  }
}
