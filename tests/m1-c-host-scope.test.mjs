import assert from 'node:assert/strict';
import test from 'node:test';
import { scopeMcpRequest, scopePanel } from '../src/core/host-scope.mjs';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS, isMutation } from '../src/core/ui-router.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';

const peer = { hostKind: 'codex', ownerKey: 'codex' };
const db = { call: async (name, p) => name === 'ownsTargets' && p.ownerKey === 'codex' && p.runIds[0] === 'mine' };
const denied = { code: 'host-scope-denied' };

test('V25 native records, cross-host reads and direct MCP attempts are rejected', async () => {
  const router = new UiRpcRouter({ orchestrator: { db } });
  for (const runId of ['theirs', 'nativerun:1:codex:abc']) {
    const params = { runId, section: 'verify', ownerKey: 'claude' };
    await assert.rejects(scopeMcpRequest(db, peer, 'subagent_read', params), denied);
    await assert.rejects(scopeMcpRequest(db, peer, 'panel.read', { method: 'runs.verify', params }), denied);
    const result = await router.invoke({ method: 'runs.verify', params }, peer);
    assert.equal(result.code, runId === 'theirs' ? denied.code : 'host-native-read-only');
  }
  for (const method of ['runs.verify', 'ui.rpc']) {
    assert.equal(SubagentsDaemon.prototype._isMethodAllowedForRole('mcp', method), false);
    await assert.rejects(scopeMcpRequest(db, peer, method, { runId: 'mine' }), denied);
  }
  assert.equal((await scopeMcpRequest(db, peer, 'subagent_read', { runId: 'mine', section: 'verify' })).ownerKey, 'codex');
});

test('V25 panel allows scoped metadata and bounded pages, strips raw command outputs', async () => {
  const reads = [];
  const router = new UiRpcRouter({ orchestrator: { db: { ...db, readVerification(p) {
    reads.push(p);
    return { found: true, configured: true, commands: [{ index: 0, label: 'test', outputText: 'raw' }],
      text: 'page', nextOffset: 16, totalChars: 30 };
  } } } });
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('runs.verify'));
  assert.equal(isMutation('runs.verify'), false);
  const panel = createPanelCall({
    getHostCapabilities: () => ({ serverResources: true }), getHostContext: () => ({}),
    async readServerResource({ uri }) {
      const request = JSON.parse(Buffer.from(uri.split('/').pop(), 'base64url'));
      const scoped = await scopePanel(db, peer, request);
      assert.equal('ownerKey' in scoped.params, false);
      const response = await router.invoke(scoped, peer);
      return { contents: [{ text: JSON.stringify(response) }] };
    }
  });
  const meta = await panel('runs.verify', { runId: 'mine', ownerKey: 'claude' });
  assert.equal(meta.commands[0].label, 'test');
  assert.doesNotMatch(JSON.stringify(meta), /raw|page/);
  const page = await panel('runs.verify', { runId: 'mine', offset: 5, limit: 50000, output: true });
  assert.equal(page.text, 'page');
  assert.equal(page.nextOffset, 16);
  assert.deepEqual(reads[1], { runId: 'mine', offset: 5, limit: 16384, includeCommandOutputs: false });
  await assert.rejects(panel('runs.verify', { runId: 'theirs' }), denied);
});

test('UI inspector binds latest session run to current diff independently of MCP reads', async () => {
  const router = new UiRpcRouter({ orchestrator: {
    db: { call: async () => ({ latestRunId: 'mine' }), getVerificationSummary: ({ runId }) => ({ runId, status: 'passed' }) },
    inspectWorktree: async () => ({ snapshotHash: 'current' }),
    buildVerificationReview: ({ runId, currentSnapshotHash }) => ({ runId, freshness: currentSnapshotHash === 'current' ? 'current' : 'stale' })
  } });
  const result = await router.invoke({ method: 'worktree.inspect', params: { sessionId: 's' } });
  assert.deepEqual(result.verification, { runId: 'mine', freshness: 'current' });
});
