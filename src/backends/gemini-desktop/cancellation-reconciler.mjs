import { join } from 'node:path';
import { probeProcessIdentity } from './process-liveness.mjs';
import { verifyPaneSubmission } from './ax-parsers.mjs';
import { exactSidebarHit, recordForeignSidebarRows } from './submission-verifier.mjs';
import { cancellationProof, drained, stopped, proofStore, completeAppIdentity, matchesAppIdentity } from './cancellation-proof.mjs';
import { findDispatch, neverStarted } from './dispatch-journal.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function absent(snapshot, key) {
  return matchesAppIdentity(snapshot, key.appIdentity) && snapshot.ok === true &&
    snapshot.complete === true && snapshot.sidebarBounded === false &&
    !snapshot.truncated && !snapshot.timedOut && !snapshot.ioError &&
    Array.isArray(snapshot.rows) && snapshot.rows.length > 0 &&
    snapshot.rows.every(row => row?.convId && row.convId !== key.convId &&
      !String(row.title || '').includes('[GD:' + key.shortTag + ']') &&
      !String(row.title || '').includes('[GD:' + key.shortTag + ':') &&
      !String(row.title || '').includes('[GD:' + key.shortTag + '-'));
}

export async function desktopStop(driver, key, taskRoot = '') {
  const state = probeProcessIdentity(key.appIdentity);
  if (state === 'exited' || state === 'replaced') return { kind: 'process-' + state };
  if (!key.shortTag) return null;
  if (!key.convId && (driver.getSubmissionSnapshot || driver.getSidebar)) {
    const foreign = new Set(key.foreignIds);
    let rows = null;
    if (typeof driver.getSubmissionSnapshot === 'function') {
      const snap = await driver.getSubmissionSnapshot({ expectedAppIdentity: key.appIdentity }).catch(() => null);
      if (snap?.ok) {
        rows = Array.isArray(snap.rows) ? snap.rows : [];
        recordForeignSidebarRows(rows, {
          exactTag: key.runTag || key.shortTag,
          sessionTag: key.shortTag,
          expectedConvId: '',
          foreignIds: foreign
        });
        const paneHit = verifyPaneSubmission(snap, rows, {
          exactTag: key.runTag || key.shortTag,
          sessionTag: key.shortTag,
          expectedConvId: '',
          foreign
        });
        if (paneHit?.convId) key.convId = paneHit.convId;
      }
    }
    if (!key.convId) {
      const sidebarRows = rows ?? (typeof driver.getSidebar === 'function' ? await driver.getSidebar().catch(() => []) : []);
      const match = exactSidebarHit(sidebarRows, {
        exactTag: key.runTag || key.shortTag,
        sessionTag: key.shortTag,
        expectedConvId: '',
        foreignIds: foreign
      });
      if (match) key.convId = match.convId;
    }
    key.foreignIds = [...foreign];
  }
  if (!key.convId || key.foreignIds.includes(key.convId)) return null;
  const args = { convId: key.convId, shortTag: key.shortTag, runTag: key.runTag || '',
    allowNewChatRollback: key.allowNewChatRollback === true, taskRoot, foreignIds: key.foreignIds,
    appIdentity: key.appIdentity, generation: key.generation };
  const stop = () => driver.stopConversation(args);
  let first;
  try { first = await stop(); } catch (error) { first = { code: error.code }; }
  if (['conversation-not-found', 'conversation-not-visible'].includes(first?.code) && driver.getSidebarEvidence) {
    if (!completeAppIdentity(key.appIdentity)) return null;
    const read = async () => {
      try { return await driver.getSidebarEvidence(args); } catch { return null; }
    };
    const a = await read();
    if (!absent(a, key)) return null;
    const start = Date.now();
    await sleep(305);
    const b = await read();
    const intervalMs = Date.now() - start;
    if (intervalMs < 300 || !absent(b, key) || !matchesAppIdentity(b, a)) return null;
    return { kind: 'conversation-absent', complete: true, intervalMs };
  }
  const isClearedRollback = sample => sample?.ok === true && sample.stopped === true
    && sample.rolledBackToNewChat === true && sample.restoredPromptCleared === true;
  if (!first?.ok || first.stopped !== true) return null;
  if (isClearedRollback(first)) {
    return { kind: 'ax-stopped' };
  }
  if (!first.alreadyStopped && !first.alreadyIdle) {
    return first.clickedStop === false ? null : { kind: 'ax-stopped' };
  }
  async function idle(sample) {
    if (!sample?.ok || sample.stopped !== true || !(sample.alreadyStopped || sample.alreadyIdle) ||
        sample.hasPendingApproval || sample.popupCount > 0) return false;
    if (sample.hasPendingApproval === false) return true;
    const insp = await driver.inspectConversation?.(args);
    const p = insp?.ok && insp.parsed;
    return p && p.popupCount === 0 && !p.action && !p.running && !p.hasPendingApproval;
  }
  if (!await idle(first)) return null;
  const start = Date.now();
  await sleep(805);
  const second = await stop();
  if (isClearedRollback(second)) return { kind: 'ax-stopped' };
  if (second?.ok && second.stopped && second.clickedStop) return { kind: 'ax-stopped' };
  if (!await idle(second)) return null;
  return { kind: 'already-idle', intervalMs: Date.now() - start, hasPendingApproval: false };
}

