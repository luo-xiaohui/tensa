import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeDriver, NATIVE_SWIFT_SOURCE } from '../src/backends/gemini-desktop/native-driver.mjs';
import { parseSidebar, parseConversationState } from '../src/backends/gemini-desktop/ax-parsers.mjs';

const SIDEBAR = [
  '- [0] AXButton (Old task) [id=sidebar.conversation.old selected]',
  '- [1] AXTextArea (Assign a task)'
].join('\n');
const AFTER = [
  '- [0] AXButton (New [GD:t1], In progress) [id=sidebar.conversation.new1]',
  '- [1] AXButton (Old task) [id=sidebar.conversation.old]',
  '- [2] AXButton (Stop response) [id=stop_button]'
].join('\n');

function fakeRuntime() {
  const calls = [];
  let locks = 0;
  const fb = {
    autoLaunch: true,
    cachedWindow: { pid: 42, windowId: 7 },
    calls,
    get locks() { return locks; },
    async withGuiLock(fn) { locks++; calls.push('lock'); return fn(); },
    async ensureIpPreflight() { calls.push('preflight'); return { ok: true }; },
    async findMainWindow() { calls.push('findMainWindow'); return { pid: 42, windowId: 7 }; },
    async listGeminiPids() { calls.push('listGeminiPids'); return [42]; },
    async dispatchNewTask() { calls.push('fb.dispatchNewTask'); return { ok: true, submitted: true, backend: 'unexpected' }; },
    async replyToConversation() { calls.push('fb.replyToConversation'); return { ok: true, submitted: true, backend: 'unexpected' }; },
    async inspectConversation() { calls.push('fb.inspectConversation'); return { ok: true, parsed: {}, backend: 'unexpected' }; },
    async stopConversation() { calls.push('fb.stopConversation'); return { ok: true, backend: 'unexpected' }; },
    async getSidebar() { calls.push('fb.getSidebar'); return []; }
  };
  return fb;
}

/** Scripted helper: map command -> array of responses (or functions). Records every call. */
function fakeHelper(script) {
  const log = [];
  const runHelper = async (cmd, args) => {
    log.push({ cmd, args });
    const q = script[cmd];
    const next = Array.isArray(q) ? (q.length > 1 ? q.shift() : q[0]) : q;
    if (typeof next === 'function') return next(args);
    if (next instanceof Error) throw next;
    return structuredClone(next);
  };
  return { runHelper, log };
}

const snap = (md, extra = {}) => ({ ok: true, md, selectedConvId: (/id=sidebar\.conversation\.(\S+) selected/.exec(md) || [])[1] || '', hasStop: /stop_button/.test(md), draftLength: 0, attachments: 0, ...extra });
const opts = h => ({ runHelper: h.runHelper, identityTimeoutMs: 50, identityIntervalMs: 1, sleep: async () => {} });

test('new task: lock + preflight reused, sent once, identity resolved', async () => {
  const fb = fakeRuntime();
  const h = fakeHelper({ snapshot: [snap(SIDEBAR), snap(AFTER)], send: { ok: true, submitted: true, sendState: 'confirmed', started: true } });
  const d = createNativeDriver(fb, opts(h));
  const res = await d.dispatchNewTask({ text: 'hello', shortTag: 't1' });
  assert.equal(res.ok, true);
  assert.equal(res.convId, 'new1');
  assert.equal(res.identityPending, false);
  assert.deepEqual(res.beforeIds, ['old']);
  assert.deepEqual(fb.calls.slice(0, 2), ['lock', 'preflight']);
  assert.equal(h.log.filter(c => c.cmd === 'send').length, 1);
  assert.equal(h.log.find(c => c.cmd === 'send').args.mode, 'new');
  assert.ok(!fb.calls.includes('fb.dispatchNewTask'));
});

test('send-unknown is never retried and never falls back', async () => {
  for (const sendResult of [
    { ok: false, phase: 'after-send', code: 'send-unknown', sendState: 'unknown', submissionUnconfirmed: true },
    new Error('helper crashed')
  ]) {
    const fb = fakeRuntime();
    const h = fakeHelper({ snapshot: snap(SIDEBAR), send: sendResult });
    const d = createNativeDriver(fb, opts(h));
    await assert.rejects(d.dispatchNewTask({ text: 'x' }), err => err.code === 'send-unknown' && err.submissionUnconfirmed === true);
    assert.equal(h.log.filter(c => c.cmd === 'send').length, 1);
    assert.ok(!fb.calls.includes('fb.dispatchNewTask'));
  }
});

