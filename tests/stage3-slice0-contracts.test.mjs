import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CURRENT_SCHEMA_VERSION, runMigrations } from '../src/db/schema.mjs';
import {
  DEFAULT_RELEASE_REPO,
  LEGACY_PLUGIN_ID,
  PLUGIN_ID,
  PLUGIN_VERSION,
  PRODUCT_NAME,
  RELEASE_EPOCH,
  getDataPaths,
  getDefaultPluginDataDir,
  getLegacyPluginDataDir,
  getTensaHomeDir
} from '../src/shared/constants.mjs';
import {
  AGY_SUBAGENT_DEPTH,
  AGY_SUBAGENT_RUN_ID,
  TENSA_SUBAGENT_DEPTH,
  TENSA_SUBAGENT_RUN_ID,
  buildSanitizedChildEnv,
  buildSubagentRecursionEnv,
  readSubagentRecursionEnv
} from '../src/shared/env.mjs';
import {
  DEFAULT_HOST_CONNECTOR_ID,
  HOST_META_AUDIT_KEY,
  LEGACY_HOST_CONNECTOR_ID,
  PREVIOUS_META_AUDIT_KEY
} from '../src/shared/host-contract.mjs';

const ROOT = resolve(import.meta.dirname, '..');

test('Stage 3 Slice 0: runMigrations fails closed when DB schema version is newer than supported', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    assert.throws(
      () => runMigrations(db),
      err => err.code === 'schema-version-too-new' &&
        err.currentVersion === CURRENT_SCHEMA_VERSION + 1 &&
        err.supportedVersion === CURRENT_SCHEMA_VERSION
    );
  } finally {
    db.close();
  }
});

test('Stage 3 Slice 0: Tensa constants, default/legacy data dirs, and release metadata are aligned', () => {
  assert.equal(PLUGIN_ID, 'tensa');
  assert.equal(LEGACY_PLUGIN_ID, 'agy-subagents');
  assert.equal(PRODUCT_NAME, 'Tensa');
  assert.equal(PLUGIN_VERSION, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal(RELEASE_EPOCH, 1);
  assert.equal(DEFAULT_RELEASE_REPO, 'luo-xiaohui/tensa');
  assert.equal(DEFAULT_HOST_CONNECTOR_ID, 'tensa-host');
  assert.equal(LEGACY_HOST_CONNECTOR_ID, 'mac-agent-host');
  assert.equal(HOST_META_AUDIT_KEY, 'tensa/auditId');
  assert.equal(PREVIOUS_META_AUDIT_KEY, 'agy-subagents/auditId');

  const home = '/tmp/tensa-test-home';
  assert.equal(getTensaHomeDir(home), join(home, '.local', 'share', 'tensa'));
  assert.equal(getLegacyPluginDataDir(home), join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-subagents'));
  assert.equal(getDefaultPluginDataDir(home, 'darwin'), join(home, 'Library', 'Application Support', 'Tensa'));
  assert.equal(getDefaultPluginDataDir(home, 'linux', {}), join(home, '.local', 'share', 'tensa'));
  assert.equal(getDefaultPluginDataDir(home, 'linux', { XDG_DATA_HOME: '/var/xdg' }), '/var/xdg/tensa');

  const paths = getDataPaths('/tmp/tensa-data', { home });
  assert.equal(paths.legacyBridgeDir, join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-subagents', 'runtime', 'mac-agent-bridge'));
  assert.equal(paths.migrationSentinel, join('/tmp/tensa-data', 'state', 'migration.done'));
  assert.equal(paths.updateCacheJson, join('/tmp/tensa-data', 'state', 'update-check.json'));

  const archivePath = join(ROOT, 'docs', 'history', 'pre-1.0.md');
  assert.ok(existsSync(archivePath), 'pre-1.0 history archive must exist');
  const archive = readFileSync(archivePath, 'utf8');
  assert.ok(archive.includes('v7.25.0') && archive.includes('v0.1.0'));
  assert.doesNotMatch(archive, /\/Users\/(?!\.\.\.|<)[a-zA-Z0-9._-]+\//);
});

test('Stage 3 Slice 0: dual-track recursion env and sanitized child env cover both TENSA_* and AGY_SUBAGENTS_*', () => {
  const rec = buildSubagentRecursionEnv('run_123', 2);
  assert.equal(rec[TENSA_SUBAGENT_RUN_ID], 'run_123');
  assert.equal(rec[TENSA_SUBAGENT_DEPTH], '2');
  assert.equal(rec[AGY_SUBAGENT_RUN_ID], 'run_123');
  assert.equal(rec[AGY_SUBAGENT_DEPTH], '2');

  assert.deepEqual(readSubagentRecursionEnv({ [TENSA_SUBAGENT_RUN_ID]: 'r1' }), { runId: 'r1', depth: 0, isManagedChild: true });
  assert.deepEqual(readSubagentRecursionEnv({ [AGY_SUBAGENT_DEPTH]: '1' }), { runId: '', depth: 1, isManagedChild: true });
  assert.deepEqual(readSubagentRecursionEnv({}), { runId: '', depth: 0, isManagedChild: false });

  const clean = buildSanitizedChildEnv({}, {
    TENSA_UI_TOKEN: 'secret1',
    TENSA_ADMIN_KEY: 'secret2',
    TENSA_UNIVERSAL: '1',
    TENSA_ALLOW_TEST_PEERS: '1',
    AGY_SUBAGENTS_UI_TOKEN: 'secret3',
    SAFE_VAR: 'ok'
  });
  assert.equal(clean.TENSA_UI_TOKEN, undefined);
  assert.equal(clean.TENSA_ADMIN_KEY, undefined);
  assert.equal(clean.TENSA_UNIVERSAL, undefined);
  assert.equal(clean.TENSA_ALLOW_TEST_PEERS, undefined);
  assert.equal(clean.AGY_SUBAGENTS_UI_TOKEN, undefined);
  assert.equal(clean.SAFE_VAR, 'ok');
});

test('Stage 3 Slice 0: db-worker rejects future-schema non-WAL DB without mutating header or creating WAL/SHM', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-db-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'future.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY)');
  db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 2}`);
  db.close();
  const shaBefore = createHash('sha256').update(readFileSync(dbPath)).digest('hex');

  const workerErr = await new Promise((resolveDone) => {
    const w = new Worker(join(ROOT, 'src', 'db', 'worker.mjs'), {
      workerData: { dbPath }
    });
    w.on('error', err => resolveDone(err));
    w.on('exit', code => resolveDone(new Error(`unexpected exit ${code}`)));
  });

  assert.equal(workerErr.code, 'schema-version-too-new');
  assert.equal(existsSync(`${dbPath}-wal`), false, 'must not create -wal file');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'must not create -shm file');
  const shaAfter = createHash('sha256').update(readFileSync(dbPath)).digest('hex');
  assert.equal(shaAfter, shaBefore, 'future-schema DB bytes must remain untouched');
});
