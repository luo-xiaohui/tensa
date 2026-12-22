import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appServerEvents } from '../src/backends/codex/app-server-events.mjs';
import { resolveCodexTransport } from '../src/backends/codex/index.mjs';
import { createDirectApiBackend } from '../src/backends/base.mjs';
import { getDataPaths, nodeVersionCandidates } from '../src/shared/constants.mjs';

test('65ms frames preserve cumulative text and thinking across 12,000 interleaved deltas', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [], statuses = [];
  const stream = appServerEvents({ onEvent: e => events.push(e), onStatusLine: s => statuses.push(s) }, {});
  for (let i = 0; i < 6000; i++) {
    stream.event('item/agentMessage/delta', { itemId: 'a', delta: '文' });
    stream.event('item/reasoning/summaryTextDelta', { itemId: 'r', delta: '想' });
  }
  t.mock.timers.tick(64);
  assert.equal(events.length, 0);
  assert.equal(statuses.length, 0);
  t.mock.timers.tick(1);
  assert.equal(statuses.length, 2);
  assert.deepEqual(events.map(e => e.payload.text), ['文'.repeat(6000), '想'.repeat(6000)]);
  stream.event('item/reasoning/summaryPartAdded', { itemId: 'r' });
  stream.event('item/reasoning/textDelta', { itemId: 'r', delta: '完' });
  stream.event('item/completed', { item: { id: 'r', type: 'reasoning' } });
  stream.event('item/agentMessage/delta', { itemId: 'a', delta: '。' });
  stream.event('item/completed', { item: { id: 'a', type: 'agentMessage', phase: 'final_answer' } });
  stream.event('item/agentMessage/delta', { itemId: 'a', delta: 'late' });
  t.mock.timers.runAll();
  assert.deepEqual(events.map(e => e.type),
    ['text_delta', 'thinking_delta', 'thinking_delta', 'thinking_done', 'text_delta', 'text_done']);
  assert.equal(events[3].payload.text, '想'.repeat(6000) + '\n\n完');
  assert.equal(events[5].payload.text, '文'.repeat(6000) + '。');
  assert.equal(stream.finalText, events[5].payload.text);
});

test('tools, errors, turn completion and flush synchronously drain pending frames', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen = [];
  const stream = appServerEvents({ onEvent: e => seen.push(e.type) }, {});
  const delta = () => stream.event('item/agentMessage/delta', { itemId:'a', delta:'x' });
  delta();
  stream.event('item/started', { item: { id:'b', type:'commandExecution', command:'pwd' } });
  assert.deepEqual(seen, ['text_delta', 'tool_call']);
  for (const method of ['item/mcpToolCall/progress', 'item/fileChange/outputDelta', 'error', 'turn/completed']) {
    delta();
    const count = seen.length;
    stream.event(method, { itemId:'b', message:'ok', delta:'ok' });
    assert.equal(seen.length, count + 1);
    assert.equal(seen.at(-1), 'text_delta');
  }
  delta();
  const count = seen.length;
  const flushed = stream.flush();
  assert.equal(seen.length, count + 1);
  await flushed;
  t.mock.timers.runAll();
  assert.equal(seen.length, count + 1);
});

test('outputDelta redacts the entire key before truncation can expose its tail', () => {
  const events = [];
  const stream = appServerEvents({ onEvent: e => events.push(e) }, {});
  stream.event('item/commandExecution/outputDelta', {
    itemId:'tool', delta:'x'.repeat(9000) + ' sk-' + 'A'.repeat(50) + ' '.repeat(8130)
  });
  stream.event('item/completed', { item: { id:'tool', type:'commandExecution', command:'pwd', exitCode:0 } });
  assert.doesNotMatch(events[0].payload.output, /A{10}/);
});

test('transport preserves App Server sessions and upgrades exec only when enabled', () => {
  for (const experimentalAppServer of [true, false]) {
    const settings = { platforms:{ codex:{ experimentalAppServer } } };
    for (const transport of ['exec', 'app-server', undefined]) {
      assert.equal(resolveCodexTransport({ settings, startFingerprint:{ transport } }),
        experimentalAppServer || transport === 'app-server' ? 'app-server' : 'exec');
    }
  }
});

test('NVM candidates require >= 24.2.0, include v30+ and sort numeric components descending', () => {
  assert.deepEqual(nodeVersionCandidates(['v21.9.0','v22.1.0','v24.1.9','v24.2.0','v30.2.9','v30.10.0','v100.0.0','latest','v99.bad','v30.2.11']),
    ['v100.0.0','v30.10.0','v30.2.11','v30.2.9','v24.2.0']);
});

test('configured direct-api remains unavailable', async () => {
  const probe = await createDirectApiBackend().probe({ platforms:{
    'direct-api': { enabled:true, baseUrl:'https://example.com' }
  } });
  assert.equal(probe.configured, true);
  assert.equal(probe.available, false);
});

test('daemon repairs loose directories, database and socket without changing child umask', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sc-'));
  let daemon;
  const before = process.umask(0o022);
  t.after(async () => {
    process.umask(before);
    await daemon?.stop();
    rmSync(root, { recursive:true, force:true });
  });
  const paths = getDataPaths(root);
  const dirs = [paths.runtimeDir, paths.runsRuntimeDir, paths.stateDir, paths.backupsDir,
    paths.blobsDir, paths.geminiDir, paths.worktreesDir];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive:true });
    chmodSync(dir, 0o755);
  }
  writeFileSync(paths.stateDb, '', { mode:0o644 });
  const { SubagentsDaemon } = await import('../src/core/daemon.mjs');
  assert.equal(process.umask(), 0o022);
  daemon = new SubagentsDaemon({ dataDir:root, allowTestPeers:true, backends:{} });
  t.mock.method(daemon, '_startHttpServer', async () => {});
  const startUds = daemon._startUdsServer.bind(daemon);
  t.mock.method(daemon, '_startUdsServer', async () => {
    try {
      await startUds();
      assert.ok(statSync(paths.daemonSock).isSocket());
    } catch (err) {
      if (err.code !== 'EPERM' || err.syscall !== 'listen') throw err;
      t.diagnostic('Sandbox denied UDS listen. Exercising the chmod callback on a temporary file.');
      t.mock.method(net.Server.prototype, 'listen', function (path, ready) {
        assert.equal(path, paths.daemonSock);
        writeFileSync(path, '', { mode:0o644 });
        ready();
        return this;
      });
      await startUds();
    }
  });
  assert.equal((await daemon.start()).isOwner, true);
  for (const dir of dirs) assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
  for (const file of [paths.stateDb, paths.stateDb+'-wal', paths.stateDb+'-shm', paths.daemonSock]) {
    assert.equal(statSync(file).mode & 0o777, 0o600, file);
  }
  assert.equal(process.umask(), 0o022);
  execFileSync(process.execPath, ['-e', "require('node:fs').writeFileSync('user-file', '')"], { cwd:root });
  assert.equal(statSync(join(root, 'user-file')).mode & 0o777, 0o644);
});
