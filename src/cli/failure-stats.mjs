import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { EXTERNAL_KINDS, failureKind, isRefusalCode } from '../shared/failure-guide.mjs';

const DAY = 86_400_000;
const ACCEPTANCE_DIR = /(?:^|[\\/])tensa-acceptance-[^\\/]+(?:[\\/]|$)/;

function isAcceptance({ title, cwd, effective_cwd }) {
  return /^Tensa 部署验收(?:：|:|$)/.test(title) || ACCEPTANCE_DIR.test(cwd) || ACCEPTANCE_DIR.test(effective_cwd);
}

function emptyCounts() {
  return { runs: 0, completed: 0, stopped: 0, external: 0, refused: 0, faults: 0, codes: {} };
}

function countRun(entry, { status, error_code: code }) {
  entry.runs++;
  if (status === 'completed') entry.completed++;
  else if (status === 'interrupted') entry.stopped++;
  else if (status === 'paused_quota' || status === 'auth_required' || (status === 'input_required' && !code)) entry.external++;
  else if (isRefusalCode(code)) entry.refused++;
  else if (EXTERNAL_KINDS.has(failureKind(code))) entry.external++;
  else {
    entry.faults++;
    const key = code || 'unknown';
    entry.codes[key] = (entry.codes[key] || 0) + 1;
  }
}

/** Recent finished runs per backend, with deployment acceptance counted separately. */
export function recentOutcomes(dbPath, { days = 7, now = Date.now() } = {}) {
  if (!existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // Legacy databases can lack the sessions table or individual session fields.
    const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(column => column.name));
    const hasSessions = columns.has('session_id');
    const hasBinding = hasSessions && columns.has('backend_session_id');
    const sessionFields = ['title', 'cwd', 'effective_cwd'].filter(name => columns.has(name));
    if (hasBinding) sessionFields.push('session_id', 'backend_session_id');
    const unbound = new Set();
    let manualIsolationReleases = 0, unconfirmedStops = 0;
    const rows = db.prepare(`SELECT r.backend, r.status, r.error_code
      ${hasSessions ? sessionFields.map(name => ', s.' + name).join('') : ''}
      FROM runs r ${hasSessions ? 'LEFT JOIN sessions s ON s.session_id = r.session_id' : ''}
      WHERE r.ended_at >= ?`).iterate(now - days * DAY);
    const backends = Object.create(null), acceptance = emptyCounts();
    for (const row of rows) {
      const entry = hasSessions && isAcceptance(row) ? acceptance : (backends[row.backend] ??= emptyCounts());
      countRun(entry, row);
      if (entry === acceptance || row.backend !== 'gemini-desktop') continue;
      if (row.error_code === 'isolation-manually-released') manualIsolationReleases++;
      if (row.status === 'cancel_unconfirmed' || row.error_code === 'cancel-unconfirmed') unconfirmedStops++;
      if (row.status === 'completed' && row.session_id && !row.backend_session_id?.trim()) unbound.add(row.session_id);
    }
    const gemini = backends['gemini-desktop'];
    if (gemini && (hasBinding || manualIsolationReleases || unconfirmedStops)) {
      Object.assign(gemini, { manualIsolationReleases, unconfirmedStops, completedWithoutBinding: unbound.size });
    }
    return { days, backends: { ...backends }, ...(acceptance.runs && { acceptance }) };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}
