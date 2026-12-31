import { basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { redactText } from '../shared/redact.mjs';
import { formatCommandPreview, toVerificationSummary, VERIFICATION_SUMMARY_EVENT_ID as summaryId,
  verificationCommandEventId as commandId } from '../shared/verification-contract.mjs';
import { computeVerificationFreshness } from '../core/verification-snapshot.mjs';

const checksum = text => createHash('sha256').update(text).digest('hex');
const clean = text => redactText(text || '')
  .replace(/(?<![\w/])\/(?!\/)[^\r\n"'<>]*/gu, '<path>')
  .replace(/\b(?:pid|pgid)["']?\s*[:= ]\s*["']?\d+/gi, '<process>')
  .replace(/^\s*[A-Z_][A-Z0-9_]*=.*$/gm, '<env>');

function preview(argv) {
  const args = argv.map((arg, i) => {
    if (isAbsolute(arg)) return i ? '<path>' : basename(arg);
    if (i && /^--?(token|password|secret|api[-_]?key)$/i.test(argv[i - 1])) return '<redacted>';
    return arg;
  });
  return clean(formatCommandPreview(args));
}

const requireState = condition => {
  if (!condition) throw Object.assign(new Error('Invalid verification transition'), { code: 'verify-persistence-failed' });
};

export function publicOverrides(json) {
  if (!json) return null;
  const { _verification, _handoff, _route, _template, ...rest } = JSON.parse(json);
  return Object.keys(rest).length ? rest : null;
}

// The small run marker survives event GC. It also keeps local recovery independent
// of parsing the evidence, including when an event is lost during maintenance.
export function verificationStorage({ stmt, transaction, writeOutput }) {
  const marker = runId => JSON.parse(stmt('SELECT overridden_json FROM runs WHERE run_id=?').get(runId)?.overridden_json || '{}')._verification;
  function put(runId, index, value) {
    const json = JSON.stringify(value);
    const now = Date.now();
    stmt(`INSERT INTO events(run_id,item_id,seq,updated_seq,type,status,payload_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,item_id) DO UPDATE SET
      payload_json=excluded.payload_json,status=excluded.status,updated_at=excluded.updated_at`)
      .run(runId, index < 0 ? summaryId : commandId(index), -2-index, -2-index,
        index < 0 ? 'verification_summary' : 'verification_command', value.status, json, now, now);
    return checksum(json);
  }
  function save(s) {
    const hash = put(s.runId, -1, s);
    const meta = { hash, agentStatus: s.agentStatus, executionPhase: s.executionPhase, total: s.total };
    stmt("UPDATE runs SET overridden_json=json_set(coalesce(overridden_json,'{}'),'$._verification',json(?)) WHERE run_id=?")
      .run(JSON.stringify(meta), s.runId);
  }
  function get(runId, index, hash) {
    const row = stmt('SELECT seq,type,status,payload_json FROM events WHERE run_id=? AND item_id=?')
      .get(runId, index < 0 ? summaryId : commandId(index));
    if (!row || typeof row.payload_json !== 'string' || row.seq !== -2-index || row.type !== (index < 0 ? 'verification_summary' : 'verification_command')
      || checksum(row.payload_json) !== hash) return null;
    const value = JSON.parse(row.payload_json);
    return value.status === row.status ? value : null;
  }
  function load(runId) {
    const m = marker(runId);
    if (!m) return null;
    return get(runId, -1, m.hash) ?? { runId, ...m, status: 'failed', reason: 'evidence-incomplete', hashes: [] };
  }
  function planRun(runId, plan, agentStatus = 'queued') {
    const commands = plan.commands ?? plan;
    requireState(Array.isArray(commands) && commands.length > 0 && commands.length <= 8);
    const hashes = commands.map(({ label, argv, timeoutMs }, index) =>
      put(runId, index, { index, label: clean(label), commandPreview: preview(argv), timeoutMs, status: 'planned' }));
    save({ runId, version: 1, agentStatus, executionPhase: 'agent', status: 'planned',
      total: hashes.length, passed: 0, hashes, snapshot: null });
  }
  function agentLaunch(runId, status) {
    const s = load(runId);
    if (!s) return true;
    if (s.executionPhase !== 'agent') return false;
    save({ ...s, agentStatus: status });
    return true;
  }
  function beginVerification({ runId, agentFinalText = '', snapshotBefore, plan }) {
    return transaction(() => {
      const row = stmt('SELECT status FROM runs WHERE run_id=?').get(runId);
      requireState(['queued','running'].includes(row?.status));
      if (!marker(runId) && plan) planRun(runId, plan);
      const s = load(runId);
      requireState(s?.status === 'planned');
      writeOutput(runId, redactText(agentFinalText));
      stmt("UPDATE runs SET status='running',pid=NULL,pgid=NULL,proc_start_time='' WHERE run_id=?").run(runId);
      stmt(`UPDATE sessions SET latest_status_phase='verifying'
        WHERE (session_id, turn_count) = (SELECT session_id, turn FROM runs WHERE run_id=?)`).run(runId);
      save({ ...s, agentStatus: 'completed', executionPhase: 'verifying', status: 'running',
        snapshot: snapshotBefore ?? null });
      return { ok: true };
    });
  }
  function recordVerificationSnapshot({ runId, snapshot }) {
    return transaction(() => {
      const s = load(runId);
      requireState(s?.status === 'running');
      save({ ...s, snapshot });
      return { ok: true };
    });
  }
  function record({ runId, index, identity, result }) {
    return transaction(() => {
      const s = load(runId);
      requireState(s?.status === 'running' && index === s.passed);
      const cmd = get(runId, index, s.hashes[index]);
      requireState(cmd && ['planned','running'].includes(cmd.status));
      if (identity) {
        const { pid, pgid, procStartTimeUs } = identity;
        requireState(cmd.status === 'planned' && pid > 1 && pid === pgid && Number.isSafeInteger(procStartTimeUs) && procStartTimeUs > 0);
        stmt('UPDATE runs SET pid=?,pgid=?,proc_start_time=? WHERE run_id=?').run(pid, pgid, 'us:'+procStartTimeUs, runId);
        cmd.status = 'running';
      } else {
        const { status, errorCode, durationMs, executionMode, exitCode, exitSignal, output,
          residualUnconfirmed, escalatedToKill, incomplete, cleanupFailed } = result;
        Object.assign(cmd, { status, errorCode, durationMs, executionMode, exitCode, exitSignal,
          residualUnconfirmed, escalatedToKill, incomplete, cleanupFailed });
        if (output) {
          const { totalChars, totalBytes, droppedChars, truncated } = output;
          const text = clean(output.text);
          cmd.output = { text, head: clean(output.head), tail: clean(output.tail), totalChars, totalBytes,
            droppedChars, truncated, redacted: output.redacted || text !== output.text };
        }
        if (status === 'passed') s.passed++;
        if (!residualUnconfirmed) stmt("UPDATE runs SET pid=NULL,pgid=NULL,proc_start_time='' WHERE run_id=?").run(runId);
      }
      s.hashes[index] = put(runId, index, cmd);
      save(s);
      return { ok: true };
    });
  }
  // Invoked only inside finalizeRun. Never promote a partial run on recovery.
  function finish(runId, status, verification, errorCode) {
    const s = load(runId);
    if (!s) return null;
    if (s.executionPhase === 'finished') return { replay: true };
    const verifying = s.executionPhase === 'verifying';
    let complete = verifying && !verification?.incomplete && s.passed === s.total;
    for (let i = 0; i < s.total; i++) {
      const cmd = get(runId, i, s.hashes[i]);
      if (cmd?.status !== 'passed' || cmd.incomplete) complete = false;
      if (cmd && ['planned','running'].includes(cmd.status)) {
        cmd.status = cmd.status === 'planned' ? 'skipped' : 'failed';
        s.hashes[i] = put(runId, i, cmd);
      }
    }
    const invalidPass = status === 'completed' && (!complete || verification?.status !== 'passed');
    const summary = invalidPass ? { status: 'failed', reason: 'evidence-incomplete', incomplete: true } : verification ?? { status: verifying ? 'failed' : 'skipped', reason: errorCode,
      incomplete: verifying, passed: s.passed };
    save({ ...s, ...toVerificationSummary(summary), total: s.total, snapshot: summary.snapshot ?? s.snapshot,
      agentStatus: verifying || verification ? 'completed' : status, executionPhase: status === 'cancel_unconfirmed' ? s.executionPhase : 'finished' });
    return { verifying, invalidPass };
  }
  function evidence(runId) {
    const s = load(runId);
    if (!s) return { verification: null, commands: [] };
    const commands = s.hashes.map((hash, i) => get(runId, i, hash)).filter(Boolean);
    const incomplete = !!s.incomplete || commands.length !== s.total || commands.some(c => c.incomplete) ||
      (s.status === 'passed' && (s.passed !== s.total || commands.some(c => c.status !== 'passed')));
    const verification = { runId, version: 1, agentStatus: s.agentStatus, ...toVerificationSummary(s),
      snapshot: s.snapshot ?? null, workspaceScope: s.snapshot?.scope ?? null,
      truncated: !!s.truncated, incomplete, evidenceState: !commands.length ? 'unavailable' : incomplete ? 'incomplete' : 'complete' };
    if (incomplete && verification.status === 'passed') {
      Object.assign(verification, { status: 'failed', reason: 'evidence-incomplete',
        passed: commands.filter(c => c.status === 'passed').length });
    }
    Object.assign(verification, computeVerificationFreshness({ verificationSummary: verification }));
    return { verification, commands, executionPhase: s.executionPhase };
  }
  function fields(runId, latest = false) {
    const { verification, executionPhase } = evidence(runId);
    if (!verification) return {};
    return latest ? { latestVerificationStatus: verification.status, latestExecutionPhase: executionPhase }
      : { verification, executionPhase, agentStatus: verification.agentStatus, retrySafe: false };
  }
  function readVerification({ runId, offset = 0, limit = 16384, includeCommandOutputs = false }) {
    const run = stmt('SELECT status FROM runs WHERE run_id=?').get(runId);
    if (!run) return { found: false, section: 'verify' };
    const { verification, commands } = evidence(runId);
    const full = commands.map(c => [`[${c.index}] ${c.label} ${c.commandPreview} (${c.status})`, c.output?.text ?? ''].join('\n')).join('\n');
    const start = Math.max(0, Math.trunc(offset) || 0);
    let end = start + Math.max(1, Math.trunc(limit) || 16384);
    if (/[\uD800-\uDBFF]/.test(full.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(full.charAt(end))) {
      end += end === start + 1 ? 1 : -1;
    }
    // An arbitrary caller offset can also land inside a pair. Preserve cursor length.
    const text = full.slice(start, end).toWellFormed();
    return { found: true, configured: !!verification, section: 'verify', agentStatus: verification?.agentStatus ?? run.status,
      verification, snapshot: verification?.snapshot ?? null,
      commands: commands.map(({ output, ...cmd }) => {
        const { head, tail, text, ...stats } = output ?? {};
        return { ...cmd, ...stats, ...(includeCommandOutputs === true && { outputText: text ?? '' }) };
      }), text, nextOffset: start + text.length < full.length ? start + text.length : null, totalChars: full.length };
  }
  return { marker, agentLaunch, planRun, fields, finish, methods: { beginVerification, recordVerificationSnapshot, recordVerificationCommand: record,
    getVerificationSummary: ({ runId }) => evidence(runId).verification, readVerification } };
}
