import { randomUUID } from 'node:crypto';
import { boundEventPayload } from '../shared/event-bounds.mjs';
import { redactText } from '../shared/redact.mjs';

const pending = JSON.stringify({ code: 'steer-sending' });
const uncertain = JSON.stringify({ code: 'delivery-unknown', message: '投递待核实，已停止自动重发。' });
const unavailable = JSON.stringify({ code: 'prompt-unavailable', message: '原文已脱敏，请编辑后再发送。' });
const HAS_REDACTED_RE = /<redacted(?:-[^>]*)?>/;
export function guardSteerItem(row, cancelling = false) {
  const code = JSON.parse(row.error_json || 'null')?.code;
  if (code === 'steer-sending' || (!cancelling && code === 'delivery-unknown')) {
    throw Object.assign(new Error('该插话正在发送或投递待核实。'), { code });
  }
}

// A locked queue row carries a non-null error_json so even a v8 rollback
// skips it during auto-dispatch. Only the delivery ledger records acceptance.
export function steerStorage({ stmt, transaction, targetItem, dispatchPrompts, rememberPrompt,
  queueError, checkPrompt, holdWake, queueResult, followUpDigest }) {
  const get = (sid, id) => stmt('SELECT * FROM steer_deliveries WHERE session_id = ? AND command_id = ?').get(sid, id);
  const summary = d => ({ sessionId: d.session_id, commandId: d.command_id, runId: d.run_id,
    turnId: d.backend_turn_id, itemId: d.item_id, state: d.state, text: d.prompt_redacted,
    reason: d.reason, fallback: d.fallback, notifyParent: !!d.notify_parent });
  function find({ sessionId, commandId, digest }) {
    const d = get(sessionId, commandId);
    if (!d) return null;
    if (digest && d.request_digest !== digest) queueError('idempotency-conflict', 'Steer command has different content.');
    return summary(d);
  }
  function prepare({ sessionId, commandId, runId, turnId, itemId, expectedRevision,
    prompt, permission, notifyParent, digest, expectedRunId = null, fallback = 'queue' }) {
    const result = transaction(() => {
      const existing = find({ sessionId, commandId, digest });
      if (existing) return { ...existing, deduplicated: true };
      if (stmt('SELECT 1 FROM follow_up_receipts WHERE session_id=? AND command_id=?').get(sessionId, commandId)) {
        queueError('idempotency-conflict', 'Command was already dispatched.');
      }
      const active = stmt(`SELECT permission FROM runs WHERE run_id=? AND session_id=? AND status='running'
        AND json_extract(overridden_json, '$._verification.executionPhase') IS NOT 'verifying'`).get(runId, sessionId);
      if (!active || active.permission !== permission) queueError('queue-changed', 'Active run or permission changed.');
      const now = Date.now();
      let revision = '';
      if (!prompt) {
        const row = targetItem(sessionId, itemId, expectedRevision);
        if (stmt("SELECT 1 FROM queued_follow_up_items WHERE session_id=? AND command_id=? AND item_id<>?")
          .get(sessionId, commandId, row.item_id)) queueError('idempotency-conflict', 'Command belongs to another queued item.');
        if (row.permission && row.permission !== permission) queueError('permission-transition-requires-new-session', 'Queued permission differs.');
        itemId = row.item_id;
        revision = row.revision;
        prompt = dispatchPrompts.get(itemId) ?? row.prompt;
        if (!dispatchPrompts.has(itemId) && HAS_REDACTED_RE.test(prompt)) {
          queueError('prompt-unavailable', '原文已脱敏，请编辑后再发送。');
        }
        notifyParent ??= !!row.notify_parent;
        stmt('UPDATE queued_follow_up_items SET error_json=?,updated_at=? WHERE item_id=?').run(pending, now, itemId);
      } else {
        checkPrompt(prompt);
        if (stmt('SELECT 1 FROM queued_follow_up_items WHERE session_id=? AND command_id=?').get(sessionId, commandId)) {
          queueError('idempotency-conflict', 'Command is already queued.');
        }
        const bounds = stmt('SELECT count(*) AS n,coalesce(min(position),0) AS pos FROM queued_follow_up_items WHERE session_id=?').get(sessionId);
        if (bounds.n >= 20) queueError('queue-full', 'Follow-up queue is full.');
        itemId = randomUUID();
        const safePrompt = redactText(prompt);
        const queuedDigest = typeof followUpDigest === 'function'
          ? followUpDigest(prompt, permission, notifyParent, expectedRunId ?? null, fallback ?? null)
          : (digest || '');
        stmt(`INSERT INTO queued_follow_up_items
          (session_id,item_id,command_id,position,revision,prompt,requires_original,permission,mode,notify_parent,error_json,created_at,updated_at,request_digest)
          VALUES (?,?,?,?,?,?,?,?,'steer',?,?,?,?,?)`).run(sessionId, itemId, commandId, bounds.pos - 1,
          randomUUID(), safePrompt, Number(safePrompt !== prompt), permission, Number(notifyParent !== false), pending, now, now, queuedDigest);
      }
      stmt(`INSERT INTO steer_deliveries (session_id,command_id,run_id,backend_turn_id,item_id,source_revision,
        request_digest,prompt_redacted,permission,notify_parent,fallback,state,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?)`).run(sessionId, commandId, runId, turnId, itemId, revision,
        digest, redactText(prompt), permission, Number(notifyParent !== false), fallback, now, now);
      return summary(get(sessionId, commandId));
    });
    if (!result.deduplicated) rememberPrompt(result, prompt);
    return result;
  }
  function settle(d, state, reason, interrupt = false) {
    const now = Date.now();
    const sid = d.session_id;
    let queued;
    if (state === 'queued') {
      const pos = stmt('SELECT min(position) AS n FROM queued_follow_up_items WHERE session_id=?').get(sid).n;
      stmt(`UPDATE queued_follow_up_items SET position=?,revision=?,mode='steer',error_json=NULL,notify_parent=?,
        updated_at=? WHERE item_id=?`).run(pos - 1, randomUUID(), d.notify_parent, now, d.item_id);
      queued = queueResult(sid, d.item_id);
      if (interrupt) queued.wakeHoldFromRunId = holdWake(sid, d.run_id, 'steer', d.command_id, now);
    } else if (state === 'unknown' || (state === 'rejected' && d.source_revision)) {
      stmt('UPDATE queued_follow_up_items SET revision=?, error_json=?,updated_at=? WHERE item_id=?')
        .run(randomUUID(), state === 'unknown' ? uncertain : JSON.stringify({ code: reason }), now, d.item_id);
    } else {
      stmt('DELETE FROM queued_follow_up_items WHERE item_id=?').run(d.item_id);
    }
    stmt('UPDATE steer_deliveries SET state=?,reason=?,updated_at=? WHERE session_id=? AND command_id=?')
      .run(state, redactText(reason || '').slice(0, 128), now, sid, d.command_id);
    return { ...summary(get(sid, d.command_id)), queued };
  }
  // Repair an interrupted event flush using the durable receipt. Only touch
  // events of a terminal run, never allocate sequences against a live EventBus.
  function project(d) {
    const id = 'steer:' + d.commandId;
    const seq = stmt('UPDATE runs SET last_seq=last_seq+1 WHERE run_id=? RETURNING last_seq').get(d.runId).last_seq;
    const payload = boundEventPayload('user_steer', { commandId: d.commandId, text: d.text, delivery: d.state, reason: d.reason });
    const now = Date.now();
    stmt(`INSERT INTO events (run_id,item_id,seq,updated_seq,type,status,payload_json,created_at,updated_at)
      VALUES (?,?,?,?,'user_steer',?,?,?,?)
      ON CONFLICT(run_id,item_id) DO UPDATE SET updated_seq=excluded.updated_seq, status=excluded.status,
        payload_json=excluded.payload_json, updated_at=excluded.updated_at`)
      .run(d.runId, id, seq, seq, ['accepted','queued'].includes(d.state) ? 'done' : 'error', payload.payloadJson, now, now);
  }
  return {
    // Called inside finalizeRun, including orphan recovery. A write might have
    // reached the peer before a crash. Never replay a sending record.
    recover(runId) {
      for (const d of stmt("SELECT * FROM steer_deliveries WHERE run_id=? AND state IN ('prepared','sending')").all(runId)) {
        if (d.state === 'prepared' && d.fallback === 'reject') {
          settle(d, 'rejected', 'worker-recovery');
          continue;
        }
        if (d.state === 'prepared' && HAS_REDACTED_RE.test(d.prompt_redacted)) {
          const now = Date.now();
          stmt('UPDATE queued_follow_up_items SET revision=?, error_json=?, updated_at=? WHERE item_id=?')
            .run(randomUUID(), unavailable, now, d.item_id);
          stmt("UPDATE steer_deliveries SET state='rejected', reason='prompt-unavailable', updated_at=? WHERE session_id=? AND command_id=?")
            .run(now, d.session_id, d.command_id);
          continue;
        }
        settle(d, d.state === 'prepared' ? 'queued' : 'unknown', 'worker-recovery');
      }
      for (const row of stmt(`SELECT d.* FROM steer_deliveries d LEFT JOIN events e
          ON e.run_id=d.run_id AND e.item_id='steer:' || d.command_id
          WHERE d.run_id=? AND (e.item_id IS NULL OR e.status='running')`).all(runId)) project(summary(row));
      return !!stmt("SELECT 1 FROM steer_deliveries WHERE run_id=? AND state='unknown'").get(runId);
    },
    methods: {
      prepareNativeSteer: prepare,
      getSteerDelivery: find,
      listUnknownSteers({ sessionId }) {
        return stmt(`SELECT command_id AS commandId, backend_turn_id AS turnId FROM steer_deliveries
          WHERE session_id=? AND state='unknown' ORDER BY updated_at DESC LIMIT 20`).all(sessionId);
      },
      confirmSteerEvidence({ sessionId, commandId, turnId }) {
        return transaction(() => {
          const d = get(sessionId, commandId);
          if (!d || d.state !== 'unknown' || d.backend_turn_id !== turnId) return false;
          const resolved = settle(d, 'accepted', 'history-confirmed');
          const run = stmt('SELECT status FROM runs WHERE run_id=?').get(d.run_id);
          const activeRun = run?.status === 'running';
          if (!activeRun) project(resolved);
          return { confirmed: true, activeRun, delivery: resolved };
        });
      },
      markNativeSteerSending({ sessionId, commandId, runId }) {
        return transaction(() => {
          const d = get(sessionId, commandId);
          if (d?.state !== 'prepared' || d.run_id !== runId) queueError('queue-changed', 'Steer claim changed.');
          const prompt = dispatchPrompts.get(d.item_id) ?? d.prompt_redacted;
          if (!dispatchPrompts.has(d.item_id) && HAS_REDACTED_RE.test(prompt)) queueError('prompt-unavailable', 'Missing original prompt.');
          stmt("UPDATE steer_deliveries SET state='sending', updated_at=? WHERE session_id=? AND command_id=?")
            .run(Date.now(), sessionId, commandId);
          return { prompt };
        });
      },
      settleNativeSteer({ sessionId, commandId, runId, state, reason, interrupt }) {
        let hadSourceRevision = false;
        const result = transaction(() => {
          const d = get(sessionId, commandId);
          if (d?.run_id !== runId || !['accepted','rejected','unknown','queued'].includes(state)) {
            queueError('queue-changed', 'Steer identity changed.');
          }
          hadSourceRevision = Boolean(d.source_revision);
          if (!['prepared','sending'].includes(d.state)) return summary(d);
          if (state === 'accepted' && d.state !== 'sending') queueError('queue-changed', 'Steer not sent.');
          return settle(d, state, reason, interrupt);
        });
        if (result.state === 'accepted' || result.state === 'unknown' ||
            (result.state === 'rejected' && !hadSourceRevision)) dispatchPrompts.delete(result.itemId);
        return result;
      }
    }
  };
}
