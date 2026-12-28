import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';
import { wrapUntrusted } from '../shared/untrusted.mjs';
import { claudeHintPath, scopeDigest } from '../shared/daemon-client.mjs';
import { validRunId } from './run-watch.mjs';

const WEEK = 7 * 86400000;
const labels = new Map(Object.entries({
  completed: '已完成', failed: '失败', paused_quota: '额度暂停', interrupted: '已中断',
  cancelled: '已取消', input_required: '需要输入', auth_required: '需要授权', cancel_unconfirmed: '取消待确认'
}));
const validConversation = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id);
const stamp = row => [row.runId, row.status, row.endedAt].join(':');

export function notificationSummary(rows) {
  const safe = rows.filter(row => validRunId(row.runId) && labels.has(row.status));
  if (!safe.length) return '';
  const lines = safe.slice(0, 3).map(row => row.runId + ' ' + labels.get(row.status));
  if (safe.length > 3) lines.push('另有 ' + (safe.length - 3) + ' 项');
  return wrapUntrusted(lines.join('\n')) + '\n请调用 subagent_wait 或 subagent_read 取回结果。';
}

function atomicWrite(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(data));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

export function createClaudeNotifications({ paths, db, now = Date.now }) {
  const root = join(paths.stateDir, 'notifications');
  const dir = join(root, 'claude-v1');
  const leases = new Map();
  let nextGc = 0;
  function gc() {
    if (now() < nextGc) return;
    ensurePrivateDir(root);
    ensurePrivateDir(dir);
    for (const name of readdirSync(dir)) {
      if (!/^[0-9a-f]{24}\.json(?:\.[a-f0-9-]+\.tmp)?$/.test(name)) continue;
      const file = join(dir, name);
      if (statSync(file).mtimeMs < now() - WEEK) rmSync(file, { force: true });
    }
    for (const name of readdirSync(paths.runtimeDir)) {
      if (!/^claude-notify-[0-9a-f]{24}\.hint$/.test(name)) continue;
      const file = join(paths.runtimeDir, name);
      if (statSync(file, { throwIfNoEntry: false })?.mtimeMs < now() - WEEK) rmSync(file, { force: true });
    }
    nextGc = now() + 86400000;
  }

  // All read-modify-write operations are synchronous within the sole owner.
  function load(conversationId) {
    gc();
    const key = scopeDigest(conversationId);
    const file = join(dir, key + '.json');
    let state = { retrieved: {}, notified: {} };
    try { state = JSON.parse(readFileSync(file, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    for (const records of [state.retrieved, state.notified]) {
      for (const [id, time] of Object.entries(records)) if (time < now() - WEEK) delete records[id];
    }
    return { state, save: () => atomicWrite(file, state) };
  }

  async function record(runIds, retrieved) {
    if (!runIds.length) return;
    const rows = await db.call('getWatchRows', { runIds });
    const changes = new Map();
    for (const row of rows) {
      if (row.ownerKey !== 'claude' || !validConversation(row.conversationId) ||
          !validRunId(row.runId) || !TERMINAL_RUN_STATUSES.has(row.status)) continue;
      if (!changes.has(row.conversationId)) changes.set(row.conversationId, []);
      changes.get(row.conversationId).push(row.runId);
    }
    if (retrieved) {
      for (const [conversationId, ids] of changes) {
        const { state, save } = load(conversationId);
        for (const id of ids) state.retrieved[id] = now();
        save();
      }
    }
    await Promise.all([...changes.keys()].map(id => refresh(id, { renew: !retrieved })));
  }

  async function rebuildHints() {
    const sinceMs = now() - WEEK;
    const sessions = await db.call('recentTerminalConversations', { ownerKey: 'claude', sinceMs });
    for (const { conversationId } of sessions) {
      if (!validConversation(conversationId) || existsSync(claudeHintPath(paths, conversationId))) continue;
      // A broken notification record must not block other conversations.
      try { await refresh(conversationId, { sinceMs }); } catch {}
    }
  }

  async function refresh(conversationId, { renew = false, sinceMs = now() - WEEK } = {}) {
    // Include older pending rows even if recent results were already consumed.
    const previous = load(conversationId).state;
    const limit = 256 + Object.keys(previous.retrieved).length + Object.keys(previous.notified).length;
    const rows = await db.call('listTerminalRunsForConversation', {
      ownerKey: 'claude', conversationId, sinceMs, limit
    });
    const { state } = load(conversationId);
    const pending = rows.filter(row => validRunId(row.runId) && labels.has(row.status) &&
      !Object.hasOwn(state.retrieved, row.runId) && !state.notified[stamp(row)]);
    const hint = claudeHintPath(paths, conversationId);
    if (!pending.length) rmSync(hint, { force: true });
    else if (renew || !existsSync(hint)) atomicWrite(hint, now());
    return pending;
  }

  async function claim({ conversationId }) {
    if (!validConversation(conversationId)) return null;
    const pending = await refresh(conversationId);
    for (const [key, lease] of leases) if (lease.until <= now()) leases.delete(key);
    if (!pending.length || leases.has(conversationId)) return null;
    const leaseId = randomUUID();
    leases.set(conversationId, { leaseId, until: now() + 30000, stamps: pending.map(stamp) });
    return { leaseId, summary: notificationSummary(pending) };
  }

  async function ack({ conversationId, leaseId }) {
    const lease = leases.get(conversationId);
    if (!lease || lease.leaseId !== leaseId || lease.until <= now()) return { acked: false };
    const { state, save } = load(conversationId);
    for (const id of lease.stamps) state.notified[id] = now();
    save();
    leases.delete(conversationId);
    await refresh(conversationId);
    return { acked: true };
  }
  return { claim, ack, gc, rebuildHints, markRetrieved: ids => record(ids, true), onTerminal: id => record([id], false) };
}
