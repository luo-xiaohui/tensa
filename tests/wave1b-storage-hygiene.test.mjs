import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventBus } from '../src/core/event-bus.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { DbClient } from '../src/db/client.mjs';
import { LIMITS, getDataPaths, isMigrationBackupName, parseDailyBackupDay } from '../src/shared/constants.mjs';
import { boundEventPayload, boundEventPayloadJson } from '../src/shared/event-bounds.mjs';

test('Wave 1B-4: event payload bounding caps tool_call_update at 32 KiB and generic events at 256 KiB with head/tail & JSON-escape safety', async t => {
  const hugeOutput = 'HEADER_LINE\n' + '中文输出内容🚀'.repeat(4000) + '\nTAIL_ERROR_LINE';
  const boundedTool = boundEventPayload('tool_call_update', {
    toolName: 'bash',
    status: 'ok',
    command: 'npm test',
    output: hugeOutput
  });
  assert.equal(boundedTool.truncated, true);
  assert.ok(boundedTool.payloadBytes <= LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES,
    `expected <= ${LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES}, got ${boundedTool.payloadBytes}`);
  assert.equal(boundedTool.payload.toolName, 'bash');
  assert.equal(boundedTool.payload.truncated, true);
  assert.ok(boundedTool.payload.originalBytes > 60_000);
  const parsedTool = JSON.parse(boundedTool.payloadJson);
  assert.match(parsedTool.output || parsedTool.text || '', /HEADER_LINE/);
  assert.match(parsedTool.output || parsedTool.text || '', /TAIL_ERROR_LINE/);

  // Worst-case JSON-escaping expansion (control chars expand 6x under JSON.stringify) still obeys byte cap
  const escapedStress = boundEventPayload('tool_call_update', {
    toolName: 'bash',
    output: '\u0000\n"\\'.repeat(20_000)
  });
  assert.equal(escapedStress.truncated, true);
  assert.ok(Buffer.byteLength(escapedStress.payloadJson, 'utf8') <= LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES);

  // P1-4: 17 preserved metadata keys stuffed with NUL chars + short text still respects cap
  const metaKeys = [
    'id', 'callId', 'tool', 'toolName', 'name', 'category', 'phase', 'status',
    'exitCode', 'ok', 'filePath', 'path', 'label', 'title', 'step', 'index', 'kind'
  ];
  const nulMetaPayload = Object.fromEntries(metaKeys.map(k => [k, '\0'.repeat(400)]));
  nulMetaPayload.text = 'x';
  const boundedNul = boundEventPayload('tool_call_update', nulMetaPayload);
  assert.equal(boundedNul.truncated, true);
  assert.ok(boundedNul.payloadBytes <= LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES);
  assert.ok(Buffer.byteLength(boundEventPayloadJson('tool_call_update', JSON.stringify(nulMetaPayload)), 'utf8') <= LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES);

  // P1-5: deeply nested JSON never throws RangeError or rolls back sibling events in upsertEventsBatch
  const deepJson = '['.repeat(100_000) + '0' + ']'.repeat(100_000);
  const boundedDeep = JSON.parse(boundEventPayloadJson('tool_call', deepJson));
  assert.equal(boundedDeep.truncated, true);
  assert.equal(boundedDeep.reason, 'nesting-limit');

  const small = boundEventPayload('tool_call_update', { toolName: 'read_file', output: 'hello' });
  assert.equal(small.truncated, false);
  assert.equal(small.payload.output, 'hello');

  const hugeThinking = boundEventPayload('thinking', { text: 'T'.repeat(300_000) });
  assert.equal(hugeThinking.truncated, true);
  assert.ok(hugeThinking.payloadBytes <= LIMITS.MAX_EVENT_PAYLOAD_BYTES);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1b-evcap-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  const session = {
    sessionId: 'codex_evcap',
    backend: 'codex',
    cwd: dir,
    effectiveCwd: dir,
    permission: 'read-only',
    startFingerprint: {}
  };
  await db.call('acceptRun', {
    session,
    run: { runId: 'run_evcap', turn: 1, backend: 'codex', permission: 'read-only', promptSummary: 'test', createdAt: Date.now() }
  });

  const bus = new EventBus(db);
  const rec = bus.emit('run_evcap', {
    itemId: 'tool-1',
    type: 'tool_call_update',
    status: 'ok',
    payload: { toolName: 'bash', output: 'A'.repeat(90_000) }
  });
  assert.equal(rec.payload.truncated, true);
  await bus.flush({ strict: true });

  await db.call('upsertEventsBatch', {
    items: [
      {
        runId: 'run_evcap',
        itemId: 'tool-direct',
        seq: 2,
        updatedSeq: 2,
        type: 'tool_call_update',
        status: 'ok',
        payloadJson: JSON.stringify({ toolName: 'grep', output: 'B'.repeat(80_000) })
      },
      {
        runId: 'run_evcap',
        itemId: 'tool-nul-meta',
        seq: 3,
        updatedSeq: 3,
        type: 'tool_call_update',
        status: 'ok',
        payloadJson: JSON.stringify(nulMetaPayload)
      },
      {
        runId: 'run_evcap',
        itemId: 'tool-deep',
        seq: 4,
        updatedSeq: 4,
        type: 'tool_call',
        status: 'ok',
        payloadJson: deepJson
      },
      {
        runId: 'run_evcap',
        itemId: 'tool-sibling-ok',
        seq: 5,
        updatedSeq: 5,
        type: 'tool_call_update',
        status: 'ok',
        payload: { toolName: 'read_file', output: 'preserved sibling' }
      }
    ]
  });

  const rawDb = new DatabaseSync(paths.stateDb);
  t.after(() => rawDb.close());
  const rows = rawDb.prepare("SELECT item_id, payload_json FROM events WHERE run_id = 'run_evcap'").all();
  assert.equal(rows.length, 5, 'all events including sibling persisted without batch rollback');
  for (const row of rows) {
    assert.ok(Buffer.byteLength(row.payload_json, 'utf8') <= LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES,
      `${row.item_id} exceeded cap: ${Buffer.byteLength(row.payload_json, 'utf8')}`);
    if (row.item_id === 'tool-deep') {
      assert.equal(JSON.parse(row.payload_json).reason, 'nesting-limit');
    } else if (row.item_id === 'tool-sibling-ok') {
      assert.equal(JSON.parse(row.payload_json).output, 'preserved sibling');
    } else {
      assert.equal(JSON.parse(row.payload_json).truncated, true);
    }
  }
  assert.ok(Buffer.byteLength(boundEventPayloadJson('tool_call_update', 'not-json-' + 'x'.repeat(60_000)), 'utf8') <= LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES);

  // P1-5 follow-up: under-budget deep JSON (12k tool, 100k generic) and nested streaming payload never crash emit or getRunEvents
  const deep = depth => '['.repeat(depth) + '0' + ']'.repeat(depth);
  const nestedStream = bus.emit('run_evcap', {
    itemId: 'nested-stream',
    type: 'thinking_delta',
    status: 'running',
    payload: { text: JSON.parse(deep(12_000)) }
  });
  assert.equal(nestedStream.payload.reason, 'nesting-limit');
  await bus.flush({ strict: true });

  await db.call('upsertEventsBatch', {
    items: [
      { runId: 'run_evcap', itemId: 'nested-small-tool', type: 'tool_call', seq: 10, payloadJson: deep(12_000) },
      { runId: 'run_evcap', itemId: 'nested-generic', type: 'thinking', seq: 11, payloadJson: deep(100_000) },
      { runId: 'run_evcap', itemId: 'normal-sibling', type: 'tool_call', seq: 12, payload: { output: 'preserved' } }
    ]
  });
  const roundtrip = await db.call('getRunEvents', { runId: 'run_evcap' });
  const eventMap = new Map(roundtrip.map(ev => [ev.itemId, ev.payload]));
  for (const id of ['nested-stream', 'nested-small-tool', 'nested-generic']) {
    assert.equal(eventMap.get(id)?.reason, 'nesting-limit', `${id} must normalize to nesting-limit`);
  }
  assert.equal(eventMap.get('normal-sibling')?.output, 'preserved');

  // Scalar streaming text containing brackets/quotes/backslashes stays on the fast path intact
  const plainText = '["\\'.repeat(100_000);
  const stream = bus.emit('run_evcap', {
    itemId: 'plain-stream',
    type: 'text_delta',
    status: 'running',
    payload: { text: plainText, source: 'claude' }
  });
  assert.equal(stream.payload.text, plainText);
});

