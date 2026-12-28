import { createHash } from 'node:crypto';
import { HANDOFF_EVENT_PREFIX, HANDOFF_SNAPSHOT_EVENT_ID as snapshotId, HANDOFF_SUMMARY_EVENT_ID as summaryId,
  HANDOFF_ORIGIN_EVENT_ID as originId, handoffChangesEventId, HANDOFF_LIMITS } from '../shared/handoff-contract.mjs';

const digest = json => createHash('sha256').update(json).digest('hex');
const incomplete = { evidenceState: 'incomplete', reason: 'evidence-incomplete' };
const pageSize = HANDOFF_LIMITS.maxChangesPerPage;

// All writes are inside the caller's acceptRun or finalizeRun transaction.
export function handoffStorage({ stmt }) {
  const marker = id => JSON.parse(stmt('SELECT overridden_json FROM runs WHERE run_id=?')
    .get(id)?.overridden_json || '{}')._handoff;
  function save(id, meta) {
    stmt("UPDATE runs SET overridden_json=json_set(COALESCE(overridden_json,'{}'),'$._handoff',json(?)) WHERE run_id=?")
      .run(JSON.stringify(meta), id);
  }
  function put(id, item, seq, type, value) {
    const json = JSON.stringify(value);
    const now = Date.now();
    stmt(`INSERT INTO events(run_id,item_id,seq,updated_seq,type,status,payload_json,created_at,updated_at)
      VALUES(?,?,?,?,?,'ok',?,?,?)`).run(id, item, seq, seq, type, json, now, now);
    return digest(json);
  }
  function get(id, item, seq, type, hash) {
    const row = stmt(`SELECT payload_json FROM events WHERE run_id=? AND item_id=? AND seq=?
      AND updated_seq=? AND type=? AND status='ok'`).get(id, item, seq, seq, type);
    if (!row || digest(row.payload_json) !== hash) throw new Error('evidence-incomplete');
    return JSON.parse(row.payload_json);
  }
  function origin(id, value) {
    save(id, { evidenceState: 'incomplete', origin: put(id, originId, -22, 'handoff_origin', value) });
  }
  function write(id, evidence) {
    const meta = marker(id) ?? {};
    if (meta.summary || (!evidence && !meta.origin)) return;
    const { snapshot = null, changes = {}, ...summary } = evidence ?? incomplete;
    const entries = [], fields = {};
    for (const [key, value] of Object.entries(changes)) {
      if (Array.isArray(value)) {
        fields[key] = [];
        for (const entry of value) entries.push([key, entry]);
      } else fields[key] = value;
    }
    const hashes = [];
    for (let i = 0; i < entries.length; i += pageSize) {
      const page = hashes.length;
      hashes.push(put(id, handoffChangesEventId(page), -23-page, 'handoff_changes', entries.slice(i,i+pageSize)));
    }
    meta.snapshot = put(id, snapshotId, -20, 'handoff_snapshot', snapshot);
    meta.summary = put(id, summaryId, -21, 'handoff_summary', { runId: id, summary, fields, hashes });
    meta.evidenceState = summary.evidenceState;
    save(id, meta);
  }
  function finish(id, evidence) {
    // Keep a malformed or oversized M2 page from rolling back a valid M1 verdict.
    stmt('SAVEPOINT handoff_write').run();
    try {
      write(id, evidence);
    } catch {
      stmt('ROLLBACK TO handoff_write').run();
      save(id, { ...marker(id), evidenceState: 'incomplete' });
    }
    stmt('RELEASE handoff_write').run();
  }
  function readHandoff({ runId: id }) {
    try {
      const meta = marker(id);
      if (!meta) return { evidenceState: 'missing', reason: 'evidence-incomplete' };
      const origin = meta.origin && get(id, originId, -22, 'handoff_origin', meta.origin);
      if (!meta.summary) return { ...incomplete, origin };
      const { runId, summary, fields, hashes } = get(id, summaryId, -21, 'handoff_summary', meta.summary);
      if (runId !== id || meta.evidenceState !== summary.evidenceState) return incomplete;
      const snapshot = get(id, snapshotId, -20, 'handoff_snapshot', meta.snapshot);
      hashes.forEach((hash, page) => {
        const rows = get(id, handoffChangesEventId(page), -23-page, 'handoff_changes', hash);
        for (const [key, entry] of rows) fields[key].push(entry);
      });
      return { ...summary, snapshot, changes: fields, origin };
    } catch { return incomplete; }
  }
  // Summary-only handoffs have no derived checkout. Keep their link outside
  // handoff_origin so a summary cannot confer worktree privileges.
  const lineageId = HANDOFF_EVENT_PREFIX + 'lineage';
  function lineage(id, sourceRunId) {
    save(id, { evidenceState: 'incomplete', lineage: put(id, lineageId, -19, 'handoff_lineage', { sourceRunId }) });
  }
  function readGoalSource({ sessionId }) {
    const first = stmt('SELECT run_id FROM runs WHERE session_id=? ORDER BY turn LIMIT 1');
    const owner = stmt('SELECT owner_key FROM sessions WHERE session_id=?').get(sessionId)?.owner_key;
    const visited = new Set();
    let id = first.get(sessionId)?.run_id;
    while (id && !visited.has(id) && visited.size < 64) {
      visited.add(id);
      const meta = marker(id);
      if (!meta?.lineage && !meta?.origin) return id;
      try {
        const source = meta.origin ? get(id, originId, -22, 'handoff_origin', meta.origin)
          : get(id, lineageId, -19, 'handoff_lineage', meta.lineage);
        const row = stmt('SELECT r.session_id,s.owner_key FROM runs r JOIN sessions s USING(session_id) WHERE r.run_id=?')
          .get(source.sourceRunId);
        if (!row || (owner !== 'workbench' && row.owner_key !== owner)) return null;
        id = first.get(row.session_id)?.run_id;
      } catch { return null; }
    }
    return null;
  }

  // A derivation always starts a new session. Later turns have no origin of their own.
  function readSessionOrigin({ sessionId }) {
    const id = stmt('SELECT run_id FROM runs WHERE session_id=? ORDER BY turn LIMIT 1').get(sessionId)?.run_id;
    if (stmt("SELECT 1 FROM runs WHERE session_id=? AND permission IS NOT 'read-only' LIMIT 1").get(sessionId)) return null;
    const hash = id && marker(id)?.origin;
    if (!hash) return null;
    try {
      const value = get(id, originId, -22, 'handoff_origin', hash);
      return { targetInitialSnapshotHash: value.targetInitialSnapshotHash };
    } catch {
      // A damaged origin still marks a derived copy. Require manual review for cleanup.
      return { targetInitialSnapshotHash: null };
    }
  }
  return { origin, lineage, finish, readHandoff, readSessionOrigin, readGoalSource };
}
