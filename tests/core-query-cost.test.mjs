import assert from 'node:assert/strict';
import test from 'node:test';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { fixture } from './m1-harness.mjs';

test('overview hydrates metadata once and scopes worktrees before paging', async t => {
  const { orch, db, cwd } = await fixture(t);
  for (let i = 0; i < 4; i++) {
    const sessionId = 's' + i;
    await db.call('acceptRun', {
      session: { sessionId, backend: 'codex', ownerKey: i === 3 ? 'claude' : 'codex',
        conversationId: 'c' + i, cwd, effectiveCwd: cwd, permission: 'read-only' },
      run: { runId: 'r' + i, permission: 'read-only' },
      worktree: { repoCommonDir: cwd, sourceCwd: cwd, worktreePath: cwd + '/' + i,
        branchName: sessionId, baseSha: 'abc', baseMode: 'head' }
    });
  }
  const calls = [];
  const call = db.call.bind(db);
  db.call = (op, args) => { calls.push(op); return call(op, args); };
  orch.getModelCatalog = () => { calls.push('catalog'); return {}; };
  orch.getBackendCapabilities = () => ({});
  const ui = new UiRpcRouter({ orchestrator: orch, homeDir: cwd });
  const page = await ui._listOverview('c1', 1, { includeArchived: true, ownerKey: 'codex' });
  assert.deepEqual(page.pendingWorktrees.map(row => row.sessionId).sort(), ['s0', 's1', 's2']);
  assert.equal(calls.filter(op => op === 'catalog').length, 1);
  assert.ok(!calls.includes('getSession'));
  const single = await orch.list({ ownerKey: 'codex', conversationId: 'c1' });
  assert.deepEqual(single.pendingWorktrees.map(row => row.sessionId), ['s1']);
});

test('snapshot content is encoded once and deduplicated independently of revision', async () => {
  const bridge = new CdpHostBridge({});
  let encodes = 0;
  const deliveries = [];
  bridge._listOverview = async () => ({});
  bridge._buildSnapshot = async () => ({ sessions: [{ toJSON() { encodes++; return { sessionId: 's' }; } }] });
  bridge.sessions.set('x', { async evalExpr(expr) {
    deliveries.push(expr);
    return { result: { value: true } };
  } });
  await bridge.pushSnapshotAll();
  await bridge.pushSnapshotAll();
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0], /"revision":1/);
  assert.equal(encodes, 2);
});

test('static JS cache reuses unchanged content and observes same-size replacements, HEAD and deletion', async t => {
  const { SubagentsDaemon } = await import('../src/core/daemon.mjs');
  const { mkdirSync, writeFileSync, renameSync, unlinkSync } = await import('node:fs');
  const { cwd } = await fixture(t);
  const previous = process.env.TENSA_PLUGIN_ROOT;
  process.env.TENSA_PLUGIN_ROOT = cwd;
  t.after(() => {
    if (previous === undefined) delete process.env.TENSA_PLUGIN_ROOT;
    else process.env.TENSA_PLUGIN_ROOT = previous;
  });
  const ui = cwd + '/dist/ui';
  mkdirSync(ui, { recursive: true });
  writeFileSync(ui + '/app.js', 'one');
  const daemon = Object.create(SubagentsDaemon.prototype);
  daemon._buildCspHeader = () => '';
  let body;
  const serve = headOnly => daemon._serveStaticUiAsset('/assets/app.js', {
    writeHead() {}, end(chunk) { body = chunk; }
  }, { headOnly });
  serve();
  const initial = body;
  serve();
  assert.equal(body, initial);
  writeFileSync(ui + '/next', 'two');
  renameSync(ui + '/next', ui + '/app.js');
  serve();
  assert.equal(body.toString(), 'two');
  serve(true);
  assert.equal(body, undefined);
  unlinkSync(ui + '/app.js');
  assert.equal(serve(), false);
});
