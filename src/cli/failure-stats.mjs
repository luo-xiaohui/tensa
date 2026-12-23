import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { EXTERNAL_KINDS, failureKind } from '../shared/failure-guide.mjs';

const DAY = 86_400_000;

/**
 * Outcomes of the last days per backend. Limits, sign-in and the user's own drafts are counted apart,
 * because they are not faults. Returns null when the database cannot be read.
 */
export function recentOutcomes(dbPath, { days = 7, now = Date.now() } = {}) {
  if (!existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`SELECT backend, status, COALESCE(error_code,'') AS code, COUNT(*) AS n FROM runs
      WHERE COALESCE(ended_at, created_at) >= ? AND ended_at IS NOT NULL GROUP BY 1, 2, 3`).all(now - days * DAY);
    const out = {};
    for (const { backend, status, code, n } of rows) {
      const entry = out[backend] ??= { runs: 0, completed: 0, stopped: 0, external: 0, faults: 0, codes: {} };
      entry.runs += n;
      if (status === 'completed') entry.completed += n;
      else if (status === 'interrupted') entry.stopped += n;
      else if (status === 'paused_quota' || status === 'auth_required' || (status === 'input_required' && (!code || code === 'invalid-blocker'))
        || EXTERNAL_KINDS.has(failureKind(code))) entry.external += n;
      else {
        entry.faults += n;
        entry.codes[code || 'unknown'] = (entry.codes[code || 'unknown'] || 0) + n;
      }
    }
    return { days, backends: out };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}