test('reply send-unknown: one send, no replay', async () => {
  const fb = fakeRuntime();
  const h = fakeHelper({ snapshot: snap(SIDEBAR), send: { ok: false, phase: 'after-send', code: 'send-unknown', sendState: 'unknown' } });
  const d = createNativeDriver(fb, opts(h));
  await assert.rejects(d.replyToConversation({ convId: 'old', text: 'go on' }), { code: 'send-unknown' });
  assert.equal(h.log.filter(c => c.cmd === 'send').length, 1);
  assert.ok(!fb.calls.includes('fb.replyToConversation'));
});

test('unconfirmed sidebar navigation never replays the reply or advances from prepare to Send', async () => {
  for (const command of ['prepare', 'send']) {
    const fb = fakeRuntime();
    const h = fakeHelper({ [command]: {
      ok: false, code: 'selection-unconfirmed', phase: 'before-send', submitted: false,
      uiMutated: true, navigationAttempted: true, fallbackSafe: false
    } });
    const result = await createNativeDriver(fb, opts(h)).replyToConversation({
      convId: 'wanted', text: 'continue', onSubmitted: assert.fail,
      ...(command === 'prepare' && { images: [{ relPath: 'a.png' }] })
    });
    assert.equal(result.code, 'selection-unconfirmed');
    assert.equal(result.submitted, false);
    assert.equal(result.uiMutated, true);
    assert.deepEqual(h.log.map(c => c.cmd), [command]);
    assert.ok(!fb.calls.includes('fb.replyToConversation'));
  }
});

test('user draft and attachments are protected (no send, no fallback)', async () => {
  for (const extra of [{ draftLength: 5 }, { attachments: 1 }]) {
    const fb = fakeRuntime();
    const h = fakeHelper({ snapshot: snap(SIDEBAR, extra), send: { ok: true, submitted: true } });
    const d = createNativeDriver(fb, opts(h));
    await assert.rejects(d.dispatchNewTask({ text: 'x' }), err => /draft-present|attachment-present/.test(err.code));
    assert.equal(h.log.filter(c => c.cmd === 'send').length, 0);
    assert.ok(!fb.calls.includes('fb.dispatchNewTask'));
  }
  // Reply relies on Swift atomic composer guard inside send(mode: reply) — never falls back to another driver.
  for (const code of ['draft-present', 'attachment-present']) {
    const fb = fakeRuntime();
    const h = fakeHelper({ send: { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code } });
    const d = createNativeDriver(fb, opts(h));
    const res = await d.replyToConversation({ convId: 'old', text: 'x' });
    assert.equal(res.ok, false);
    assert.equal(res.code, code);
    assert.ok(!fb.calls.includes('fb.replyToConversation'));
  }
  // Attachment chip only visible in the rendered tree is caught too.
  const fb = fakeRuntime();
  const h = fakeHelper({ snapshot: snap(SIDEBAR + '\n- [5] AXButton (Remove image)'), send: { ok: true, submitted: true } });
  await assert.rejects(createNativeDriver(fb, opts(h)).dispatchNewTask({ text: 'x' }), { code: 'attachment-present' });
  assert.equal(h.log.filter(c => c.cmd === 'send').length, 0);
});

test('helper draft refusal at send time (TOCTOU) is not overridden by fallback', async () => {
  const fb = fakeRuntime();
  const h = fakeHelper({ snapshot: snap(SIDEBAR), send: { ok: false, phase: 'before-send', code: 'draft-present' } });
  const res = await createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x' });
  assert.equal(res.code, 'draft-present');
  assert.ok(!fb.calls.includes('fb.replyToConversation'));
});

test('busy reply returns conversation-busy without replay', async () => {
  const fb = fakeRuntime();
  const h = fakeHelper({
    send: { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code: 'conversation-busy', error: 'Conversation is still running' }
  });
  const res = await createNativeDriver(fb, opts(h)).replyToConversation({ convId: 'old', text: 'x' });
  assert.equal(res.code, 'conversation-busy');
  assert.equal(h.log.filter(c => c.cmd === 'snapshot').length, 0);
  assert.equal(h.log.filter(c => c.cmd === 'send').length, 1);
  assert.ok(!fb.calls.includes('fb.replyToConversation'));
});

