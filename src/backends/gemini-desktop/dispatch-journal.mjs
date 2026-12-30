import { createConversationIdentity } from './conversation-identity.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function uncertainSubmission(res) {
  return Boolean(res?.submissionUnconfirmed || res?.sendState === 'unknown' ||
    res?.code === 'submission-unknown' || (res?.submitted && !res.ok));
}

const active = new AsyncLocalStorage();
export function measure(key, start) {
  const record = active.getStore();
  if (record) record.metrics[key] += Math.max(0, Date.now() - start);
}
export function dispatchJournal(dir, identity, started) {
  const file = join(dir, 'dispatch.json');
  const { shortTag } = identity.shortTag ? identity : createConversationIdentity(identity);
  const record = {foreignIds: [], appIdentity: null, generation: null, convId: '', ...identity, shortTag, history:[], metrics:{startupMs:0, lockMs:0, guiMs:0, busyWaitMs:0, busyRetries:0,
    inputBusyWaitMs:0, inputBusyRetries:0, inputBusyRefusals:0, inputBusyExhausted:false,
    attachmentMs:0, approvals:0, pickupMs:null}};
  let submitted = false;
  function mark(phase, fields = {}) {
    const now = Date.now();
    Object.assign(record, fields, {phase,updated:now});
    record.history.push([phase,now]);
    if (phase === 'submitted' && !submitted) {
      record.metrics.startupMs = Math.max(0, now - started);
      submitted = true;
    }
    const tmp = file + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(record), {flag:'wx',mode:0o600,flush:true});
      renameSync(tmp,file);
    } catch (error) {
      // No new sends without durable intent. Never interrupt an in-flight receipt.
      if (phase === 'prepared' || phase === 'sending') throw error;
      record.storageError = true;
    }
  }
  mark('prepared');
  // Separate backoff outside the GUI lock from queue time. Only count
  // a retry when the same journal actually starts another attempt.
  let busySince = null;
  async function run(fn) {
    if (busySince != null) {
      record.metrics.busyWaitMs += Math.max(0, Date.now() - busySince);
      record.metrics.busyRetries++;
      busySince = null;
    }
    let result;
    try {
      result = await active.run(record, fn);
    } catch (error) {
      // Keep a category only. Driver details may contain local file names or AX text.
      if (['no-effect','ambiguous-no-retry','client-rejected','upload-late','window-changed','composer-busy','paste-inserted-text'].includes(error?.reason))
        record.metrics.attachmentIssue = error.reason;
      throw error;
    }
    if (result?.code === 'conversation-busy' && !result.ok && !result.submitted && !uncertainSubmission(result))
      busySince = Date.now();
    return result;
  }
  return {mark,metrics:record.metrics,run};
}
export function unresolved(dir, sessionId, runId) {
  const item = findDispatch(dir, sessionId, runId);
  return ['sending','submitted','bound','running','unknown'].includes(item?.phase);
}

/**
 * True when nothing of this run got as far as credentials. A turn writes its record before anything else, so a folder
 * without one belongs to an older version. A record that cannot be read could be this run's and proves nothing.
 */
export function neverStarted(root, sessionId, runId) {
  if (!sessionId || !runId) return false;
  const dir = join(root, sessionId);
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) { return error?.code === 'ENOENT'; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('turn-')) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, entry.name, 'dispatch.json'), 'utf8'));
      if (record.runId === runId && (record.phase !== 'prepared' || record.hostMode || record.generation)) return false;
    } catch (error) { if (error?.code !== 'ENOENT') return false; }
  }
  return true;
}

export function findDispatch(root, sessionId, runId) {
  if (!sessionId) return null;
  const dir = join(root, sessionId);
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('turn-')) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, entry.name, 'dispatch.json'), 'utf8'));
      if (record.sessionId === sessionId && record.runId === runId) return record;
    } catch {}
  }
  return null;
}
