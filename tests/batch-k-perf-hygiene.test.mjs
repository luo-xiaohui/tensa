import assert from 'node:assert/strict';
import childProcess, { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { DbClient } from '../src/db/client.mjs';
import { CURRENT_SCHEMA_VERSION, runMigrations } from '../src/db/schema.mjs';
import { getPluginRoot } from '../src/shared/constants.mjs';
import { readProcessStartTime, verifyUdsSocketPeer } from '../src/shared/peer-auth.mjs';

const addonPath = join(getPluginRoot(), 'dist', 'peercred.node');
const addon = createRequire(import.meta.url)(addonPath);

if (process.argv[2] === '--k1-peer') {
  // Wait for a read on the actual socket under test. Before that first
  // read, macOS may still report the PID that created the socket pair.
  await once(process.stdin, 'data');
  process.stdout.write('ready');
  process.stdin.resume();
  await once(process.stdin, 'end');
  process.exit(0);
}

if (process.argv[2] === '--k1-verify') {
  const pipe = spawn(process.execPath, [import.meta.filename, '--k1-peer']);
  try {
    pipe.stdin.write('probe');
    await once(pipe.stdout, 'data');
    const { pid } = addon.getPeerCredentials(pipe.stdin._handle.fd);
    assert.ok(pid === pipe.pid || pid === process.pid);
    const calls = mock.method(ChildProcess.prototype, 'spawn');
    const first = await readProcessStartTime(pid);
    assert.match(first, /^\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/);
    assert.equal(await readProcessStartTime(pid), first);
    for (let attempt = 0; attempt < 3; attempt++) {
      const verified = await verifyUdsSocketPeer(pipe.stdin, { allowTestPeers: true });
      assert.equal(verified.ok, true, verified.reason);
      assert.equal(verified.pid, pid);
      assert.equal(verified.role, 'test');
      assert.equal(verified.startTime, first);
    }
    assert.equal(calls.mock.callCount(), 0);
  } finally {
    pipe.stdin.end();
  }
  await once(pipe, 'close');
  process.exit(0);
}

test('processCommand reads kernel argv, environment and matching identity without PID coercion', () => {
  const current = addon.processCommand(process.pid);
  const identity = addon.processInfo(process.pid);
  for (const key of ['pid', 'uid', 'ppid', 'startUs']) assert.equal(current[key], identity[key]);
  assert.equal(current.argv[0], process.argv0);
  assert.ok(current.argv.some(arg => resolve(arg) === process.argv[1]));
  assert.ok(current.env.includes(`PATH=${process.env.PATH}`));
  assert.ok(current.execPath.endsWith('/node'));
  for (const invalid of [undefined, null, '1', 0, -1, 1.5, NaN, Infinity, 2 ** 31, 2 ** 32 + process.pid, Number.MAX_SAFE_INTEGER]) {
    assert.equal(addon.processCommand(invalid), null);
  }
  const probe = spawnSync(process.execPath, ['-e', `
    const command = require(${JSON.stringify(addonPath)}).processCommand(process.pid);
    console.log(JSON.stringify([command.argv.slice(3), command.env.includes('PROBE=空 格=a')]));
  `, 'a b', '', '引号"'], { env: { PROBE: '空 格=a' }, encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), [['a b', '', '引号"'], true]);
});

test('processCommand preserves an empty argv[0] across executable path alignments', async () => {
  const args = ['-e', 'setInterval(()=>{},1e3)'];
  for (let padding = 0; padding < 8; padding++) {
    const executable = '/'.repeat(padding) + process.execPath;
    const child = spawn(executable, args, { argv0: '', env: { PROBE: 'first' } });
    try {
      await once(child, 'spawn');
      const command = addon.processCommand(child.pid);
      assert.deepEqual(command.argv, ['', ...args]);
      assert.ok(command.env.includes('PROBE=first'));
    } finally {
      child.kill();
      await once(child, 'close');
    }
  }
});

test('processCommand returns an empty environment for env -i', () => {
  const probe = spawnSync('/usr/bin/env', ['-i', process.execPath, '-e', `
    const command = require(${JSON.stringify(addonPath)}).processCommand(process.pid);
    console.log(JSON.stringify(command.env));
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), []);
});

test('processCommand preserves markers after empty entries and user keys matching Apple metadata', async () => {
  const child = new ChildProcess();
  const envPairs = ['PROBE=first', '', '', 'AGY_SUBAGENT_DEPTH=001', 'security_config=probe'];
  child.spawn({ file: process.execPath, args: [process.execPath, '-e', 'console.log("ready");setInterval(()=>{},1e3)'], envPairs });
  try {
    await once(child.stdout, 'data');
    assert.deepEqual(addon.processCommand(child.pid).env, envPairs.filter(Boolean));
  } finally {
    child.kill();
    await once(child, 'close');
  }
});

test('a local Unix socket pair authenticates with zero ps spawns and stable legacy start time', () => {
  const fixture = spawnSync(process.execPath, [import.meta.filename, '--k1-verify'], {
    env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 5000
  });
  assert.equal(fixture.status, 0, fixture.stderr);
});

test('native UDS checks reject markers, flags, wrong identity, unsigned hosts and excessive ancestry', async context => {
  const peer = { ...addon.processInfo(process.pid), pid: 101, ppid: 100 };
  const script = join(getPluginRoot(), 'dist', 'mcp-server.mjs');
  const command = { ...peer, execPath: process.execPath, argv: [process.execPath, script], env: [] };
  const socket = { _handle: { fd: 1 } };
  let depth = 1, hostKind = 'codex', changed = {}, creds = peer;
  context.mock.method(addon, 'getPeerCredentials', () => creds);
  context.mock.method(addon, 'processCommand', () => ({ ...command, ...changed }));
  const inspect = context.mock.method(addon, 'processInfo', (pid, signed) => pid === peer.pid ? peer : {
    ...peer, pid, ppid: pid === peer.pid - depth ? 1 : pid - 1, hostKind: signed ? hostKind : ''
  });
  const calls = context.mock.method(ChildProcess.prototype, 'spawn');
  const verify = options => verifyUdsSocketPeer(socket, { universal: true, ...options });
  assert.equal((await verify()).ownerKey, 'codex');
  for (const entry of ['src/cli/codex-hook.mjs', 'dist/codex-hook.mjs']) {
    changed = { argv: [process.execPath, join(getPluginRoot(), entry)] };
    const hook = await verify();
    assert.equal(hook.role, 'codex-hook');
    assert.equal(hook.ownerKey, 'codex');
    hostKind = 'claude';
    assert.equal((await verify({ allowTestPeers: true })).ok, false);
    hostKind = 'codex';
    changed.env = ['TENSA_SUBAGENT_DEPTH=1'];
    assert.equal((await verify()).ok, false);
  }
  changed = { execPath: '/bin/sh' };
  assert.match((await verify()).reason, /Unverified command/);
  changed = { env: ['AGY_SUBAGENT_DEPTH=000'] };
  assert.equal((await verify()).ok, true);
  for (const entry of ['AGY_SUBAGENT_RUN_ID=', 'AGY_SUBAGENT_DEPTH=2', 'AGY_SUBAGENT_DEPTH=001',
    'NODE_OPTIONS=', 'DYLD_INSERT_LIBRARIES=/tmp/lib', 'DYLD_LIBRARY_PATH=', 'DYLD_OTHER=1']) {
    changed = { env: [entry] };
    assert.match((await verify()).reason, /forbidden/);
  }
  for (const flag of ['-r', '-e', '--require=x', '--import', '--loader', '--inspect-brk', '--unknown']) {
    changed = { argv: [process.execPath, flag, script] };
    assert.match((await verify()).reason, /whitelist/);
  }
  for (const key of ['pid', 'uid', 'ppid', 'startUs']) {
    changed = { [key]: peer[key] + 1 };
    assert.match((await verify()).reason, /changed/);
  }
  changed = {};
  creds = { ...peer, uid: peer.uid + 1 };
  assert.match((await verify()).reason, /UID/);
  creds = peer;
  assert.equal((await verify({ blockedGroups: new Set([peer.sid]) })).ok, false);
  assert.equal((await verify({ universal: false })).ok, false);
  hostKind = '';
  assert.match((await verify()).reason, /host/);
  hostKind = 'codex';
  depth = 12;
  assert.equal((await verify()).ok, true);
  depth++;
  assert.match((await verify()).reason, /12 hops/);
  inspect.mock.mockImplementationOnce(() => ({ ...peer, startUs: peer.startUs + 1 }), inspect.mock.callCount() + 1);
  assert.match((await verify()).reason, /changed UDS peer/);
  assert.equal(calls.mock.callCount(), 0);
});

test('a failed native command rejects the peer without spawning ps', async context => {
  const identity = addon.processInfo(process.pid);
  context.mock.method(addon, 'getPeerCredentials', () => identity);
  const command = context.mock.method(addon, 'processCommand', () => null);
  const calls = context.mock.method(ChildProcess.prototype, 'spawn');
  const verified = await verifyUdsSocketPeer({ _handle: { fd: 1 } }, { allowTestPeers: true });
  assert.equal(verified.ok, false);
  assert.match(verified.reason, /Unverified command/);
  assert.equal(command.mock.callCount(), 1);
  assert.equal(calls.mock.callCount(), 0);
});

test('only a legacy addon without processCommand uses both ps checks and rejects marked environments', async context => {
  const identity = addon.processInfo(process.pid);
  const start = await readProcessStartTime(process.pid);
  context.mock.method(addon, 'getPeerCredentials', () => identity);
  const nativeCommand = addon.processCommand;
  let environment = 'node script PATH=/bin';
  const calls = context.mock.method(childProcess, 'execFile', (file, args, options, done) => {
    assert.equal(file, '/bin/ps');
    done(null, args[0] === 'eww' ? environment : `${identity.pid} ${identity.ppid} ${identity.uid} ${start} node script`);
  });
  syncBuiltinESMExports();
  try {
    delete addon.processCommand;
    const verify = () => verifyUdsSocketPeer({ _handle: { fd: 1 } }, { allowTestPeers: true });
    assert.equal((await verify()).ok, true);
    assert.equal(calls.mock.callCount(), 2);
    environment += ' NODE_OPTIONS=--require=x';
    assert.match((await verify()).reason, /forbidden/);
  } finally {
    addon.processCommand = nativeCommand;
    calls.mock.restore();
    syncBuiltinESMExports();
  }
});

test('v8 repairs missing owner and timestamp columns in a v7 database', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE sessions(session_id TEXT PRIMARY KEY);
      INSERT INTO sessions VALUES ('saved'); PRAGMA user_version = 7;`);
    runMigrations(db);
    const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('saved');
    assert.equal(row.owner_key, '');
    assert.equal(row.updated_at, 0);
  } finally {
    db.close();
  }
});

test('fresh, partially migrated v6/v7 and v7 databases converge on the ordered v8 index', () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 8);
  for (const version of [0, 5, 6, 7]) {
    const db = new DatabaseSync(':memory:');
    try {
      if (version) db.exec(`
        CREATE TABLE usage_metrics(run_id TEXT PRIMARY KEY, thinking_tokens INTEGER);
        CREATE TABLE sessions(session_id TEXT PRIMARY KEY, owner_key TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
        CREATE INDEX idx_sessions_owner ON sessions(owner_key);
        INSERT INTO sessions VALUES ('saved', 'claude', 100);
        PRAGMA user_version = ${version};
      `);
      runMigrations(db);
      runMigrations(db);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8);
      const sql = 'SELECT session_id FROM sessions WHERE owner_key = ? ORDER BY updated_at DESC, session_id DESC LIMIT ?';
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('claude', 20).map(row => row.detail).join('\n');
      assert.match(plan, /idx_sessions_owner_updated/);
      assert.doesNotMatch(plan, /TEMP B-TREE/);
      if (version) assert.equal(db.prepare(sql).get('claude', 20).session_id, 'saved');
    } finally {
      db.close();
    }
  }
});

