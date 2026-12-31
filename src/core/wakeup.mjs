import { QUOTA_PAUSE_CODES } from '../shared/status-phase.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { TERMINAL_RUN_STATUSES, getDataPaths } from '../shared/constants.mjs';

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_ENVELOPE_CHARS = 1800;
const NATIVE_PUSH_UNAVAILABLE = 'native-push-unavailable';
const DEFAULT_RETRY_DELAYS_MS = [2000, 10_000, 30_000];

export function isAgentApiWakeAvailable(env = process.env) {
  const exe = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  const addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  return Boolean(exe && addr);
}

function sanitizeShort(str, max = 60) {
  return String(str || '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function canonicalRunIdsKey(runIds) {
  return [...new Set((runIds || []).map(x => String(x || '').trim()).filter(Boolean))].sort().join(',');
}

/**
 * Native Antigravity reactive wakeup manager (zero-polling push via host-verified
 * PreToolUse ownership claims + ANTIGRAVITY_AGENTAPI_EXE send-message + SQLite persistence & retry).
 */
export class WakeupManager {
  constructor({
    paths = getDataPaths(), env = process.env, execFileFn = execFile, db = null,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS, quotaGraceMs = 30_000
  } = {}) {
    this.paths = paths;
    this.claimsDir = join(paths.runtimeDir, 'owner-claims');
    this.env = env;
    this.execFileFn = execFileFn;
    this.db = db;
    this.retryDelaysMs = Array.isArray(retryDelaysMs) ? retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
    this.batches = new Map(); // batchId -> batchRecord
    this.quotaGraceMs = quotaGraceMs;
    this.isAwaitingSwitch = () => false;
    this.quotaPaused = new Map(); // batchId -> paused members, even before mode=all qualifies
    this.quotaGrace = new Map(); // batchId -> original deadline timer
    this.retryTimers = new Map(); // batchId -> timeout
    this.deferredRuns = new Set(); // runIds paused during steer / queued follow-up handoff
    this.shuttingDown = false;
    this.mutation = Promise.resolve();
  }

  setDb(db) {
    this.db = db;
  }

  _clearTimers(batchId, replacedRunId = null) {
    const paused = this.quotaPaused.get(batchId);
    paused?.delete(replacedRunId);
    // A partial takeover keeps the original deadline for remaining pauses.
    if (!replacedRunId || !paused?.size) {
      this.quotaPaused.delete(batchId);
      clearTimeout(this.quotaGrace.get(batchId)?.timer);
      this.quotaGrace.delete(batchId);
    }
    clearTimeout(this.retryTimers.get(batchId));
    this.retryTimers.delete(batchId);
  }

  _isCurrent(batch, generation, state) {
    const live = this.batches.get(batch.batchId);
    return !this.shuttingDown && live === batch && live.generation === generation && live.state === state;
  }

  _mutate(fn) {
    const task = this.mutation.then(fn);
    this.mutation = task.catch(() => {});
    return task;
  }

  async _persistBatch(batch, suppressBatchIds = [], readyRunIds) {
    const result = await this.db.call('upsertWakeBatch', {
      batchId: batch.batchId,
      generation: batch.generation,
      runIds: batch.runIds,
      runIdsKey: batch.runIdsKey,
      mode: batch.mode,
      ownerConversationId: batch.ownerConversationId,
      autoSingle: batch.autoSingle,
      state: batch.state,
      attempts: batch.attempts || 0,
      lastError: batch.lastError || '',
      createdAt: batch.createdAt,
      updatedAt: Date.now(),
      suppressBatchIds, readyRunIds
    });
    if (result?.deferred) return false;
    if (result?.ok !== true) throw new Error('SQLite rejected the wake batch transition.');
    return true;
  }

  _persistTransition(batch, readyRunIds) {
    return this._persistBatch(batch, [], readyRunIds).catch(err => {
      process.stderr.write(`[tensa wakeup] persistence failed for batch=${batch.batchId}: ${err?.code || 'db-error'}\n`);
    });
  }

  async restorePersistedBatches(getRunSummaryFn) {
    if (!this.db || this.shuttingDown) return [];
    const holds = await this.db.call('listWakeHolds');
    for (const hold of holds) this.deferRun(hold.fromRunId);
    let afterBatchId = '';
    const restored = [];
    while (!this.shuttingDown) {
      const rows = await this.db.call('listWakeBatches', { states: ['armed', 'sending', 'unknown', 'failed'], afterBatchId });
      if (!rows.length) break;
      afterBatchId = rows.at(-1).batchId;
      for (const r of rows) {
        const cleanRunIds = Array.isArray(r.runIds)
          ? [...new Set(r.runIds.map(x => String(x || '').trim()).filter(Boolean))]
          : [];
        const normMode = cleanRunIds.length === 1 ? 'all' : (r.mode === 'any' ? 'any' : 'all');
        const rec = {
          batchId: r.batchId,
          generation: r.generation || 1,
          runIds: cleanRunIds,
          runIdsKey: canonicalRunIdsKey(cleanRunIds),
          mode: normMode,
          ownerConversationId: r.ownerConversationId,
          autoSingle: Boolean(r.autoSingle),
          state: r.state === 'sending' ? 'unknown' : r.state,
          attempts: Number(r.attempts || 0),
          lastError: r.lastError || '',
          createdAt: r.createdAt || Date.now()
        };
        if (!rec.runIds.length || !rec.ownerConversationId || this.batches.has(rec.batchId)) continue;
        let needsPersist = r.mode !== normMode;
        if (r.state === 'sending') {
          rec.lastError = 'Delivery unconfirmed after restart. Collect results with subagent_wait.';
          needsPersist = true;
        }
        if (rec.state === 'armed') {
          const duplicate = [...this.batches.values()].find(b =>
            b.state === 'armed'
            && b.ownerConversationId === rec.ownerConversationId
            && b.runIdsKey === rec.runIdsKey
            && b.mode === rec.mode
            && (r.mode !== normMode || b.autoSingle !== rec.autoSingle)
          );
          if (duplicate) {
            // Prefer manual batch (autoSingle === false) over auto-single batch.
            if (duplicate.autoSingle && !rec.autoSingle) {
              duplicate.state = 'suppressed';
              this._clearTimers(duplicate.batchId);
              await this._persistTransition(duplicate);
            } else {
              rec.state = 'suppressed';
              await this._persistTransition(rec);
              continue;
            }
          }
        }
        if (needsPersist) {
          await this._persistTransition(rec);
        }
        this.batches.set(rec.batchId, rec);
        restored.push(rec.batchId);
      }
    }
    if (getRunSummaryFn) {
      for (const id of restored) {
        await this.evaluateBatchNow(id, getRunSummaryFn).catch(() => {});
      }
    }
    return restored;
  }

  getFailedWakeups(ownerConversationId = '') {
    const out = [];
    for (const b of this.batches.values()) {
      if (!['failed','unknown'].includes(b.state)) continue;
      if (ownerConversationId && b.ownerConversationId !== ownerConversationId) continue;
      out.push({
        batchId: b.batchId,
        ...(b.state==='unknown' ? {state:b.state,generation:b.generation} : {}),
        runIds: b.runIds,
        ownerConversationId: b.ownerConversationId,
        attempts: b.attempts || 0,
        lastError: b.lastError || ''
      });
    }
    return out;
  }

  consumeFailedWakeups(ownerConversationId = '') {
    if (!ownerConversationId) return [];
    const out = this.getFailedWakeups(ownerConversationId);
    for (const item of out) {
      const b = this.batches.get(item.batchId);
      if (b && ['failed','unknown'].includes(b.state)) {
        b.state = 'acked';
        void this._persistTransition(b);
      }
    }
    return out;
  }

  isPushCapable() {
    return this.courier ? this.courier.available() : isAgentApiWakeAvailable(this.env);
  }

  /**
   * Consume a host-verified conversation ownership claim written atomically as an individual file
   * under runtime/owner-claims/ by dist/pre-tool-hook.mjs.
   * Requires an explicit unambiguous key match (never falls back to process-wide ANTIGRAVITY_CONVERSATION_ID
   * or unkeyed window guesses that could misroute concurrent conversations!).
   */
  resolveVerifiedOwner({ toolName = '', toolCallId = '', prompt = '', cwd = '', sessionId = '', runId = '', runIds = [] } = {}) {
    const now = Date.now();
    const promptHash = prompt ? createHash('sha256').update(String(prompt).trim(), 'utf8').digest('hex') : '';
    const runIdsKey = Array.isArray(runIds) && runIds.length
      ? [...new Set(runIds.map(x => String(x || '').trim()).filter(Boolean))].sort().join(',')
      : '';

    if (existsSync(this.claimsDir)) {
      try {
        const fresh = [];
        for (const name of readdirSync(this.claimsDir)) {
          if (!name.endsWith('.json')) continue;
          const filePath = join(this.claimsDir, name);
          try {
            const c = JSON.parse(readFileSync(filePath, 'utf8'));
            if (!c || Number(c.expiresAt) <= now || !SAFE_ID_RE.test(String(c.conversationId || ''))) {
              try { unlinkSync(filePath); } catch {}
              continue;
            }
            fresh.push({ ...c, _filePath: filePath });
          } catch {}
        }

        // A new run can only consume a sessionless claim. A resume or fork
        // must match the exact parent before any other key can select a claim.
        const toolFiltered = fresh.filter(c =>
          (!toolName || !c.toolName || c.toolName === toolName) &&
          (!(sessionId || toolName === 'subagent_run' || toolName === 'subagent_fork') ||
            (c.sessionId || '') === sessionId) &&
          (!promptHash || (c.promptHash === promptHash && (!cwd || !c.cwd || c.cwd === cwd))));
        const pickUnique = hits => {
          if (hits.length === 0) return null;
          if (new Set(hits.map(h => h.conversationId)).size !== 1) return null;
          hits.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
          return hits[0];
        };

        let matched = null;
        if (toolCallId) {
          matched = pickUnique(toolFiltered.filter(c => c.toolCallId === toolCallId));
        }
        if (!matched && runIdsKey) {
          matched = pickUnique(toolFiltered.filter(c => c.runIdsKey === runIdsKey));
        }
        if (!matched && runId) {
          matched = pickUnique(toolFiltered.filter(c => c.runId === runId));
        }
        if (!matched && promptHash) {
          matched = pickUnique(toolFiltered);
        }
        if (!matched && sessionId && !promptHash) {
          matched = pickUnique(toolFiltered.filter(c => c.sessionId === sessionId));
        }

        if (matched) {
          // Atomic consume via unlinkSync: if ENOENT, another concurrent caller already claimed it!
          try {
            unlinkSync(matched._filePath);
            return { verified: true, conversationId: matched.conversationId, source: 'pre-tool-hook' };
          } catch {
            return { verified: false, conversationId: '', reason: 'claim_already_consumed' };
          }
        }
      } catch {}
    }

    return { verified: false, conversationId: '', reason: 'owner_unverified' };
  }

  // null leaves explicit waits and multi-run batches on the normal arm path.
  transferSingleRunOwner(runId, owner, isCancelled = null, { held = false } = {}) {
    return this._mutate(async () => {
      if (owner?.verified !== true || !owner.conversationId) return { ok: false, reason: 'owner_unverified' };
      if (this.shuttingDown) return { ok: false, reason: 'shutting_down' };
      if (isCancelled?.()) return { ok: false, reason: 'cancelled' };
      const source = [...this.batches.values()].find(b =>
        b.autoSingle && b.state !== 'suppressed' && b.runIds.length === 1 && b.runIds[0] === runId);
      if (!source) return null;
      // Remember the original owner's batch too. Another wait may take it
      // before this one times out and tries to arm an explicit wait.
      if (source.ownerConversationId === owner.conversationId) {
        return source.state === 'armed' ? { ok: true, batch: source, alreadyOwned: true } : null;
      }
      if (held || this.deferredRuns.has(runId)) return { ok: false, reason: 'wake_held' };
      if (source.state === 'sending') return { ok: false, reason: 'source_sending' };
      if (source.state === 'unknown') return { ok: false, reason: 'delivery_unknown' };
      if (source.state !== 'armed') return { ok: false, reason: 'source_' + source.state };
      if (!this.db) return { ok: false, reason: 'persistence_unavailable' };
      try {
        const result = await this.db.call('transferArmedSingleWake', {
          batchId: source.batchId, expectedGeneration: source.generation, runId,
          fromOwner: source.ownerConversationId, toOwner: owner.conversationId
        });
        if (!result.ok) return result;
        const { batch } = result;
        // A synchronous steer rebound can install a later generation while SQLite replies.
        if (this.batches.get(batch.batchId)?.generation > batch.generation) {
          return { ok: false, reason: 'source_changed' };
        }
        this.batches.set(batch.batchId, batch);
        this._clearTimers(batch.batchId);
        return result;
      } catch {
        return { ok: false, reason: 'persistence_failed' };
      }
    });
  }

  async armBatch({
    batchId = '',
    singleWakeClaim = null,
    runIds = [],
    mode = 'all',
    owner,
    notifyOnComplete = true,
    autoSingle = false
  }) {
    if (this.shuttingDown) {
      return { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'shutting_down', batchId: '' };
    }
    if (notifyOnComplete === false) {
      return { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'notify_disabled', batchId: '' };
    }
    const cleanRunIds = [...new Set(runIds.map(x => String(x || '').trim()).filter(Boolean))];
    if (!cleanRunIds.length) {
      return { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'no_runs', batchId: '' };
    }
    if (owner?.verified !== true || !owner.conversationId) {
      return { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'owner_unverified', batchId: '' };
    }
    if (!this.isPushCapable()) {
      return { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'agentapi_unavailable', batchId: '' };
    }

    const fallback = reason => ({
      wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: reason, batchId: ''
    });
    if (!this.db) return fallback('persistence_unavailable');

    return this._mutate(async () => {
      if (this.shuttingDown) return fallback('shutting_down');
      const runIdsKey = canonicalRunIdsKey(cleanRunIds);
      const normMode = cleanRunIds.length === 1 ? 'all' : (mode === 'any' ? 'any' : 'all');
      const ownerConversationId = owner.conversationId;
      // Another waiter may have taken over during this wait. Never mint a
      // replacement or reset an in-flight delivery for a stale claimant.
      if (singleWakeClaim) {
        const claimedBatchId = singleWakeClaim.batch.batchId;
        const live = this.batches.get(claimedBatchId);
        if (!live || live.ownerConversationId !== ownerConversationId || live.runIdsKey !== runIdsKey) {
          return fallback('source_changed');
        }
        if (live.state === 'unknown') return fallback('delivery_unknown');
        if (!['armed', 'sending'].includes(live.state)) return fallback('source_' + live.state);
        if (!singleWakeClaim.alreadyOwned) {
          return { wakeArmed: true, wakeMode: 'push', wakeFallbackReason: null, batchId: claimedBatchId };
        }
      }
      const explicit = this.batches.get(batchId);
      if (explicit && explicit.ownerConversationId !== ownerConversationId) return fallback('batch_owner_mismatch');

      if (explicit?.state==='unknown' || [...this.batches.values()].some(b=>
        b.state==='unknown' && b.ownerConversationId===ownerConversationId && b.runIdsKey===runIdsKey
      )) return fallback('delivery_unknown');
      const matching = explicit || (!batchId && [...this.batches.values()].find(b =>
        ['armed', 'sending'].includes(b.state) && b.ownerConversationId === ownerConversationId
        && b.runIdsKey === runIdsKey && b.mode === normMode));
      const id = matching?.batchId || batchId || `batch_${randomBytes(6).toString('hex')}`;
      const armed = { wakeArmed: true, wakeMode: 'push', wakeFallbackReason: null, batchId: id };
      if (!batchId && matching?.state === 'sending') return armed;

      const runSet = new Set(cleanRunIds);
      const suppressed = autoSingle ? [] : [...this.batches.values()].filter(b =>
        b.batchId !== id && b.ownerConversationId === ownerConversationId
        && b.autoSingle && b.state === 'armed' && b.runIds.length === 1 && runSet.has(b.runIds[0]));
      const rec = {
        batchId: id,
        generation: (matching?.generation || 0) + 1,
        runIds: cleanRunIds,
        runIdsKey,
        mode: normMode,
        ownerConversationId,
        autoSingle: Boolean(autoSingle && matching?.autoSingle !== false),
        state: 'armed',
        attempts: 0,
        lastError: '',
        createdAt: Date.now()
      };
      try {
        await this._persistBatch(rec, suppressed.map(b => b.batchId));
      } catch (err) {
        process.stderr.write(`[tensa wakeup] arm failed for batch=${id}: ${err?.code || 'db-error'}\n`);
        return fallback('persistence_failed');
      }
      if (this.shuttingDown) return fallback('shutting_down');
      for (const b of suppressed) {
        b.state = 'suppressed';
        this._clearTimers(b.batchId);
      }
      // Repeating the same wait during a partial takeover must not erase
      // the deadline just because mode=all now has a running member.
      if (matching?.runIdsKey !== runIdsKey || matching.mode !== normMode || !this.quotaPaused.has(id)) {
        this._clearTimers(id);
      }
      this.batches.set(id, rec);
      this._prune();
      return armed;
    });
  }

  async ackRuns(runIds = [], conversationId = '') {
    if (!conversationId || !runIds.length) return;
    const set = new Set(runIds);
    return this._mutate(async () => {
      let deferred = false;
      for (const b of this.batches.values()) {
        if (b.ownerConversationId !== conversationId) continue;
        if (!['armed', 'sending', 'dispatched', 'delivered'].includes(b.state)) continue;
        const ready = b.runIds.filter(id => set.has(id) && !this.deferredRuns.has(id));
        if (!ready.length || (b.mode !== 'any' && ready.length !== b.runIds.length)) continue;
        const committed = await this._persistTransition({ ...b, state: 'acked' }, ready);
        if (committed === false) deferred = true;
        if (!committed || this.batches.get(b.batchId) !== b) continue;
        b.state = 'acked';
        this._clearTimers(b.batchId);
      }
      return { deferred };
    });
  }

  deferRun(runId) {
    const id = String(runId || '').trim();
    if (id) this.deferredRuns.add(id);
  }

  // The worker has committed this entire snapshot. Never persist it a second time.
  syncReboundBatches(fromRunId, toRunId, updatedBatches = []) {
    for (const batch of updatedBatches) {
      if (!batch.runIds.includes(toRunId)) continue;
      const live = this.batches.get(batch.batchId);
      if (live && live.generation >= batch.generation) continue;
      this._clearTimers(batch.batchId, fromRunId);
      const normalized = batch.runIds.length === 1 && batch.mode === 'any' ? { ...batch, mode: 'all' } : batch;
      this.batches.set(batch.batchId, normalized);
    }
    this.deferredRuns.delete(fromRunId);
  }

  async rebindRun(oldRunId, newRunId, getRunSummaryFn = null) {
    const fromId = String(oldRunId || '').trim();
    const toId = String(newRunId || '').trim();
    if (!fromId) return [];
    const updatedBatchIds = await this._mutate(async () => {
      this.deferredRuns.delete(fromId);
      if (!toId || fromId === toId || this.shuttingDown) return [];
      const changed = [];
      for (const batch of this.batches.values()) {
        if (batch.state !== 'armed') continue;
        if (!batch.runIds.includes(fromId)) continue;
        const nextRunIds = [...new Set(batch.runIds.map(id => (id === fromId ? toId : id)))];
        batch.runIds = nextRunIds;
        batch.runIdsKey = canonicalRunIdsKey(nextRunIds);
        if (nextRunIds.length === 1) batch.mode = 'all';
        batch.generation = (batch.generation || 1) + 1;
        batch.attempts = 0;
        batch.lastError = '';
        this._clearTimers(batch.batchId, fromId);
        const duplicate = [...this.batches.values()].find(other =>
          other !== batch
          && other.state === 'armed'
          && other.ownerConversationId === batch.ownerConversationId
          && other.runIdsKey === batch.runIdsKey
          && other.mode === batch.mode
        );
        if (duplicate) {
          if (duplicate.autoSingle && !batch.autoSingle) {
            duplicate.state = 'suppressed';
            this._clearTimers(duplicate.batchId);
            if (this.db) await this._persistTransition(duplicate);
          } else {
            batch.state = 'suppressed';
            this._clearTimers(batch.batchId);
            if (this.db) await this._persistTransition(batch);
            continue;
          }
        }
        if (this.db) {
          await this._persistTransition(batch);
        }
        changed.push(batch.batchId);
      }
      return changed;
    });
    if (getRunSummaryFn) {
      for (const batchId of updatedBatchIds) {
        await this.evaluateBatchNow(batchId, getRunSummaryFn).catch(() => {});
      }
    }
    return updatedBatchIds;
  }

  async releaseDeferredRun(runId, getRunSummaryFn = null) {
    const id = String(runId || '').trim();
    if (!id) return;
    this.deferredRuns.delete(id);
    if (getRunSummaryFn && !this.shuttingDown) {
      await this.onRunTerminal(id, getRunSummaryFn).catch(() => {});
    }
  }

  suppressAllForShutdown() {
    this.shuttingDown = true;
    this.deferredRuns.clear();
    for (const id of this.quotaPaused.keys()) this._clearTimers(id);
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
    for (const b of this.batches.values()) {
      if (b.state === 'armed' || b.state === 'sending') {
        b.state = 'suppressed';
      }
    }
  }

  isQuotaBuffered(runId) {
    for (const paused of this.quotaPaused.values()) {
      if (paused.has(runId)) return true;
    }
    return false;
  }

  _startQuotaGrace(batchId, getRunSummaryFn) {
    const grace = { expired: false, timer: null };
    const expire = async () => {
      if (this.quotaGrace.get(batchId) !== grace) return;
      // The user is on the way to another account. The task goes on by itself, or the wait ends and is told then.
      if (this.batches.get(batchId)?.mode !== 'any' && [...this.quotaPaused.get(batchId) || []].some(id => this.isAwaitingSwitch(id))) {
        grace.timer = setTimeout(expire, Math.min(this.quotaGraceMs, 5000));
        grace.timer.unref?.();
        return;
      }
      grace.expired = true;
      try {
        // A takeover may commit while the summaries are being read.
        let generation;
        do {
          generation = this.batches.get(batchId)?.generation;
          await this.evaluateBatchNow(batchId, getRunSummaryFn);
        } while (this.quotaGrace.get(batchId) === grace && this.batches.get(batchId)?.generation !== generation);
      } catch {
        // A transient DB read failure must not strand an otherwise settled batch.
        if (this.quotaGrace.get(batchId) !== grace) return;
        grace.timer = setTimeout(expire, 1000);
        grace.timer.unref?.();
      }
    };
    grace.timer = setTimeout(expire, this.quotaGraceMs);
    grace.timer.unref?.();
    this.quotaGrace.set(batchId, grace);
  }

  async onRunTerminal(runId, getRunSummaryFn, onlyBatchId = null) {
    if (this.shuttingDown) return;
    if (this.deferredRuns.has(runId)) return;
    for (const batch of [...this.batches.values()]) {
      if (onlyBatchId && batch.batchId !== onlyBatchId) continue;
      if (batch.state !== 'armed' || this.retryTimers.has(batch.batchId)) continue;
      if (!batch.runIds.includes(runId)) continue;
      const generation = batch.generation;

      const ready = [];
      const quotaIds = new Set();
      let hardError = false;
      let pendingCount = 0;
      for (const id of batch.runIds) {
        if (this.deferredRuns.has(id)) {
          pendingCount += 1;
          continue;
        }
        const info = await getRunSummaryFn(id);
        if (info && TERMINAL_RUN_STATUSES.has(info.status)) {
          if (info.status === 'paused_quota' || (info.status === 'failed' && QUOTA_PAUSE_CODES.includes(info.errorCode))) {
            quotaIds.add(id);
          } else if (info.status !== 'completed') {
            hardError = true;
          }
          ready.push({
            runId: id,
            sessionId: info.sessionId || '',
            status: info.status,
            ...(info.status === 'failed' && quotaIds.has(id) && { errorCode: info.errorCode }),
            role: sanitizeShort(info.role || info.backend || 'subagent', 60)
          });
        } else {
          pendingCount += 1;
        }
      }

      const conditionMet = batch.mode === 'any'
        ? ready.length >= 1
        : (ready.length > 0 && pendingCount === 0);
      if (!this._isCurrent(batch, generation, 'armed')) continue;
      const grace = this.quotaGrace.get(batch.batchId);
      // Once the batch qualified, report any remaining pause at expiry even
      // when a replacement is still running. Hard errors break grace immediately.
      if (quotaIds.size) this.quotaPaused.set(batch.batchId, quotaIds);
      else if (this.quotaPaused.has(batch.batchId)) this._clearTimers(batch.batchId);
      const reportOutstanding = grace && quotaIds.size && (hardError || grace.expired);
      if (!conditionMet && !reportOutstanding) continue;
      if (quotaIds.size && !hardError && this.quotaGraceMs > 0 && !grace?.expired) {
        if (!grace) this._startQuotaGrace(batch.batchId, getRunSummaryFn);
        continue;
      }
      await this._attemptDispatch(batch, generation, ready, pendingCount);
    }
  }

  async _attemptDispatch(batch, generation, ready, pendingCount) {
    const sending = await this._mutate(async () => {
      if (!this._isCurrent(batch, generation, 'armed') || this.retryTimers.has(batch.batchId)) return false;
      if (ready.some(r => this.deferredRuns.has(r.runId))) return false;
      batch.state = 'sending';
      batch.attempts = (batch.attempts || 0) + 1;
      // An unrecorded send intent cannot safely survive a restart.
      try {
        if (await this._persistBatch(batch, [], ready.map(r => r.runId)) === false) {
          batch.state = 'armed';
          batch.attempts--;
          return false;
        }
      } catch (err) {
        if (!this._isCurrent(batch, generation, 'sending')) return false;
        this._clearTimers(batch.batchId);
        batch.state = 'failed';
        batch.lastError = 'Could not persist wake intent';
        await this._persistTransition(batch);
        return false;
      }
      if (!this._isCurrent(batch, generation, 'sending')) return false;
      this._clearTimers(batch.batchId);
      return true;
    });
    if (!sending || !this._isCurrent(batch, generation, 'sending')) return;

    try {
      await this._dispatchPush(batch, ready, pendingCount);
      if (this._isCurrent(batch, generation, 'sending')) {
        batch.state = 'delivered';
        batch.lastError = '';
        await this._persistTransition(batch);
      }
    } catch (err) {
      if (!this._isCurrent(batch, generation, 'sending')) return;
      batch.lastError = String(err?.message || err).slice(0, 400);
      process.stderr.write(`[tensa wakeup] dispatch attempt #${batch.attempts} failed for batch=${batch.batchId}: ${batch.lastError}\n`);
      if (err?.code === 'delivery-unknown' || (this.courier && err?.code !== 'wake-not-sent')) {
        batch.state = 'unknown';
        await this._persistTransition(batch);
        return;
      }
      const retryIdx = batch.attempts - 1;
      if (err?.code !== NATIVE_PUSH_UNAVAILABLE && !this.shuttingDown && retryIdx < this.retryDelaysMs.length) {
        await this._mutate(async () => {
          if (!this._isCurrent(batch, generation, 'sending')) return;
          batch.state = 'armed';
          await this._persistTransition(batch);
          if (!this._isCurrent(batch, generation, 'armed')) return;
          const timer = setTimeout(() => {
            if (this.retryTimers.get(batch.batchId) !== timer) return;
            this.retryTimers.delete(batch.batchId);
            if (this._isCurrent(batch, generation, 'armed')) {
              this._attemptDispatch(batch, generation, ready, pendingCount).catch(() => {});
            }
          }, this.retryDelaysMs[retryIdx]);
          timer.unref?.();
          this.retryTimers.set(batch.batchId, timer);
        });
      } else {
        batch.state = 'failed';
        await this._persistTransition(batch);
      }
    }
  }

  /**
   * Synchronously verify an already-armed batch right after armBatch() to close any missed-wakeup window
   * where a run transitioned to terminal between DB read and armBatch().
   */
  async evaluateBatchNow(batchId, getRunSummaryFn) {
    if (this.shuttingDown || !batchId) return;
    const batch = this.batches.get(batchId);
    if (!batch || batch.state !== 'armed') return;
    const candidate = batch.runIds.find(id => !this.deferredRuns.has(id));
    if (candidate) await this.onRunTerminal(candidate, getRunSummaryFn, batchId);
  }

  async _dispatchPush(batch, ready, pendingCount) {
    // A previously armed batch may reach completion between two sidecar registrations.
    // The transport can distinguish a missing recipient from a missing acknowledgement.
    if (this.courier) return this.courier.dispatch(batch, ready, pendingCount);
    if (!this.isPushCapable()) {
      throw Object.assign(new Error(NATIVE_PUSH_UNAVAILABLE), { code: NATIVE_PUSH_UNAVAILABLE });
    }
    const exe = this.env.ANTIGRAVITY_AGENTAPI_EXE.trim();
    const title = ready.length > 1 ? `Subagents Ready (${ready.length})` : 'Subagent Ready';
    const meta = {
      v: 1,
      event: 'agy_subagents_ready',
      batchId: batch.batchId,
      generation: batch.generation,
      mode: batch.mode,
      pendingCount
    };
    let nextHint = `Call subagent_wait({ runIds: ${JSON.stringify(ready.map(r => r.runId))}, waitMs: 0 }) to collect results.`;
    if (ready.some(r => r.status === 'paused_quota' || QUOTA_PAUSE_CODES.includes(r.errorCode))) {
      nextHint += ' If still paused, tell the user to switch accounts and click 继续 in Tensa. Completion wakes this conversation automatically.';
    }
    const render = (entries, shortened = false) => {
      const omittedReadyCount = ready.length - entries.length;
      const truncation = shortened || omittedReadyCount > 0 ? { truncated: true, omittedReadyCount } : {};
      return `[agy-subagents wakeup]\n${JSON.stringify({ ...meta, ready: entries, ...truncation })}\nNext step: ${nextHint}`;
    };
    if (render([]).length > MAX_ENVELOPE_CHARS) {
      nextHint = 'Call subagent_wait with the original run IDs and waitMs: 0 to collect results.';
    }

    const entries = [];
    let shortened = false;
    for (const entry of ready.slice(0, 16)) {
      if (render([...entries, entry], shortened).length <= MAX_ENVELOPE_CHARS) {
        entries.push(entry);
      } else if (entries.length === 0) {
        const compact = { ...entry, role: '' };
        let remaining = MAX_ENVELOPE_CHARS - render([compact], true).length;
        if (remaining < 0) continue;
        for (const char of entry.role) {
          remaining -= JSON.stringify(char).length - 2;
          if (remaining < 0) break;
          compact.role += char;
        }
        entries.push(compact);
        shortened = true;
      }
    }
    const envelope = render(entries, shortened);
    if (envelope.length > MAX_ENVELOPE_CHARS) throw new Error('Wakeup batch metadata exceeds the envelope budget.');

    await new Promise((resolveSend, rejectSend) => {
      this.execFileFn(
        exe,
        ['agentapi', 'send-message', '--title', title, batch.ownerConversationId, envelope],
        { env: this.env, shell: false, timeout: 15_000 },
        err => {
          if (!err) return resolveSend();
          if (err.killed || err.signal || typeof err.code === 'number' || err.code === 'ETIMEDOUT') err.code = 'delivery-unknown';
          rejectSend(err);
        }
      );
    });
  }

  _prune() {
    if (this.batches.size <= 128) return;
    const sorted = [...this.batches.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const b of sorted) {
      if (this.batches.size <= 96) break;
      if (!['armed', 'sending', 'failed', 'unknown'].includes(b.state)) this.batches.delete(b.batchId);
    }
  }
}
