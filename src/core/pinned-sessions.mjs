import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'pinned-sessions.json';
const MAX_ITEMS = 500;
const ID_RE = /^[A-Za-z0-9._:-]{1,272}$/;

const validId = id => typeof id === 'string' && ID_RE.test(id);

/** Persists pinned session IDs in the local state directory without modifying the SQLite schema. */
export class PinnedSessions {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.items = new Map();
    if (!stateDir) return;
    try {
      const parsed = JSON.parse(readFileSync(join(stateDir, FILE), 'utf8'));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === 'string' && validId(entry)) {
            this.items.set(entry, 0);
          } else if (Array.isArray(entry) && validId(entry[0]) && Number.isFinite(entry[1])) {
            this.items.set(entry[0], entry[1]);
          }
        }
      }
    } catch { /* Missing or unreadable: nothing is pinned. */ }
  }

  has(sessionId) {
    return this.items.has(sessionId);
  }

  pinnedAt(sessionId) {
    return this.items.get(sessionId) ?? null;
  }

  list() {
    return [...this.items.keys()];
  }

  set(sessionId, pinned = true, now = Date.now()) {
    if (!validId(sessionId)) {
      throw Object.assign(new Error('Invalid sessionId.'), { code: 'invalid-params' });
    }
    const next = Boolean(pinned);
    const had = this.items.has(sessionId);
    if (next) {
      if (!had && this.items.size >= MAX_ITEMS) {
        const oldest = this.items.keys().next().value;
        if (oldest) this.items.delete(oldest);
      }
      this.items.set(sessionId, had ? this.items.get(sessionId) : now);
    } else {
      this.items.delete(sessionId);
    }
    if (had !== next) this._persist();
    return { sessionId, pinned: next, changed: had !== next };
  }

  remove(sessionId) {
    if (!this.items.delete(sessionId)) return false;
    this._persist();
    return true;
  }

  _persist() {
    if (!this.stateDir) return;
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const file = join(this.stateDir, FILE);
    const temp = `${file}.${randomUUID()}.tmp`;
    const payload = [...this.items].map(([id, at]) => [id, at]);
    writeFileSync(temp, JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  }
}
