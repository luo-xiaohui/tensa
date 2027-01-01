import { t } from '../../i18n/ui.mjs';

// Receipt ledger for write requests whose outcome may be unknown (lost reply,
// reload mid-flight). It only remembers "a request with this digest was sent
// with this idempotency key and never confirmed". It never replays anything:
// a key is reused only when the user submits the same method + scope + params
// again. Persisted state holds a salted SHA-256 digest, the random key and a
// timestamp; prompts, cwd, tickets and session IDs are never written.

// Errors that prove the request was rejected before acceptance.
export const DEFINITIVE_REFUSALS = new Set([
  'host-scope-denied','queue-full','host-rate-limit','duplicate-dispatch',
  'invalid-params','invalid-prompt','invalid-cwd','cwd-required','invalid-permission',
  'backend-unavailable','backend-disabled','backend-quota-cooldown','daemon-stopping','worktree-op-in-progress',
  'invalid-fork-args','unsupported-permission','cwd-write-conflict','quota-retry-conflict',
  'dirty-source-requires-choice','verify-invalid-input',
  'template-not-found','template-invalid','template-name-taken','template-limit',
  'template-builtin','template-on-resume','template-locked','template-no-reviewer',
  'template-family-unknown'
]);
// The key itself is unusable; keeping it would block every manual retry.
const POISONED = new Set(['idempotency-conflict']);

const DAY = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 64;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).filter(k => k !== 'idempotencyKey' && value[k] !== undefined).sort()
      .map(k => [k, canonical(value[k])]);
  }
  return value;
}

const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');

async function sha256(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw Object.assign(Error(t('当前环境不支持 SHA-256 摘要。')), { code: 'digest-unavailable' });
  return hex(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

const randomKey = () => globalThis.crypto.randomUUID();

// Returns a working Storage or null. Opaque-origin sandboxes throw on access.
export function probeStorage(get = () => globalThis.sessionStorage) {
  try {
    const s = get();
    if (!s) return null;
    const probe = '__agysub_receipt_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

function memoryBackend() {
  let state = null;
  return { read: () => state, write: next => { state = next; } };
}

function storageBackend(storage, name, fallback) {
  let broken = false;
  return {
    read() {
      if (broken) return fallback.read();
      try {
        const raw = storage.getItem(name);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed.salt === 'string' && parsed.entries && typeof parsed.entries === 'object' ? parsed : null;
      } catch { return null; }
    },
    write(next) {
      if (!broken) {
        try { storage.setItem(name, JSON.stringify(next)); return; } catch { broken = true; }
      }
      fallback.write(next);
    }
  };
}

/**
 * @param {object} o
 * @param {string} o.scope    identity scope, e.g. 'web-admin|<origin><path>' (hashed, not stored)
 * @param {string} [o.namespace] storage partition label ('admin' | 'embed'); never secret
 * @param {Storage|null} [o.storage] null => memory only
 */
export function createReceiptLedger({ scope, namespace = 'native', storage = null, ttlMs = DAY, now = Date.now, newKey = randomKey } = {}) {
  if (!scope) throw Error('receipt scope is required');
  const name = `agysub.receipt.v1.${namespace}`;
  const backend = storage ? storageBackend(storage, name, memoryBackend()) : memoryBackend();
  const persistent = Boolean(storage);

  function load() {
    const state = backend.read() || { salt: newKey(), entries: {} };
    const cutoff = now() - ttlMs;
    for (const [d, e] of Object.entries(state.entries)) {
      if (!e || typeof e.k !== 'string' || !(e.t > cutoff)) delete state.entries[d];
    }
    return state;
  }
  function save(state) {
    const list = Object.entries(state.entries).sort((a, b) => b[1].t - a[1].t).slice(0, MAX_ENTRIES);
    backend.write({ salt: state.salt, entries: Object.fromEntries(list) });
  }
  // Memory-only ledgers never leave the page, so they index synchronously by
  // the canonical request; persisted ledgers index by a salted SHA-256 digest.
  const memoryDigest = (method, params) => JSON.stringify([scope, method, canonical(params)]);
  async function digestOf(method, params) {
    if (!persistent) return memoryDigest(method, params);
    const state = load();
    if (!backend.read()) save(state); // pin the salt before hashing
    return sha256(JSON.stringify(['agysub-receipt-v1', state.salt, scope, method, canonical(params)]));
  }
  function record(digest) {
    const state = load();
    const found = state.entries[digest];
    const ticket = { digest, key: found?.k || newKey(), reused: Boolean(found) };
    state.entries[digest] = { k: ticket.key, t: found?.t ?? now() };
    save(state);
    return ticket;
  }

  return {
    persistent,
    /** Synchronous variant for memory-only ledgers; null when hashing is required. */
    beginNow(method, params) {
      return persistent ? null : record(memoryDigest(method, params));
    },
    /** Look up or mint a key for this exact request, recording it before it is sent. */
    async begin(method, params) {
      return record(await digestOf(method, params));
    },
    findPending(method, candidates) {
      if (!persistent) {
        const { entries } = load();
        return candidates.find(params => entries[memoryDigest(method, params)]);
      }
      return Promise.all(candidates.map(params => this.has(method, params)))
        .then(matches => candidates.find((_, i) => matches[i]));
    },
    async has(method, params) {
      const digest = await digestOf(method, params);
      return Boolean(load().entries[digest]);
    },
    /** outcome: 'accepted' | an error object. Unknown errors keep the key for a manual retry. */
    settle(ticket, outcome) {
      const state = load();
      const code = outcome === 'accepted' ? null : outcome?.code;
      const drop = outcome === 'accepted' || POISONED.has(code) || (!ticket.reused && DEFINITIVE_REFUSALS.has(code));
      if (drop && state.entries[ticket.digest]?.k === ticket.key) {
        delete state.entries[ticket.digest];
        save(state);
      }
      return !drop;
    }
  };
}

/** Ledger used by the web workbench: sessionStorage when usable, else memory. Admin and embed are isolated. */
export function createWebReceiptLedger({ embedded = false, getStorage, location = globalThis.location } = {}) {
  const namespace = embedded ? 'embed' : 'admin';
  const where = location ? `${location.origin ?? ''}${location.pathname ?? ''}` : '';
  return createReceiptLedger({
    namespace,
    scope: `web-${namespace}|${where}`,
    storage: probeStorage(getStorage)
  });
}

/**
 * Send one write with a ledger key. `accept(result)` must return true only for a
 * genuine receipt. Never retries by itself.
 */
export function sendWithReceipt(ledger, method, params, send, accept) {
  // Memory ledgers send in the same tick as the click, like a plain request.
  const ticket = ledger.beginNow?.(method, params);
  return ticket ? dispatchWithTicket(ledger, ticket, params, send, accept)
    : ledger.begin(method, params).then(item => dispatchWithTicket(ledger, item, params, send, accept));
}

// Keep the exact ticket even if other requests evict this entry before a manual retry.
export async function freezeReceipt(ledger, method, params) {
  const ticket = await ledger.begin(method, params);
  return (send, accept) => dispatchWithTicket(ledger, ticket, params, send, accept);
}

async function dispatchWithTicket(ledger, ticket, params, send, accept) {
  let result;
  try {
    result = await send({ ...params, idempotencyKey: ticket.key });
    if (!accept(result)) throw Object.assign(Error(t('未收到派发回执。')), { code: 'outcome-unknown' });
  } catch (error) {
    const pending = ledger.settle(ticket, error);
    try { error.receiptPending = pending; } catch {}
    throw error;
  }
  ledger.settle(ticket, 'accepted');
  return result;
}
