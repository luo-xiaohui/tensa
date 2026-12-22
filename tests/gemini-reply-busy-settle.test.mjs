// R7.8: concurrent image replies. After switching to the target conversation, the previous
// chat's Stop control may linger for a moment. Offline, virtual-clock before/after timing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const TASK_ROOT = '/tmp/gemini/s-abc123';
const TAG = 'abc123';
const HEADING = `- [12] AXHeading ([GD:${TAG}-a421fd] 请立即用 @mac-agent-host 读取续聊任务书 ${TASK_ROOT}/turn-2-a421fd/TASK.md，严格按要求执行。)`;
const TITLES = { target: '目标任务', other: '其他任务' };
function world({ transientMs, selected = 'other', genuineBusyUntil = -1, driftAt = Infinity, settleMs, confirmSelected = false }) {
  let time = 0;
  let seq = 0;
  const timers = [];
  const vsleep = ms => new Promise(resolve => timers.push({ at: time + Math.max(0, ms), seq: seq++, resolve }));
  const gui = { selected, switchedAt: -Infinity, clicks: [], pastes: 0, sends: [], attempts: 0 };
  const top = () => {
    const conv = gui.selected;
    const title = conv === 'target' && time >= driftAt ? '别人的会话' : TITLES[conv];
    const busy = conv === 'other' || time - gui.switchedAt < transientMs || time < genuineBusyUntil;
    return [`- AXWindow "Gemini — ${title}"`, '- [2] AXTextArea (输入回复) value=""',
      busy ? '- [6] AXButton (停止回应)' : '- [5] AXButton (发送消息)'].join('\n');
  };
  const sidebar = () => ['target', 'other'].map((id, i) =>
    `- [${8 + i}] AXButton (${TITLES[id]}) [id=sidebar.conversation.${id}${gui.selected === id ? ' selected' : ''}]`).join('\n');
  const app = {
    async getState({ query }) {
      if (query === TAG) return { tree_markdown: gui.selected === 'target' ? HEADING : '' };
      if (query === 'AXButton') return { tree_markdown: sidebar() };
      return { tree_markdown: top() };
    },
    async click(i) {
      gui.clicks.push(i);
      const id = i === 8 ? 'target' : i === 9 ? 'other' : null;
      if (id && id !== gui.selected) { gui.selected = id; gui.switchedAt = time; }
    }
  };
  const driver = new CuaGeminiDriver({
    autoLaunch: false, sleep: vsleep, now: () => time, replyBusySettleMs: settleMs,
    checkPreflight: async () => ({ ok: true, checkedAt: time }),
    readSelectedConversation: async () => confirmSelected && gui.selected === 'target'
      ? { ok: true, convId: 'target', windowId: 202, windowTitle: `Gemini — ${TITLES.target}` } : null
  });
  driver.cursorDisabled = true;
  driver.cachedWindow = { pid: 101, windowId: 202 };
  driver._pasteImagesUnlocked = async ({ images }) => { gui.pastes++; return images.length; };
  driver._execScriptUnlocked = async (js, opts) => {
    if (opts.submitsPrompt) { gui.sends.push(time); return { ok: true, submitted: true }; }
    return new AsyncFunction('app', 'cua', '__gdJustLaunched', 'Date', js)(app, { sleep: vsleep }, false, {now: () => time});
  };
  // Discrete-event loop: flush pending work, then advance to the next virtual timer.
  const run = async promise => {
    let done = false;
    const tracked = promise.finally(() => { done = true; });
    for (let idle = 0; !done;) {
      await new Promise(resolve => setImmediate(resolve));
      if (done) break;
      if (!timers.length) { if (++idle > 50) throw new Error('virtual deadlock'); continue; }
      idle = 0;
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = timers.shift();
      time = Math.max(time, next.at);
      next.resolve();
    }
    return tracked;
  };
  const reply = () => {
    gui.attempts++;
    return driver.replyToConversation({
      convId: 'target', shortTag: TAG, taskRoot: TASK_ROOT, text: 'next',
      images: [{ relPath: 'a.png' }]
    });
  };
  return { driver, gui, vsleep, run, reply, now: () => time };
}