test('pre-send refusals preserve the cause and never delegate', async () => {
  for (const [code, command, reply] of [['model-mismatch','send',false], ['ax-not-trusted','send',true],
    ['conversation-not-visible','send',true], ['ax-not-trusted','prepare',false]]) {
    const rt = fakeRuntime();
    const h = fakeHelper({ snapshot: snap(SIDEBAR), [command]: {ok:false,phase:'before-send',code,uiMutated:false,fallbackSafe:true} });
    const driver = createNativeDriver(rt,opts(h));
    if (reply) assert.equal((await driver.replyToConversation({convId:'old',text:'x'})).code,code);
    else await assert.rejects(driver.dispatchNewTask({text:'x',images:command==='prepare'?['/a.png']:[]}),{code});
    assert.equal(h.log.filter(c => c.cmd === command).length,1);
    assert.ok(!rt.calls.some(c => c.startsWith('fb.')));
  }
  const d = createNativeDriver(fakeRuntime(), {helperPath:'/nonexistent/gemini-native-driver'});
  await assert.rejects(d.dispatchNewTask({text:'x'}),{code:'native-unavailable'});
});

test('inspect reports approvals without clicking; stop is native when selected', async () => {
  const md = SIDEBAR + '\n- [4] AXStaticText (Allow Gemini to run rm -rf build on your machine?)\n- [5] AXButton (Allow once) [id=allow_button]';
  const fb = fakeRuntime();
  const h = fakeHelper({ inspect: snap(md), stop: { ok: true, stopped: true, clickedStop: true } });
  const d = createNativeDriver(fb, opts(h));
  const insp = await d.inspectConversation({ convId: 'old' });
  assert.equal(insp.backend, 'native');
  assert.equal(insp.parsed.popupCount, 1);
  assert.equal(insp.parsed.action, 'rm -rf build');
  const st = await d.stopConversation({ convId: 'old' });
  assert.equal(st.clickedStop, true);
  assert.deepEqual(h.log.map(c => c.cmd), ['inspect', 'stop']);
});

test('observeConversation emits state and approval events', async () => {
  const fb = fakeRuntime();
  const approvalMd = SIDEBAR + '\n- [4] AXStaticText (Allow Gemini to run ls on your machine?)\n- [5] AXButton (Allow once) [id=allow_button]';
  const d = createNativeDriver(fb, {
    runHelper: async () => ({ ok: true }),
    spawnObserver: async function* () {
      yield { type: 'state', md: SIDEBAR + '\n- [2] AXButton (Stop response) [id=stop_button]', selectedConvId: 'old', hasStop: true, at: 1 };
      yield { type: 'state', md: approvalMd, selectedConvId: 'old', hasStop: false, at: 2 };
      yield { type: 'end' };
    }
  });
  const events = [];
  for await (const ev of d.observeConversation({ convId: 'old' })) events.push(ev);
  assert.deepEqual(events.map(e => e.type), ['state', 'state', 'approval', 'end']);
  assert.equal(events[0].running, true);
  assert.equal(events[2].action, 'ls');
});

test('runtime methods are explicit and unknown properties stay private', async () => {
  const fb = fakeRuntime();
  const d = createNativeDriver(fb, opts(fakeHelper({})));
  assert.equal(d.findMainWindow, undefined);
  assert.strictEqual(d.runtime, fb);
  assert.deepEqual(await d.listGeminiPids(), [42]);
  d.cachedWindow = null;
  assert.equal(fb.cachedWindow, null);
  assert.throws(() => createNativeDriver({}), TypeError);
});