export function createCancellationReconciler({ root, host, driver, write }) {
  const store = proofStore(root, write);
  const retrying = new Set();
  function load(runId, sessionId) {
    const saved = store.read(runId);
    const record = findDispatch(root, sessionId, runId);
    const dispatch = record?.hostMode && (record.generation || record.hostMode === 'external') ? record : null;
    if (saved && dispatch && (saved.generation !== dispatch.generation || saved.hostMode !== dispatch.hostMode ||
        saved.shortTag !== dispatch.shortTag)) return null;
    if (saved && dispatch) {
      if (saved.convId && dispatch.convId && saved.convId !== dispatch.convId) return null;
      saved.convId ||= dispatch.convId;
      saved.runTag ||= dispatch.runTag || '';
      if (dispatch.allowNewChatRollback === true) saved.allowNewChatRollback = true;
      saved.appIdentity ||= dispatch.appIdentity;
      saved.foreignIds = [...new Set([...saved.foreignIds, ...(dispatch.foreignIds || [])])];
    }
    if (saved) return saved;
    if (!dispatch) return null;
    return cancellationProof({ ...dispatch, manualOverride: false, drainProof: null,
      desktopStopProof: ['prepared', 'refused'].includes(dispatch.phase) ? { kind: 'not-submitted' } : null });
  }

  function normalizeLegacyDrain(res, key) {
    if (!res || typeof res !== 'object') return null;
    if (res.run_id && res.run_id !== key.runId) return null;
    if (res.generation) return null;
    if (res.state != null && res.state !== 'drained') return null;
    if (res.state == null && res.status !== 'revoked') return null;
    const candidate = {
      runId: key.runId,
      generation: null,
      hostMode: key.hostMode || 'external',
      state: 'drained',
      status: res.status,
      still_alive: res.still_alive,
      in_flight_calls: res.in_flight_calls,
      legacyUnversioned: true,
      confirmedAt: new Date().toISOString()
    };
    return drained(candidate, key) ? candidate : null;
  }

  async function drain(key, reconcile = true) {
    if (drained(key.drainProof, key)) return key.drainProof;
    const { runId, generation, hostMode } = key;
    const allowLegacyExternal = !generation && hostMode === 'external';
    if (!generation && !allowLegacyExternal) {
      if (host.getDrainProof || host.reconcileDrain) return null;
      if (!reconcile || typeof host.getRunStatus !== 'function') return null;
      const statusRes = await host.getRunStatus(runId).catch(() => null);
      return normalizeLegacyDrain(statusRes, key);
    }
    if (!host.getDrainProof && !host.reconcileDrain) {
      if (!reconcile || typeof host.getRunStatus !== 'function') return null;
      const statusRes = await host.getRunStatus(runId).catch(() => null);
      return normalizeLegacyDrain(statusRes, key);
    }
    const id = { runId, generation, hostMode };
    const proof = await host.getDrainProof?.(id);
    if (drained(proof, key)) return proof;
    // An explicit negative result stands for this attempt. Only a later
    // reconciliation can supersede it with a fresh observation.
    if (!reconcile && proof) return null;
    const current = await host.reconcileDrain?.(id);
    return drained(current, key) ? current : null;
  }

  async function revoke(key, request = () => host.revokeRun(key.runId)) {
    let timer;
    const attempt = async () => {
      let direct = null;
      try { direct = await request(); } catch {}
      if (!key.generation && !host.getDrainProof && !host.reconcileDrain) {
        return normalizeLegacyDrain(direct, key);
      }
      return drain(key, false);
    };
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, 3000, null); });
      return await Promise.race([attempt().catch(() => null), timeout]);
    } finally { clearTimeout(timer); }
  }

  function ready(runId) {
    const p = store.read(runId);
    return Boolean(p && !p.manualOverride && drained(p.drainProof, p) && stopped(p.desktopStopProof));
  }

  function save(key) {
    const p = store.save(key);
    if (p.drainProof && (p.desktopStopProof || p.manualOverride)) {
      try { host.acknowledgeDrain?.({ runId: p.runId, generation: p.generation }); } catch {}
    }
    return p;
  }

  async function check(runId, sessionId) {
    // Interrupted while still waiting its turn: no credentials were issued and nothing was sent.
    if (!store.read(runId) && neverStarted(root, sessionId, runId)) return true;
    const key = load(runId, sessionId);
    if (!key || key.manualOverride) return false;
    key.drainProof = await drain(key);
    if (!key.drainProof || store.read(runId)?.manualOverride) return false;
    if (!key.desktopStopProof) {
      store.save(key);
      try { key.desktopStopProof = await desktopStop(driver(), key, sessionId ? join(root, sessionId) : ''); } catch {}
    }
    // A manual release may have taken ownership during an AX read.
    if (store.read(runId)?.manualOverride) return false;
    const p = save(key);
    return drained(p.drainProof, p) && stopped(p.desktopStopProof);
  }

  function retry(runId) {
    if (retrying.has(runId)) return;
    retrying.add(runId);
    setTimeout(async () => {
      retrying.delete(runId);
      const p = store.read(runId);
      if (p?.manualOverride && !p.credentialRevoked) await manual(runId).catch(() => retry(runId));
    }, 5000).unref();
  }
  async function manual(runId, sessionId) {
    const key = load(runId, sessionId) || cancellationProof({ runId });
    key.manualOverride = true;
    store.save(key);
    // Never revoke a newer lease if a stale manual retry survived a restart.
    let activeGen = null;
    try { activeGen = host.getActiveLeaseGeneration?.(runId) ?? null; } catch {}
    let latest;
    try { latest = host.getDrainProof?.({ runId }); } catch {}
    const currentGen = activeGen ?? latest?.generation ?? null;
    if (!currentGen || !key.generation || currentGen === key.generation) {
      key.drainProof = await revoke(key) || key.drainProof;
    }
    const p = save(key);
    if (!p.credentialRevoked) retry(runId);
    return p;
  }
  for (const id of store.pending()) retry(id);
  return { check, manual, save, drain, revoke, ready, retrying };
}
