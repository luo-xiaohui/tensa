import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'attention-dismissed.json';
const MAX_ITEMS = 500;
// The UI only asks for attention within 24 hours of the last update, so older entries are inert.
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const validId = id => typeof id === 'string' && ID_RE.test(id);

/** Remembers which run the user dismissed in each session. A later run asks for attention again. */
export class AttentionDismissals {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.items = new Map();
    try {
      for (const [sessionId, runId, at] of JSON.parse(readFileSync(join(stateDir, FILE), 'utf8'))) {
        if (validId(sessionId) && validId(runId) && Number.isFinite(at)) this.items.set(sessionId, { runId, at });
      }
    } catch { /* Missing or unreadable: nothing is dismissed. */ }
  }

  runFor(sessionId) { return this.items.get(sessionId)?.runId; }

  dismiss(items, now = Date.now()) {
    if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS ||
        !items.every(item => validId(item?.sessionId) && validId(item?.runId))) {
      throw Object.assign(new Error('Expected 1 to 500 sessionId and runId pairs.'), { code: 'invalid-params' });
    }
    for (const { sessionId, runId } of items) this.items.set(sessionId, { runId, at: now });
    for (const [sessionId, { at }] of this.items) if (now - at > RETENTION_MS) this.items.delete(sessionId);
    if (this.stateDir) {
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      const file = join(this.stateDir, FILE);
      const temp = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify([...this.items].map(([id, item]) => [id, item.runId, item.at])), { mode: 0o600, flag: 'wx' });
      renameSync(temp, file);
    }
    return items.length;
  }
}
