import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createProgressForwarder } from '../src/mcp/server.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { evaluateTurnPermissionOption, minPermission } from '../src/ui/native/shared.mjs';
import { splitStreamingMarkdown } from '../src/ui/native/components/workspace.mjs';
import { diffHeaderPath } from '../src/ui/native/components/worktree-inspector.mjs';

test('Batch G review P1: ensureIpPreflight(force: true) never gets overwritten by slower stale non-forced check', async () => {
  let resolveA;
  let calls = 0;
  const driver = new DesktopRuntime({});
  driver.checkPreflight = async () => {
    const id = ++calls;
    if (id === 1) {
      return await new Promise(r => { resolveA = () => r({ ok: true, checkedAt: Date.now() - 500 }); });
    }
    throw Object.assign(new Error('Clash down'), { code: 'clash-tun-down' });
  };

  const pA = driver.ensureIpPreflight({ force: false });
  await assert.rejects(driver.ensureIpPreflight({ force: true }), { code: 'clash-tun-down' });
  assert.equal(driver.lastPreflight, null);
  resolveA();
  await assert.rejects(pA, { code: 'clash-tun-down' });
  assert.equal(calls, 3, 'the stale waiter must recheck the current guards');
  assert.equal(driver.lastPreflight, null, 'stale checkA must not poison lastPreflight after force:true check');
});

test('Batch G review P1: rpc-store refreshSessions persists and forwards includeArchived opt-in', async () => {
  const prevHost = globalThis.__agysubNativeHost;
  const sent = [];
  let storeRef = null;
  globalThis.__agysubNativeHost = raw => {
    const req = JSON.parse(raw);
    sent.push(req.params);
    queueMicrotask(() => storeRef.receive(req.id, { sessions: [], revision: sent.length }));
  };
  try {
    const store = createRpcStore({ actionNonce: 'g-rev-1', getConversationId: () => 'conv_a' });
    storeRef = store;
    await store.refreshSessions();
    assert.equal(sent[0].includeArchived, undefined);
    await store.refreshSessions({ includeArchived: true });
    assert.equal(sent[1].includeArchived, true);
    await store.refreshSessions();
    assert.equal(sent[2].includeArchived, true, 'subsequent refreshes keep includeArchived while enabled');
    await store.refreshSessions({ includeArchived: false });
    assert.equal(sent[3].includeArchived, false);
    store.dispose();
  } finally {
    globalThis.__agysubNativeHost = prevHost;
  }
});

test('Batch G review P2: createProgressForwarder rejects null progressToken', () => {
  assert.equal(createProgressForwarder({ _meta: { progressToken: null }, sendNotification: () => {} }), undefined);
  assert.equal(typeof createProgressForwarder({ _meta: { progressToken: 'tok-1' }, sendNotification: () => {} }), 'function');
  assert.equal(typeof createProgressForwarder({ _meta: { progressToken: 42 }, sendNotification: () => {} }), 'function');
});

test('Batch G review P2: minPermission & evaluateTurnPermissionOption enforce stricter ceiling, saved-above-ceiling, and running lock', () => {
  assert.equal(minPermission('full-access', 'workspace-exec'), 'workspace-exec');
  assert.equal(minPermission('read-only', 'full-access'), 'read-only');
  assert.equal(minPermission('', 'workspace-exec'), 'workspace-exec');

  // Saved tier above lowered ceiling is flagged
  const above = evaluateTurnPermissionOption({
    backend: 'codex',
    savedPermission: 'workspace-exec',
    nextPermission: 'workspace-exec',
    ceiling: 'read-only'
  });
  assert.equal(above.allowed, false);
  assert.equal(above.code, 'permission-exceeds-ceiling');

  // Running session locks switching to a different tier (queued follow-ups use saved tier)
  const locked = evaluateTurnPermissionOption({
    backend: 'claude',
    savedPermission: 'workspace-exec',
    nextPermission: 'full-access',
    ceiling: 'full-access',
    running: true
  });
  assert.equal(locked.allowed, false);
  assert.equal(locked.code, 'permission-locked-while-running');
});

test('Batch G review P2: splitStreamingMarkdown preserves indented code/list blocks and requires <=3 spaces on fences', () => {
  const md = [
    'Intro paragraph',
    '',
    '    const indentedCode = 1;',
    '',
    '    const moreIndented = 2;',
    '',
    '    ```not-a-fence-4-spaces',
    '',
    'Final paragraph after indented block'
  ].join('\n');
  const { finalized, tail } = splitStreamingMarkdown(md, 10);
  assert.equal(finalized.length, 1);
  assert.ok(finalized[0].includes('\n\n    const indentedCode = 1;'), 'preserves 4-space code indentation');
  assert.ok(finalized[0].includes('\n\n    const moreIndented = 2;'), 'keeps indented continuation together');
  assert.equal(tail, 'Final paragraph after indented block', '4-space indented backticks must not open a fence');
});

test('Batch G review P2: diffHeaderPath decodes Git C-escaped control chars and octal UTF-8 sequences', () => {
  assert.equal(diffHeaderPath('diff --git "a/dir/a\\tb.txt" "b/dir/a\\tb.txt"'), 'dir/a\tb.txt');
  // UTF-8 bytes for "中" = E4 B8 AD = \344\270\255
  assert.equal(diffHeaderPath('diff --git "a/\\344\\270\\255.txt" "b/\\344\\270\\255.txt"'), '中.txt');
});
