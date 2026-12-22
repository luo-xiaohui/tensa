import { randomUUID } from 'node:crypto';
import { redactText } from '../shared/redact.mjs';

export const CURRENT_SCHEMA_VERSION = 8;
/** Upper bound (UTF-16 code units) of the full task prompt kept in `runs.prompt_full`. */
export const PROMPT_FULL_MAX_CHARS = 64 * 1024;

function ensureColumn(db, table, name, definition) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

export function runMigrations(db) {
  // Verify FTS5 + trigram tokenizer support up front
  const check = db.prepare('PRAGMA user_version').get();
  const currentVersion = Number(check?.user_version || 0);
  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    const err = new Error(
      `Database schema version ${currentVersion} is newer than supported version ${CURRENT_SCHEMA_VERSION}. ` +
      `Upgrade Tensa or explicitly restore a pre-migration backup before rolling back.`
    );
    err.code = 'schema-version-too-new';
    err.currentVersion = currentVersion;
    err.supportedVersion = CURRENT_SCHEMA_VERSION;
    throw err;
  }

  if (currentVersion < 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY,
          backend TEXT NOT NULL,
          role TEXT DEFAULT '',
          title TEXT DEFAULT '',
          conversation_id TEXT DEFAULT '',
          cwd TEXT NOT NULL,
          effective_cwd TEXT NOT NULL,
          model TEXT DEFAULT '',
          effort TEXT DEFAULT '',
          permission TEXT NOT NULL,
          backend_session_id TEXT DEFAULT '',
          start_fingerprint_json TEXT NOT NULL,
          worktree_path TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'idle',
          turn_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sessions_conv ON sessions(conversation_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sessions_backend_status ON sessions(backend, status);

        CREATE TABLE IF NOT EXISTS runs (
          run_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          turn INTEGER NOT NULL,
          backend TEXT NOT NULL,
          status TEXT NOT NULL,
          prompt_summary TEXT DEFAULT '',
          permission TEXT NOT NULL,
          clamped_from TEXT,
          overridden_json TEXT,
          has_images INTEGER NOT NULL DEFAULT 0,
          settings_version INTEGER NOT NULL DEFAULT 1,
          pid INTEGER,
          pgid INTEGER,
          proc_start_time TEXT,
          final_text TEXT DEFAULT '',
          output_bytes INTEGER NOT NULL DEFAULT 0,
          error_code TEXT,
          error_message TEXT,
          last_seq INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          started_at INTEGER,
          ended_at INTEGER,
          FOREIGN KEY (session_id) REFERENCES sessions(session_id)
        );

        CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, turn DESC);
        CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

        CREATE TABLE IF NOT EXISTS events (
          run_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          updated_seq INTEGER NOT NULL,
          type TEXT NOT NULL,
          status TEXT DEFAULT '',
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, item_id)
        );

        CREATE INDEX IF NOT EXISTS idx_events_run_updated_seq ON events(run_id, updated_seq ASC);
        CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events(run_id, seq ASC);

        CREATE TABLE IF NOT EXISTS usage_metrics (
          run_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          backend TEXT NOT NULL,
          model TEXT DEFAULT '',
          context_tokens INTEGER,
          context_window INTEGER,
          compact_window INTEGER,
          compact_source TEXT DEFAULT 'none',
          input_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_create_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_ttl TEXT DEFAULT '',
          cost_usd REAL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_metrics(session_id);

        CREATE TABLE IF NOT EXISTS idempotency_keys (
          key TEXT PRIMARY KEY,
          operation TEXT NOT NULL,
          session_id TEXT,
          run_id TEXT,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys(created_at);

        CREATE TABLE IF NOT EXISTS worktrees (
          session_id TEXT PRIMARY KEY,
          repo_common_dir TEXT NOT NULL,
          source_cwd TEXT NOT NULL,
          worktree_path TEXT NOT NULL,
          branch_name TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          base_mode TEXT NOT NULL,
          snapshot_ref TEXT DEFAULT '',
          snapshot_hash TEXT DEFAULT '',
          review_summary TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_worktrees_status ON worktrees(status);

        CREATE TABLE IF NOT EXISTS output_chunks (
          run_id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          byte_offset INTEGER NOT NULL,
          char_length INTEGER NOT NULL DEFAULT 0,
          text TEXT NOT NULL,
          PRIMARY KEY (run_id, chunk_index)
        );

        CREATE TABLE IF NOT EXISTS search_docs (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          tools_meta TEXT NOT NULL DEFAULT ''
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
          title,
          summary,
          tools_meta,
          content='search_docs',
          content_rowid='rowid',
          tokenize='trigram'
        );

        CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
          INSERT INTO search_fts(rowid, title, summary, tools_meta)
          VALUES (new.rowid, new.title, new.summary, new.tools_meta);
        END;

        CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
          INSERT INTO search_fts(search_fts, rowid, title, summary, tools_meta)
          VALUES ('delete', old.rowid, old.title, old.summary, old.tools_meta);
        END;

        CREATE TRIGGER IF NOT EXISTS search_docs_au AFTER UPDATE ON search_docs BEGIN
          INSERT INTO search_fts(search_fts, rowid, title, summary, tools_meta)
          VALUES ('delete', old.rowid, old.title, old.summary, old.tools_meta);
          INSERT INTO search_fts(rowid, title, summary, tools_meta)
          VALUES (new.rowid, new.title, new.summary, new.tools_meta);
        END;
      `);
      db.exec('PRAGMA user_version = 1');
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  const afterV1 = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
  if (afterV1 < 2) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const cols = db.prepare('PRAGMA table_info(output_chunks)').all();
      if (!cols.some(c => c.name === 'char_length')) {
        db.exec('ALTER TABLE output_chunks ADD COLUMN char_length INTEGER NOT NULL DEFAULT 0');
      }
      // Backfill exact UTF-16 char_length and byte_offset (charOffset) on legacy v1 rows!
      const legacyRuns = db.prepare('SELECT DISTINCT run_id FROM output_chunks WHERE char_length = 0').all();
      const selRows = db.prepare('SELECT chunk_index, text FROM output_chunks WHERE run_id = ? ORDER BY chunk_index ASC');
      const updRow = db.prepare('UPDATE output_chunks SET byte_offset = ?, char_length = ? WHERE run_id = ? AND chunk_index = ?');
      for (const lr of legacyRuns) {
        let charOff = 0;
        for (const r of selRows.all(lr.run_id)) {
          const len = (r.text || '').length;
          updRow.run(charOff, len, lr.run_id, r.chunk_index);
          charOff += len;
        }
      }
      db.exec(`PRAGMA user_version = 2`);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  const afterV2 = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
  if (afterV2 < 3) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const usageCols = db.prepare('PRAGMA table_info(usage_metrics)').all();
      if (!usageCols.some(c => c.name === 'speed_tps')) {
        db.exec('ALTER TABLE usage_metrics ADD COLUMN speed_tps REAL');
      }
      const runCols = db.prepare('PRAGMA table_info(runs)').all();
      if (!runCols.some(c => c.name === 'output_state')) {
        db.exec("ALTER TABLE runs ADD COLUMN output_state TEXT NOT NULL DEFAULT 'full'");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS wake_batches (
          batch_id TEXT PRIMARY KEY,
          generation INTEGER NOT NULL DEFAULT 1,
          run_ids_json TEXT NOT NULL,
          run_ids_key TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'all',
          owner_conv_id TEXT NOT NULL,
          auto_single INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'armed',
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_wake_batches_state ON wake_batches(state, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_wake_batches_conv ON wake_batches(owner_conv_id, state);
      `);
      db.exec('PRAGMA user_version = 3');
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  // v4: keep the complete task prompt (bounded) next to the 500-char `prompt_summary` preview, so the
  // UI can lazily load it on demand (`runs.prompt`) without bloating list / detail payloads.
  // Additive & idempotent: legacy rows keep `prompt_full = ''` / `prompt_chars = 0` (preview only).
  const afterV3 = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
  if (afterV3 < 4) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const runCols = db.prepare('PRAGMA table_info(runs)').all();
      if (!runCols.some(c => c.name === 'prompt_full')) {
        db.exec("ALTER TABLE runs ADD COLUMN prompt_full TEXT NOT NULL DEFAULT ''");
      }
      if (!runCols.some(c => c.name === 'prompt_chars')) {
        db.exec('ALTER TABLE runs ADD COLUMN prompt_chars INTEGER NOT NULL DEFAULT 0');
      }
      db.exec('PRAGMA user_version = 4');
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  const afterV4 = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
  if (afterV4 < 5) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        ALTER TABLE idempotency_keys RENAME TO idempotency_keys_v4;
        CREATE TABLE idempotency_keys (
          operation TEXT NOT NULL,
          key TEXT NOT NULL,
          request_digest TEXT,
          session_id TEXT,
          run_id TEXT,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (operation, key)
        );
        INSERT INTO idempotency_keys (operation, key, session_id, run_id, response_json, created_at)
          SELECT operation, key, session_id, run_id, response_json, created_at FROM idempotency_keys_v4;
        DROP TABLE idempotency_keys_v4;
        CREATE INDEX idx_idempotency_created ON idempotency_keys(created_at);
        CREATE INDEX idx_idempotency_key ON idempotency_keys(key);

        ALTER TABLE sessions ADD COLUMN latest_status_phase TEXT NOT NULL DEFAULT '';
        UPDATE sessions SET latest_status_phase = CASE
          WHEN status IN ('input_required', 'auth_required') THEN status
          WHEN status = 'running' THEN COALESCE((
            SELECT json_extract(e.payload_json, '$.phase')
            FROM runs r JOIN events e ON e.run_id = r.run_id AND e.item_id = 'status_line'
            WHERE r.session_id = sessions.session_id AND r.turn = sessions.turn_count
              AND json_extract(e.payload_json, '$.phase') IN ('waiting_approval', 'input_required', 'auth_required', 'paused')
          ), 'running')
          WHEN status = 'idle' AND turn_count > 0 THEN 'done'
          WHEN status IN ('failed', 'interrupted', 'cancel_unconfirmed') THEN 'error'
          ELSE ''
        END;

        CREATE TABLE queued_follow_ups (
          session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
          revision TEXT NOT NULL,
          prompt TEXT NOT NULL,
          error_json TEXT
        );
        PRAGMA user_version = 5;
      `);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  if (currentVersion < 6) {
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureColumn(db, 'usage_metrics', 'thinking_tokens', 'INTEGER');
      db.exec('PRAGMA user_version = 6');
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  if (currentVersion < 7) {
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureColumn(db, 'sessions', 'owner_key', "TEXT NOT NULL DEFAULT ''");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_key);
        PRAGMA user_version = 7;
      `);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  if (currentVersion < 8) {
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureColumn(db, 'sessions', 'owner_key', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'sessions', 'updated_at', 'INTEGER NOT NULL DEFAULT 0');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_owner_updated ON sessions(owner_key, updated_at DESC, session_id DESC);
        PRAGMA user_version = 8;
      `);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  // Additive non-breaking column on runs so Turn-N retries know whether image attachments were attached.
  const hasRunsTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get());
  if (hasRunsTable) ensureColumn(db, 'runs', 'has_images', 'INTEGER NOT NULL DEFAULT 0');
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  if (hasTable.get('worktrees')) ensureColumn(db, 'worktrees', 'review_summary', "TEXT DEFAULT ''");
  if (hasTable.get('usage_metrics')) {
    ensureColumn(db, 'usage_metrics', 'usage_source', "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, 'usage_metrics', 'last_usage_json', "TEXT NOT NULL DEFAULT ''");
    const usageCols = new Set(db.prepare('PRAGMA table_info(usage_metrics)').all().map(c => c.name));
    if (usageCols.has('updated_at')) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_usage_updated ON usage_metrics(updated_at DESC);');
    }
  }
  if (!hasRunsTable || !hasTable.get('sessions')) return;

  // Minimal legacy fixtures may not have all lifecycle timestamps.
  const runCols = new Set(db.prepare('PRAGMA table_info(runs)').all().map(c => c.name));
  if (['ended_at', 'started_at', 'created_at', 'run_id'].every(name => runCols.has(name))) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_runs_activity ON runs(COALESCE(ended_at, started_at, created_at), run_id)');
  }

  // Keep v8 readable by older daemons. A rollback may populate the legacy table again.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS queued_follow_up_items (
        item_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        command_id TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        revision TEXT NOT NULL,
        prompt TEXT NOT NULL,
        permission TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'queue' CHECK(mode IN ('queue','steer')),
        notify_parent INTEGER NOT NULL DEFAULT 1,
        error_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_queue_order ON queued_follow_up_items(session_id, position ASC, created_at ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_command ON queued_follow_up_items(session_id, command_id) WHERE command_id != '';
      CREATE TABLE IF NOT EXISTS follow_up_receipts (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        command_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        PRIMARY KEY(session_id, command_id)
      );
      CREATE TABLE IF NOT EXISTS steer_deliveries (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        command_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
        backend_turn_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        prompt_redacted TEXT NOT NULL,
        permission TEXT NOT NULL,
        notify_parent INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('prepared','sending','accepted','queued','rejected','unknown')),
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, command_id)
      );
      CREATE INDEX IF NOT EXISTS idx_steer_run ON steer_deliveries(run_id, state);
      CREATE INDEX IF NOT EXISTS idx_steer_item ON steer_deliveries(item_id, state);
      CREATE TABLE IF NOT EXISTS run_links (
        from_run_id TEXT NOT NULL,
        to_run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('steer','queued','quota_retry')),
        command_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (from_run_id, to_run_id)
      );
      CREATE INDEX IF NOT EXISTS idx_links_session ON run_links(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_links_from ON run_links(from_run_id);
      CREATE INDEX IF NOT EXISTS idx_links_to ON run_links(to_run_id);
      CREATE TABLE IF NOT EXISTS session_wake_holds (
        session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
        from_run_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'queued',
        command_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // Additive v8 extension. NULL identifies items written before this field existed.
    ensureColumn(db, 'queued_follow_up_items', 'requires_original', 'INTEGER');
    ensureColumn(db, 'queued_follow_up_items', 'request_digest', "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, 'steer_deliveries', 'fallback', "TEXT NOT NULL DEFAULT 'queue'");
    ensureColumn(db, 'runs', 'requires_original', 'INTEGER');
    db.exec(`
      CREATE TABLE IF NOT EXISTS quota_retry_receipts (
        source_run_id TEXT PRIMARY KEY,
        source_session_id TEXT NOT NULL,
        target_run_id TEXT NOT NULL UNIQUE,
        target_session_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    db.exec('CREATE INDEX IF NOT EXISTS idx_holds_run ON session_wake_holds(from_run_id)');
    if (hasTable.get('queued_follow_ups')) {
      const insert = db.prepare(`INSERT INTO queued_follow_up_items
        (item_id, session_id, position, revision, prompt, error_json, created_at, updated_at)
        SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ?, ?, ?, ?, ?
        FROM queued_follow_up_items WHERE session_id = ?`);
      const now = Date.now();
      for (const row of db.prepare('SELECT q.* FROM queued_follow_ups q INNER JOIN sessions s ON s.session_id = q.session_id').iterate()) {
        insert.run(randomUUID(), row.session_id, row.revision, redactText(row.prompt), row.error_json, now, now, row.session_id);
      }
      db.exec('DELETE FROM queued_follow_ups');
    }
    // Idempotent repair: legacy submission-unknown runs were saved as input_required ("待补充输入")
    // even though unconfirmed dispatch is a terminal failure, never a prompt asking for user input.
    const hasCol = (table, col) =>
      hasTable.get(table) && db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
    if (hasCol('runs', 'status') && hasCol('runs', 'error_code') && hasCol('runs', 'turn')
        && hasCol('sessions', 'status') && hasCol('sessions', 'latest_status_phase')) {
      db.exec(`
        UPDATE runs SET status = 'failed'
          WHERE status = 'input_required' AND error_code = 'submission-unknown';
        UPDATE sessions SET status = 'failed', latest_status_phase = 'error'
          WHERE status = 'input_required' AND EXISTS (
            SELECT 1 FROM runs r
            WHERE r.session_id = sessions.session_id
              AND r.error_code = 'submission-unknown'
              AND r.turn = (SELECT MAX(r2.turn) FROM runs r2 WHERE r2.session_id = sessions.session_id)
          );
      `);
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}
