import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { claudeToolOutputLimit, createClaudeStreamParser } from '../src/backends/claude/index.mjs';
import { codexToolOutputLimit } from '../src/backends/codex/index.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { syncSkills } from '../scripts/sync-skills.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setAge(targetPath, ageMs) {
  const ts = new Date(Date.now() - ageMs);
  utimesSync(targetPath, ts, ts);
}

test('Wave B Slice 2 (P0-6): worktree docs stay synced and unified on main-agent lifecycle', () => {
  const check = syncSkills({ root: ROOT, check: true });
  assert.equal(check.ok, true, `out-of-sync skill files: ${check.outOfSync.join(', ')}`);

  for (const rel of [
    'skills/references/orchestration.md',
    'skills/tensa/SKILL.md',
    'skills/universal.md'
  ]) {
    const doc = readFileSync(resolve(ROOT, rel), 'utf8');
    assert.doesNotMatch(doc, /keep human review and landing|Humans review, apply/, `${rel} still contains stale human-only wording`);
    assert.match(doc, /worktree_apply.*worktree_cleanup/s, `${rel} must document worktree_apply and worktree_cleanup`);
    assert.match(doc, /subagent_read\(diff\)/, `${rel} must reference subagent_read(diff)`);
  }

  const skill = readFileSync(resolve(ROOT, 'skills/tensa/SKILL.md'), 'utf8');
  assert.match(skill, /The main agent applies or cleans up via `subagent_run\(operation:…\)`; the local UI stays available for manual inspection\./);

  const universal = readFileSync(resolve(ROOT, 'skills/universal.md'), 'utf8');
  const hostSection = universal.slice(universal.indexOf('## Host Mechanics'));
  assert.match(hostSection, /subagent_read\(diff\)/);
  assert.match(hostSection, /worktree_apply/);
  assert.match(hostSection, /worktree_cleanup/);
});

