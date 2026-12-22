import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDataPaths } from '../src/shared/constants.mjs';
import { redactObject, sanitizeToolArgs } from '../src/shared/redact.mjs';
import { isClaudeAuthFailure } from '../src/backends/claude/index.mjs';
import { codexItemTarget } from '../src/backends/codex/index.mjs';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createSessionDraftStore } from '../src/ui/native/components/workspace.mjs';

test('Batch F review P1: redactObject preserves own __proto__ without mutating prototype', () => {
  const raw = JSON.parse('{"__proto__":{"command":"evil"},"safe":"ok","token":"secret123"}');
  const out = redactObject(raw);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(out.command, undefined);
  assert.equal(Object.hasOwn(out, '__proto__'), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__').value, { command: 'evil' });
  assert.equal(out.token, '<redacted>');
});

test('Batch F review P2: sanitizeToolArgs handles Set/Map lazily without exceeding cap', () => {
  const bigSet = new Set();
  for (let i = 0; i < 500; i++) bigSet.add(`item-${i}`);
  const res = sanitizeToolArgs({ set: bigSet }, { maxArrayItems: 5 });
  assert.equal(res.truncated, true);
  assert.equal(res.value.set.length, 6); // 5 items + truncation marker
});

test('Batch F review P1/P2: isClaudeAuthFailure accepts structured authErrorFrame without terminal quota text and excludes rate_limit_exceeded', () => {
  assert.equal(isClaudeAuthFailure([], { authErrorFrame: true }), true);
  assert.equal(isClaudeAuthFailure(['rate_limit_exceeded: please log in?'], { authErrorFrame: false }), false);
  assert.equal(isClaudeAuthFailure(['rate_limit_exceeded'], { authErrorFrame: false }), false);
});

test('Batch F review P2: codexItemTarget skips leading null/pathless entries in file_change.changes', () => {
  assert.equal(codexItemTarget({ type: 'file_change', changes: [null, { kind: 'update' }, { path: 'src/b.mjs' }] }), 'src/b.mjs');
});

test('Batch F review P1: cua-driver pinned skipFocus never rebinds from closed window A to window B', async () => {
  const winA = { pid: 101, windowId: 1001, title: 'Same Title' };
  const winB = { pid: 101, windowId: 2002, title: 'Same Title' };
  const executedScripts = [];
  const driver = new CuaGeminiDriver({
    readSelectedConversation: async ({ windowId }) => {
      if (windowId === 1001) return { ok: true, found: true, windowId: 1001, windowIdSupported: true, convId: 'conv-a', title: 'Same Title' };
      return { ok: true, found: false, windowId, windowIdSupported: true };
    }
  });
  driver.callCua = async (tool, params) => {
    executedScripts.push(params.script);
    if (params.script.includes('windowId: 1001')) {
      return { value: { axTargetError: 'window 1001 closed' } };
    }
    if (params.script.includes('focusConversation')) {
      return { value: { ok: false, code: 'conversation-not-found', error: 'missing in B' } };
    }
    return { value: { ok: true, md: 'WRONG_WINDOW_B' } };
  };
  driver.cachedWindow = winA;
  driver.disableAgentCursor = async () => {};
  driver.findMainWindow = async () => {
    driver.cachedWindow = winB;
    return winB;
  };
  const res = await driver.inspectConversation({ convId: 'conv-a' });
  assert.equal(res.ok, false);
  assert.ok(executedScripts.some(s => s.includes('windowId: 1001') && s.includes('if (true)')));
  assert.ok(!executedScripts.some(s => s.includes('windowId: 2002') && s.includes('if (true)')));
});

test('Batch F review P1: stale queued Gemini ctx.settings cannot overwrite live onSettingsUpdated maxConcurrent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agysub-f-rev-'));
  let releaseFirst;
  let started = 0;
  let queuedCount = 0;
  const driver = { cachedWindow: null };
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(dir),
    driver,
    adminClient: {
      health: async () => ({ ok: true }),
      issueRun: async () => {
        started += 1;
        await new Promise(r => { releaseFirst = r; });
        throw Object.assign(new Error('aborted-in-test'), { code: 'aborted' });
      }
    }
  });
  // Live settings lowered from 3 to 1 after tasks were accepted with stale settings maxConcurrent=3
  backend.onSettingsUpdated({ platforms: { 'gemini-desktop': { maxConcurrent: 1 } } });
  const staleSettings = { platforms: { 'gemini-desktop': { maxConcurrent: 3 } } };
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const makeCtx = (runId, signal) => ({
    runId,
    sessionId: `gd_${runId}`,
    turn: 1,
    isResume: false,
    prompt: 'hi',
    effectiveCwd: dir,
    model: 'neon',
    permission: 'read-only',
    backendSessionId: '',
    settings: staleSettings,
    signal,
    paths: { geminiDir: dir },
    registerAbortHandler: () => {},
    onIsolatedSlotReclaimed: () => {},
    onBackendSessionId: async () => {},
    onEvent: () => {},
    onStatusLine: (text, phase) => { if (phase === 'queued' || /排队|并发/.test(text)) queuedCount += 1; },
    onUsage: async () => {}
  });
  try {
    const p1 = backend.execute(makeCtx('r1', ac1.signal));
    const p2 = backend.execute(makeCtx('r2', ac2.signal));
    await new Promise(r => setTimeout(r, 40));
    assert.equal(started, 1, 'second run must wait behind live maxConcurrent=1 despite stale ctx.settings=3');
    assert.ok(queuedCount >= 1, 'second run should report queued waiting status');
    ac2.abort();
    await assert.rejects(p2, { code: 'aborted' });
    ac1.abort();
    releaseFirst?.();
    await p1.catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch F review P2: createSessionDraftStore clearIfRev preserves edits added in flight and ignores identical set()', () => {
  const store = createSessionDraftStore(30);
  const q1 = { id: 'q1', text: 'first' };
  store.set('s1', { draft: 'hello', quotes: [q1] });
  const revAtSubmit = store.getRev('s1');
  // Re-saving unchanged draft on tab switch must NOT bump rev
  store.set('s1', { draft: 'hello', quotes: [q1] });
  assert.equal(store.getRev('s1'), revAtSubmit);
  // Adding a quote while request is in flight bumps rev, so stale clearIfRev keeps it
  store.set('s1', { draft: 'hello', quotes: [q1, { id: 'q2', text: 'second' }] });
  assert.equal(store.clearIfRev('s1', revAtSubmit), false);
  assert.equal(store.get('s1').quotes.length, 2);
  // Clearing with matching rev removes the draft
  assert.equal(store.clearIfRev('s1', store.getRev('s1')), true);
  assert.deepEqual(store.get('s1'), { draft: '', quotes: [] });
});