// Mirrors the turn>1 loop in index.mjs: up to 3 retries on conversation-busy, 2.5 s apart.
async function resumeLike(w) {
  let rep = await w.reply();
  for (let retry = 1; !rep?.ok && rep?.code === 'conversation-busy' && retry <= 3; retry++) {
    await w.vsleep(2500);
    rep = await w.reply();
  }
  return rep;
}

async function concurrent({ settleMs, transientMs = 1500 }) {
  // Task B queues for the GUI lock right after A, works 14 s in its own (running) chat.
  const w = world({ transientMs, settleMs });
  const lockWaits = [];
  const origLock = w.driver.withGuiLock.bind(w.driver);
  w.driver.withGuiLock = (fn, signal) => {
    const queued = w.now();
    return origLock(() => { lockWaits.push(w.now() - queued); return fn(); }, signal);
  };
  const a = resumeLike(w);
  const b = w.driver.withGuiLock(async () => {
    w.gui.selected = 'other';
    await w.vsleep(14_000);
    return w.now();
  });
  const [rep, bDone] = await w.run(Promise.all([a, b]));
  return { rep, sentAt: w.gui.sends[0], bDone, attempts: w.gui.attempts, pastes: w.gui.pastes, lockWaits };
}

test('a waiting peer takes priority over settling a newly selected conversation', async () => {
  const before = await concurrent({settleMs:0,transientMs:350});
  const after = await concurrent({transientMs:350});
  assert.ok(before.rep.submitted && after.rep.submitted);
  assert.equal(after.bDone, before.bDone);
  assert.equal(after.bDone, 14000);
  assert.equal(after.attempts, 2);
  assert.equal(after.pastes, 1);
  assert.ok(after.sentAt < before.sentAt);
  console.log('peer queued, 350ms transient', {before,after});
});

test('R7.8: a genuinely running target still yields within the bound, without paste or send', async () => {
  const w = world({ transientMs: 0, genuineBusyUntil: 60_000, settleMs: 1800 });
  const rep = await w.run(w.reply());
  assert.equal(rep.code, 'conversation-busy');
  assert.equal(rep.busySettled, 'timeout');
  assert.equal(w.gui.pastes, 0);
  assert.equal(w.gui.sends.length, 0);
  assert.deepEqual(w.gui.clicks, [8], 'only the sidebar switch, nothing clicked while waiting');
  assert.ok(w.now() <= 1800 + 250, `held ${w.now()} ms`);
});

test('R7.8: identity drift during the wait stops at once and keeps the busy yield', async () => {
  const w = world({ transientMs: 2000, driftAt: 600, settleMs: 1800 });
  const rep = await w.run(w.reply());
  assert.equal(rep.code, 'conversation-busy');
  assert.equal(rep.busySettled, 'drift');
  assert.equal(w.gui.pastes, 0);
  assert.equal(w.gui.sends.length, 0);
  assert.ok(w.now() < 1500);
});

test('R7.8: no switch (fast path) keeps the immediate busy result', async () => {
  const w = world({ transientMs: 0, selected: 'target', genuineBusyUntil: 60_000, settleMs: 1800, confirmSelected: true });
  const rep = await w.run(w.reply());
  assert.equal(rep.code, 'conversation-busy');
  assert.equal(rep.busySettled, undefined);
  assert.deepEqual(w.gui.clicks, []);
  assert.equal(w.gui.pastes, 0);
  assert.ok(w.now() < 500, `waited ${w.now()} ms`);
});

test('a sidebar lookup without a click must not hold the lock on a busy target', async () => {
  const w = world({transientMs:0,selected:'target',genuineBusyUntil:60_000,confirmSelected:false});
  const rep = await w.run(w.reply());
  assert.equal(rep.code, 'conversation-busy');
  assert.deepEqual(w.gui.clicks, []);
  assert.ok(w.now() < 500);
  assert.equal(w.gui.pastes, 0);
});

test('the default recovers a brief Stop flash and yields to the peer on real work', async () => {
  const transient = world({transientMs:350});
  assert.ok((await transient.run(transient.reply())).submitted);
  assert.equal(transient.gui.attempts, 1);
  assert.equal(transient.gui.pastes, 1);
  const busy = world({transientMs: 0, genuineBusyUntil: 60_000});
  const res = await busy.run(busy.reply());
  assert.equal(res.code, 'conversation-busy');
  assert.equal(busy.gui.pastes, 0);
  assert.ok(busy.now() <= 500);
});