test('Wave B Slice 2 (P1-7): runBackup rotates aged migration backups, orphan tmp files, and unreferenced install-* dirs while strictly preserving referenced ones', async t => {
  const dir = makeTempDir(t, 'wave-b-bak-');
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  mkdirSync(paths.backupsDir, { recursive: true });
  const DAY = 86_400_000;
  const HOUR = 3_600_000;

  // Migration backups: 3 aged (>14d) -> newest 1 must survive, older 2 + sidecars pruned
  const migOldest = join(paths.backupsDir, 'state-20260101000000-pre-v6.db');
  const migOldestWal = `${migOldest}-wal`;
  const migMiddle = join(paths.backupsDir, 'state-20260102000000-pre-v7.db');
  const migNewest = join(paths.backupsDir, 'state-20260103000000-pre-v8.db');
  for (const f of [migOldest, migOldestWal, migMiddle, migNewest]) writeFileSync(f, 'mig');
  setAge(migOldest, 30 * DAY);
  setAge(migOldestWal, 30 * DAY);
  setAge(migMiddle, 20 * DAY);
  setAge(migNewest, 15 * DAY);

  // Orphan *.tmp-* files: >1h pruned, <1h kept
  const tmpOld = join(paths.backupsDir, 'state-20261201.db.tmp-deadbeef');
  const tmpFresh = join(paths.backupsDir, 'state-20261220.db.tmp-fresh123');
  writeFileSync(tmpOld, 'tmp');
  writeFileSync(tmpFresh, 'tmp');
  setAge(tmpOld, 2 * HOUR);
  setAge(tmpFresh, 10 * 60_000);

  // install-* directories:
  // - install-referenced: >7d, referenced by sibling universal-install.json -> MUST BE KEPT
  // - install-stale-unref: >7d, NOT referenced -> MUST BE PRUNED
  // - install-recent-unref: <7d, NOT referenced -> MUST BE KEPT
  const installRef = join(paths.backupsDir, 'install-referenced');
  const installRefFile = join(installRef, '0');
  const installStale = join(paths.backupsDir, 'install-stale-unref');
  const installRecent = join(paths.backupsDir, 'install-recent-unref');
  for (const d of [installRef, installStale, installRecent]) mkdirSync(d, { recursive: true });
  writeFileSync(installRefFile, 'orig');
  writeFileSync(join(installStale, '0'), 'stale');
  writeFileSync(join(installRecent, '0'), 'recent');
  setAge(installRef, 12 * DAY);
  setAge(installStale, 10 * DAY);
  setAge(installRecent, 2 * DAY);

  writeFileSync(
    join(paths.stateDir, 'universal-install.json'),
    JSON.stringify({
      label: 'local.agy-subagents',
      clients: ['codex'],
      files: {
        '/Users/example/.codex/config.toml': {
          digest: 'abc',
          original: installRefFile
        }
      }
    }, null, 2)
  );

  const res = await db.call('runBackup', { keep: 7 });
  assert.equal(res.ok, true);
  assert.equal(res.cleaned.migrationBackups, 2);
  assert.equal(res.cleaned.tmpFiles, 1);
  assert.equal(res.cleaned.installDirs, 1);

  const entries = readdirSync(paths.backupsDir);
  assert.equal(entries.includes('state-20260103000000-pre-v8.db'), true, 'newest migration backup must survive even if >14d');
  assert.equal(entries.includes('state-20260102000000-pre-v7.db'), false, 'older >14d migration backup pruned');
  assert.equal(entries.includes('state-20260101000000-pre-v6.db'), false, 'oldest >14d migration backup pruned');
  assert.equal(entries.includes('state-20260101000000-pre-v6.db-wal'), false, 'pruned migration backup wal sidecar removed');

  assert.equal(entries.includes('state-20261201.db.tmp-deadbeef'), false, 'orphan tmp >1h pruned');
  assert.equal(entries.includes('state-20261220.db.tmp-fresh123'), true, 'fresh tmp <1h preserved');

  assert.equal(existsSync(installRef), true, 'referenced install-* dir must never be pruned');
  assert.equal(existsSync(installRefFile), true, 'referenced original backup file preserved');
  assert.equal(existsSync(installStale), false, 'unreferenced install-* dir >7d pruned');
  assert.equal(existsSync(installRecent), true, 'recent unreferenced install-* dir <7d preserved');

  // Fail-safe check: corrupted universal-install.json must prevent pruning any install-* dir
  const installProtected = join(paths.backupsDir, 'install-corrupt-guard');
  mkdirSync(installProtected, { recursive: true });
  setAge(installProtected, 15 * DAY);
  writeFileSync(join(paths.stateDir, 'universal-install.json'), '{not-valid-json');
  const res2 = await db.call('runBackup', { keep: 7 });
  assert.equal(res2.ok, true);
  assert.equal(existsSync(installProtected), true, 'corrupted manifest must fail-safe and skip install-* pruning');
});