async function openWorker(context, workerPath) {
  const root = mkdtempSync(join(tmpdir(), 'agy-k1-'));
  const client = new DbClient({ dbPath: join(root, 'state.db'), workerPath });
  context.after(async () => {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  });
  await client.start();
  return client;
}

test('worker keeps 96 statements in LRU order and checkpoints even when optimize fails', async context => {
  const worker = new URL('../src/db/worker.mjs', import.meta.url);
  const bootstrap = `
    import { DatabaseSync } from 'node:sqlite';
    import { parentPort } from 'node:worker_threads';
    const { prepare, exec } = DatabaseSync.prototype;
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql.startsWith('SELECT * FROM sessions WHERE') || sql.includes('WITH active_runs AS')) parentPort.postMessage({ prepared: sql });
      if (sql.startsWith('PRAGMA wal_checkpoint')) parentPort.postMessage({ maintenance: sql });
      return prepare.call(this, sql);
    };
    let attempts = 0;
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'PRAGMA optimize') {
        parentPort.postMessage({ maintenance: sql });
        if (++attempts === 2) throw new Error('readonly');
      }
      return exec.call(this, sql);
    };
    await import(${JSON.stringify(worker.href)});
  `;
  const client = await openWorker(context, new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`));
  const prepared = [], maintenance = [];
  client.worker.on('message', message => {
    if (message.prepared) prepared.push(message.prepared);
    if (message.maintenance) maintenance.push(message.maintenance);
  });
  const session = sessionId => client.call('getSession', { sessionId });
  await session('one');
  await session('two');
  assert.equal(prepared.length, 1);
  for (let mask = 0; mask < 96; mask++) {
    if (mask === 64) await session('refresh');
    const filters = { ownerKey: mask < 64 ? 'bound-value' : undefined, excludeArchived: Boolean(mask & 1), activeOnly: Boolean(mask & 2),
      status: mask & 4 ? 'idle' : '', backend: mask & 8 ? 'codex' : '',
      conversationId: mask & 16 ? 'conversation' : '', cursor: mask & 32 ? '23:saved' : '' };
    await client.call('listSessions', filters);
    await client.call('listSessions', { ...filters, ownerKey: mask < 64 ? 'other' : undefined });
  }
  assert.equal(new Set(prepared).size, 97);
  assert.ok(prepared.every(sql => !sql.includes('bound-value')));
  await session('three');
  assert.equal(prepared.length, 97);
  await client.call('listSessions', { ownerKey: 'again' });
  assert.equal(prepared.length, 98);
  assert.equal(prepared.at(-1), prepared[1]);
  await client.call('checkpoint', { mode: 'TRUNCATE' });
  await client.call('checkpoint', { mode: 'TRUNCATE' });
  assert.deepEqual(maintenance, ['PRAGMA optimize', 'PRAGMA wal_checkpoint(TRUNCATE)',
    'PRAGMA optimize', 'PRAGMA wal_checkpoint(TRUNCATE)']);
  assert.equal((await client.call('health')).schemaVersion, 8);
});

test('GC yields to extended SQLite busy and locked codes', async context => {
  const worker = new URL('../src/db/worker.mjs', import.meta.url);
  const bootstrap = `
    import { DatabaseSync } from 'node:sqlite';
    const { exec } = DatabaseSync.prototype;
    await import(${JSON.stringify(worker.href)});
    const codes = [261, 262];
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'BEGIN IMMEDIATE') throw Object.assign(new Error('locked'), { errcode: codes.shift() });
      return exec.call(this, sql);
    };
  `;
  const client = await openWorker(context, new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`));
  const empty = { deletedEvents: 0, deletedChunks: 0, deletedKeys: 0, slimmedEvents: 0, reclaimedPages: 0 };
  assert.deepEqual(await client.call('runShardedGc'), empty);
  assert.deepEqual(await client.call('runShardedGc'), empty);
});