test('Wave 1B-4: backup policy preserves legacy migration backups untouched while rolling daily backups to 7 days', async t => {
  assert.equal(isMigrationBackupName('state-20261212025102-pre-v7.db'), true);
  assert.equal(isMigrationBackupName('state-20261211-202534-pre-core.db'), true);
  assert.equal(parseDailyBackupDay('state-20261212025102-pre-v7.db'), '');
  assert.equal(parseDailyBackupDay('state-20261218012607.db'), '20261218');

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1b-bak-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  mkdirSync(paths.backupsDir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const migrationFiles = [
    'state-20261212025102-pre-v7.db',
    'state-20261211-202534-pre-core.db',
    `state-${today}000001-pre-v9.db`
  ];
  const migrationSidecar = 'state-20261212025102-pre-v7.db-wal';
  const installDir = join(paths.backupsDir, 'install-legacy-001');
  mkdirSync(installDir, { recursive: true });

  const dailyOld = [
    'state-20261201120000.db',
    'state-20261202120000.db',
    'state-20261203120000.db',
    'state-20261204120000.db',
    'state-20261205120000.db',
    'state-20261206120000.db',
    'state-20261207120000.db',
    'state-20261208120000.db'
  ];
  for (const f of [...migrationFiles, migrationSidecar, ...dailyOld, 'state-20261201120000.db-wal', 'state-20261201120000.db-shm']) {
    writeFileSync(join(paths.backupsDir, f), 'stub');
  }

  const daemon = new SubagentsDaemon({ dataDir: join(dir, 'data') });
  daemon.db = db;
  await daemon._runDailyBackup();

  const remaining = readdirSync(paths.backupsDir);
  for (const m of [...migrationFiles, migrationSidecar, 'install-legacy-001']) {
    assert.ok(remaining.includes(m), `migration artifact must be preserved: ${m}`);
  }
  const remainingDaily = remaining.filter(f => Boolean(parseDailyBackupDay(f))).sort();
  assert.equal(remainingDaily.length, 7);
  assert.ok(remainingDaily.some(f => parseDailyBackupDay(f) === today), 'created today daily backup despite today migration backup');
  assert.equal(remaining.includes('state-20261201120000.db'), false);
  assert.equal(remaining.includes('state-20261202120000.db'), false);
  assert.equal(remaining.includes('state-20261201120000.db-wal'), false, 'pruned daily backup wal cleaned');
  assert.equal(remaining.includes('state-20261201120000.db-shm'), false, 'pruned daily backup shm cleaned');
  assert.equal(existsSync(join(paths.backupsDir, basename(remainingDaily.at(-1)))), true);
});

test('Wave 1B-4: GC reclaims expired events/chunks/keys even when session holds an active worktree, without touching worktree or run preview', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1b-gc-wt-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  const rawDb = new DatabaseSync(paths.stateDb);
  t.after(() => rawDb.close());
  rawDb.exec(`
    INSERT INTO sessions(session_id, backend, cwd, effective_cwd, permission, start_fingerprint_json, worktree_path, created_at, updated_at)
      VALUES ('s_wt', 'codex', '/repo', '/wt/s_wt', 'workspace-exec', '{}', '/wt/s_wt', 1, 1);
    INSERT INTO worktrees(session_id, repo_common_dir, source_cwd, worktree_path, branch_name, base_sha, base_mode, status, created_at, updated_at)
      VALUES ('s_wt', '/repo/.git', '/repo', '/wt/s_wt', 'sub/s_wt', 'abc123', 'head', 'active', 1, 1);
    INSERT INTO runs(run_id, session_id, turn, backend, status, permission, created_at, ended_at, final_text)
      VALUES ('r_old_wt', 's_wt', 1, 'codex', 'completed', 'workspace-exec', 1, 2, 'kept preview');
    INSERT INTO events(run_id, item_id, seq, updated_seq, type, status, payload_json, created_at, updated_at)
      VALUES ('r_old_wt', 'ev1', 1, 1, 'tool_call_update', 'ok', '{"output":"old"}', 1, 1);
    INSERT INTO output_chunks(run_id, chunk_index, byte_offset, char_length, text)
      VALUES ('r_old_wt', 0, 0, 12, 'kept preview');
    INSERT INTO idempotency_keys(operation, key, session_id, run_id, response_json, created_at)
      VALUES ('run', 'k_old', 's_wt', 'r_old_wt', '{}', 1);
  `);

  const gc = await db.call('runShardedGc', { retentionDays: 30, batchSize: 500 });
  assert.equal(gc.deletedEvents, 1, 'expired event reclaimed despite active worktree');
  assert.equal(gc.deletedChunks, 1, 'expired chunk reclaimed despite active worktree');
  assert.equal(gc.deletedKeys, 1, 'expired idempotency key reclaimed despite active worktree');

  assert.equal(rawDb.prepare("SELECT status FROM worktrees WHERE session_id = 's_wt'").get()?.status, 'active');
  const runRow = rawDb.prepare("SELECT final_text, output_state FROM runs WHERE run_id = 'r_old_wt'").get();
  assert.equal(runRow.final_text, 'kept preview');
  assert.equal(runRow.output_state, 'preview_only');
});