test('swift helper compiles with system swiftc and its tree format matches Node parsers', { skip: !existsSync('/usr/bin/swiftc') && 'no swiftc' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'gnd-'));
  try {
    const bin = join(dir, 'gemini-native-driver');
    execFileSync('/usr/bin/swiftc', ['-Onone', '-module-cache-path', join(dir, 'mc'), NATIVE_SWIFT_SOURCE, '-o', bin], { stdio: 'pipe', timeout: 300_000 });
    const out = JSON.parse(execFileSync(bin, ['self-test'], { encoding: 'utf8' }));
    assert.deepEqual(out.failures, []);
    assert.equal(out.ok, true);
    // The compiled helper runs the production focus flow against synthetic AX snapshots.
    for (const scenario of ['first', 'late', 'third', 'unknown', 'wrong-title', 'draft', 'approval',
      'menu', 'sheet', 'dialog', 'busy', 'missing', 'disabled', 'duplicate', 'namesake', 'offscreen-namesake',
      'window-changed', 'row-unavailable', 'send-partial', 'left-customize']) {
      assert.equal(out.focusPressCounts[scenario], 1, scenario);
    }
    for (const scenario of ['swallowed', 'both-ignored', 'inspect-partial', 'customize']) {
      assert.equal(out.focusPressCounts[scenario], 2, scenario);
    }
    const rows = parseSidebar(out.md);
    assert.deepEqual(rows.map(r => r.convId), ['c1', 'c2']);
    assert.equal(rows[0].status, 'In progress');
    const parsed = parseConversationState(out.md);
    assert.equal(parsed.running, true);
    assert.equal(parsed.popupCount, 1);
    assert.equal(parsed.action, 'ls -la');
    const empty = JSON.parse(execFileSync(bin, ['send'], { input: JSON.stringify({ mode: 'new', text: '' }), encoding: 'utf8' }));
    assert.equal(empty.code, 'empty-text');
    assert.equal(empty.phase, 'before-send');
    // Unknown command: usage error, exit 2, no AX access.
    assert.throws(() => execFileSync(bin, ['bogus'], { input: '{}', stdio: 'pipe' }), e => e.status === 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isolated text dispatch refuses residual and unverified folders before send', async () => {
  for (const prepare of [{ ok: true, folderConnected: true }, { ok: true }]) {
    const h = fakeHelper({ snapshot: snap(SIDEBAR), prepare });
    const driver = createNativeDriver(fakeRuntime(), opts(h));
    await assert.rejects(driver.dispatchNewTask({ text: 'blind', memoryIsolated: true }), { code: 'folder-mismatch' });
    assert.ok(h.log.some(c => c.cmd === 'prepare'));
    assert.ok(!h.log.some(c => c.cmd === 'send'));
  }
});

test('New chat from Customize requires fresh native proof at discovery and at the write snapshot', async () => {
  const target = { pid: 42, windowId: 7, width: 1200, height: 800, subrole: 'AXStandardWindow',
    minimized: false, hasSidebar: true, hasComposer: false, connectorPageSeen: true, safeCustomizePage: true };
  const discover = { ok: true, candidates: [target], discoveryComplete: true, appCount: 1, blocked: false };
  const source = snap('- [0] AXButton (New chat)\n- [1] AXButton (Back) [id=tab_stop_back_header_Connectors]',
    { complete: true, draftLength: -1, safeCustomizePage: true, chatPage: false });
  for (const [inventory, before, code] of [
    [{}, {}, null],
    [{ blocked: true }, {}, 'gemini-not-on-chat-page'],
    [{ candidates: [target, { ...target, windowId: 8, subrole: 'AXDialog' }] }, {}, 'gemini-not-on-chat-page'],
    [{ candidates: [{ ...target, safeCustomizePage: false }] }, {}, 'gemini-not-on-chat-page'],
    [{}, { safeCustomizePage: false }, 'composer-unverified'],
    [{}, { complete: false }, 'tree-incomplete'],
    [{}, { draftLength: 4 }, 'draft-present'],
    [{}, { approvalPending: true }, 'approval-pending'],
    [{}, { attachments: 1 }, 'attachment-present']
  ]) {
    const fb = fakeRuntime();
    fb.cachedWindow = null;
    const h = fakeHelper({ discover: { ...discover, ...inventory },
      snapshot: code ? { ...source, ...before } : [source, snap(AFTER)],
      send: { ok: true, submitted: true, sendState: 'confirmed', started: true } });
    const result = createNativeDriver(fb, opts(h)).dispatchNewTask({ text: 'test', shortTag: 't1' });
    if (code) await assert.rejects(result, { code });
    else assert.equal((await result).convId, 'new1');
    assert.equal(h.log.filter(c => c.cmd === 'send').length, code ? 0 : 1);
    assert.ok(!fb.calls.includes('fb.dispatchNewTask'));
  }
});