test('GC shares a four-batch budget, yields to locks and never exposes partial output', async context => {
  const client = await openWorker(context);
  const db = new DatabaseSync(client.dbPath);
  context.after(() => db.close());
  db.exec(`
    INSERT INTO sessions(session_id, backend, cwd, effective_cwd, permission, start_fingerprint_json, created_at, updated_at)
      VALUES ('session', 'codex', '/', '/', 'read-only', '{}', 1, 1);
    INSERT INTO runs(run_id, session_id, turn, backend, status, permission, created_at, ended_at, final_text)
      VALUES ('old', 'session', 1, 'codex', 'completed', 'read-only', 1, 2, 'preview'),
             ('live', 'session', 2, 'codex', 'running', 'read-only', 1, 2, ''),
             ('pending', 'session', 3, 'codex', 'cancel_unconfirmed', 'read-only', 1, 2, '');
    WITH RECURSIVE numbers(num) AS (VALUES(1) UNION ALL SELECT num+1 FROM numbers WHERE num < 2500)
      INSERT INTO output_chunks SELECT 'old', num, num-1, 1, 'x' FROM numbers;
    INSERT INTO events SELECT run_id, 'event', 1, 1, 'message', '', '{}', 1, 1 FROM runs;
    INSERT INTO idempotency_keys(operation, key, run_id, response_json, created_at)
      SELECT 'start', run_id, run_id, '{}', 1 FROM runs;
  `);
  const gc = options => client.call('runShardedGc', { batchSize: 99999, ...options });
  const empty = { deletedEvents: 0, deletedChunks: 0, deletedKeys: 0, slimmedEvents: 0, reclaimedPages: 0 };
  assert.deepEqual(await gc({ budgetMs: 0 }), empty);
  db.exec('BEGIN IMMEDIATE');
  try {
    const start = performance.now();
    assert.deepEqual(await gc(), empty);
    assert.ok(performance.now() - start < 500);
  } finally {
    db.exec('ROLLBACK');
  }
  const first = await gc();
  const count = Object.values(first).reduce((sum, value) => sum + value, 0);
  assert.ok(count > 500 && count <= 2000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM output_chunks').get().n, 2500 - first.deletedChunks);
  const page = await client.call('readRunSection', { runId: 'old', section: 'output' });
  assert.equal(page.previewOnly, true);
  assert.equal(page.text, 'preview');
  const second = await gc();
  assert.equal(first.deletedChunks + second.deletedChunks, 2500);
  for (const table of ['events', 'idempotency_keys']) {
    assert.deepEqual(db.prepare(`SELECT run_id FROM ${table} ORDER BY run_id`).all().map(row => row.run_id), ['live', 'pending']);
  }
  const finalText = 'z'.repeat(80_000);
  await client.call('finalizeRun', { runId: 'live', sessionId: 'session', status: 'completed', finalText });
  const restored = await client.call('readRunSection', { runId: 'live', section: 'output', offset: 79_990 });
  assert.equal(restored.text, 'z'.repeat(10));
  assert.equal(restored.totalChars, finalText.length);
});