test('Wave B Slice 2 (P1-8): runShardedGc slims >3d tool_call_update in place without changing toolCount and runs incremental_vacuum when freelist > 20%', async t => {
  const dir = makeTempDir(t, 'wave-b-slim-');
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  const now = Date.now();
  const DAY = 86_400_000;
  const oldEndedAt = now - 5 * DAY;
  const recentEndedAt = now - 1 * DAY;
  const largePayload = JSON.stringify({
    toolId: 't_big',
    name: 'Bash',
    status: 'ok',
    exitCode: 0,
    output: 'HEAD_MARKER\n' + 'X'.repeat(10_000) + '\nTAIL_MARKER'
  });

  const rawDb = new DatabaseSync(paths.stateDb);
  t.after(() => rawDb.close());
  assert.equal(rawDb.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2, 'new DB uses incremental auto_vacuum');

  rawDb.exec(`
    INSERT INTO sessions(session_id, backend, cwd, effective_cwd, permission, start_fingerprint_json, created_at, updated_at)
      VALUES ('s1', 'claude', '/tmp', '/tmp', 'read-only', '{}', ${oldEndedAt}, ${now});
    INSERT INTO runs(run_id, session_id, turn, backend, status, permission, created_at, ended_at)
      VALUES
        ('r_old', 's1', 1, 'claude', 'completed', 'read-only', ${oldEndedAt}, ${oldEndedAt}),
        ('r_recent', 's1', 2, 'claude', 'completed', 'read-only', ${recentEndedAt}, ${recentEndedAt}),
        ('r_active', 's1', 3, 'claude', 'running', 'read-only', ${oldEndedAt}, ${oldEndedAt});
  `);

  const insEv = rawDb.prepare(`
    INSERT INTO events(run_id, item_id, seq, updated_seq, type, status, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'ok', ?, ?, ?)
  `);
  insEv.run('r_old', 'tool:1', 1, 1, 'tool_call_update', largePayload, oldEndedAt, oldEndedAt);
  insEv.run('r_old', 'tool:2', 2, 2, 'tool_call_update', JSON.stringify({ toolId: 't_small', name: 'Read', output: 'ok' }), oldEndedAt, oldEndedAt);
  insEv.run('r_recent', 'tool:3', 1, 1, 'tool_call_update', largePayload, recentEndedAt, recentEndedAt);
  insEv.run('r_active', 'tool:4', 1, 1, 'tool_call_update', largePayload, oldEndedAt, oldEndedAt);

  const beforeRun = await db.call('getRun', { runId: 'r_old' });
  assert.equal(beforeRun.toolCount, 2);

  // While r_active is running, reclaimSpace must safely skip
  const skipped = await db.call('reclaimSpace', {});
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'active-runs');

  const gc = await db.call('runShardedGc', { retentionDays: 30, batchSize: 500 });
  assert.equal(gc.slimmedEvents, 1, 'only >3d finished run large tool_call_update is slimmed');

  const afterRun = await db.call('getRun', { runId: 'r_old' });
  assert.equal(afterRun.toolCount, 2, 'in-place slimming must preserve toolCount');

  const slimmedRow = rawDb.prepare("SELECT payload_json FROM events WHERE run_id = 'r_old' AND item_id = 'tool:1'").get();
  assert.ok(Buffer.byteLength(slimmedRow.payload_json, 'utf8') <= 2048, 'slimmed payload must be <= 2048 bytes');
  const slimmedObj = JSON.parse(slimmedRow.payload_json);
  assert.equal(slimmedObj.name, 'Bash');
  assert.equal(slimmedObj.truncated, true);

  const recentRow = rawDb.prepare("SELECT payload_json FROM events WHERE run_id = 'r_recent' AND item_id = 'tool:3'").get();
  assert.equal(recentRow.payload_json, largePayload, '<3d run event must remain untouched');

  const activeRow = rawDb.prepare("SELECT payload_json FROM events WHERE run_id = 'r_active' AND item_id = 'tool:4'").get();
  assert.equal(activeRow.payload_json, largePayload, 'active run event must remain untouched');

  // Now finish r_active, generate a large freelist (>20% of pages) via expired chunks, and verify incremental_vacuum reclaims pages
  rawDb.exec("UPDATE runs SET status = 'completed' WHERE run_id = 'r_active'");
  const veryOld = now - 60 * DAY;
  rawDb.exec(`
    INSERT INTO runs(run_id, session_id, turn, backend, status, permission, created_at, ended_at)
      VALUES ('r_expired', 's1', 4, 'claude', 'completed', 'read-only', ${veryOld}, ${veryOld});
  `);
  const insChunk = rawDb.prepare('INSERT INTO output_chunks(run_id, chunk_index, byte_offset, char_length, text) VALUES (?, ?, ?, ?, ?)');
  const chunkText = 'Z'.repeat(32_000);
  for (let i = 0; i < 40; i++) {
    insChunk.run('r_expired', i, i * 32_000, chunkText.length, chunkText);
  }
  const gc2 = await db.call('runShardedGc', { retentionDays: 30, batchSize: 500 });
  assert.equal(gc2.deletedChunks, 40);
  assert.ok(gc2.reclaimedPages > 0, `expected incremental_vacuum to reclaim pages, got ${gc2.reclaimedPages}`);

  const reclaim = await db.call('reclaimSpace', { pages: 500, minFreeRatio: 0 });
  assert.equal(reclaim.ok, true);
  assert.equal(reclaim.autoVacuum, 2);
});

test('Wave B Slice 2 (P1-8): read-tool outputs truncate at 2048 chars while Bash keeps 16384 chars', () => {
  assert.equal(claudeToolOutputLimit('Read'), 2048);
  assert.equal(claudeToolOutputLimit('Grep'), 2048);
  assert.equal(claudeToolOutputLimit('Glob'), 2048);
  assert.equal(claudeToolOutputLimit('WebFetch'), 2048);
  assert.equal(claudeToolOutputLimit('Bash'), 16_384);
  assert.equal(claudeToolOutputLimit('Edit'), 16_384);

  const events = [];
  const parser = createClaudeStreamParser({ runStartedAt: 0, now: () => 1000, onEvent: e => events.push(e) });
  parser.processMessage({
    type: 'assistant',
    message: {
      id: 'm1',
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'tool_use', id: 't_read', name: 'Read', input: { file_path: '/tmp/a.js' } },
        { type: 'tool_use', id: 't_grep', name: 'Grep', input: { pattern: 'foo' } },
        { type: 'tool_use', id: 't_bash', name: 'Bash', input: { command: 'npm test' } }
      ]
    }
  });
  const big10k = 'HEAD-' + 'a'.repeat(10_000) + '-TAIL';
  const big20k = 'BHEAD-' + 'b'.repeat(20_000) + '-BTAIL';
  parser.processMessage({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 't_read', content: big10k },
        { type: 'tool_result', tool_use_id: 't_grep', content: big10k },
        { type: 'tool_result', tool_use_id: 't_bash', content: big10k }
      ]
    }
  });
  parser.processMessage({
    type: 'assistant',
    message: {
      id: 'm2',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'tool_use', id: 't_bash2', name: 'Bash', input: { command: 'echo huge' } }]
    }
  });
  parser.processMessage({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 't_bash2', content: big20k }]
    }
  });
  parser.dispose();

  const byId = new Map(events.filter(e => e.type === 'tool_call_update').map(e => [e.itemId, e.payload]));
  assert.equal(byId.get('tool:t_read').truncated, true);
  assert.ok(byId.get('tool:t_read').output.length <= 2048);
  assert.equal(byId.get('tool:t_grep').truncated, true);
  assert.ok(byId.get('tool:t_grep').output.length <= 2048);
  assert.equal(byId.get('tool:t_bash').truncated, false, '10K Bash output must stay untruncated under 16K cap');
  assert.equal(byId.get('tool:t_bash').output.length, big10k.length);
  assert.equal(byId.get('tool:t_bash2').truncated, true);
  assert.ok(byId.get('tool:t_bash2').output.length <= 16_384 && byId.get('tool:t_bash2').output.length > 8000);

  // Codex limits
  assert.equal(codexToolOutputLimit({ type: 'command_execution' }), 16_384);
  assert.equal(codexToolOutputLimit({ type: 'file_change' }), 16_384);
  assert.equal(codexToolOutputLimit({ type: 'web_search' }), 2048);
  assert.equal(codexToolOutputLimit({ type: 'mcp_tool_call', tool: 'fs_read' }), 2048);
  assert.equal(codexToolOutputLimit({ type: 'mcp_tool_call', tool: 'grep_search' }), 2048);
  assert.equal(codexToolOutputLimit({ type: 'mcp_tool_call', tool: 'run_shell' }), 16_384);
});

test('Wave B Slice 2 (P2): scripts/build.mjs writes JS targets atomically via temp file + renameSync', () => {
  const src = readFileSync(resolve(ROOT, 'scripts/build.mjs'), 'utf8');
  const loopStart = src.indexOf('for (const t of targets)');
  const loopEnd = src.indexOf('Built ${targets.length} JS bundles cleanly.');
  assert.ok(loopStart >= 0 && loopEnd > loopStart);
  const block = src.slice(loopStart, loopEnd);
  assert.match(block, /outfile:\s*tmpOut/);
  assert.match(block, /chmodSync\(tmpOut,\s*0o755\)/);
  assert.match(block, /renameSync\(tmpOut,\s*t\.outfile\)/);
  assert.match(block, /rmSync\(tmpOut,\s*\{\s*force:\s*true\s*\}\)/);
});
