// Only threads created by our App Server client are eligible for maintenance.
import { redactText } from '../../shared/redact.mjs';

const owned = t => t?.originator === 'agy_subagents' && typeof t.id === 'string' && t.id && !t.ephemeral;
const idle = t => !['active', 'running', 'queued'].includes(t.status?.type ?? t.status);
const nameOf = cfg => cfg?.historySectionName?.trim() || 'Tensa';

async function pages(rpc, method, params = {}, match) {
  const seen = new Set(), rows = [];
  let cursor = null;
  do {
    if (seen.size >= 100 || seen.has(cursor)) throw new Error('无效的历史记录分页');
    seen.add(cursor);
    const result = await rpc.request(method, { ...params, cursor, limit: 100 }, 3000);
    if (match) {
      const hit = result.data.find(match);
      if (hit) return [hit];
    } else rows.push(...result.data);
    cursor = result.nextCursor;
  } while (cursor);
  return rows;
}

const creating = new Map();
const unsupported = new Set();
const groupingQueue = [];
let active = 0;

// Best effort only. Never hold a run slot or wait for a free maintenance worker.
export function scheduleGrouping(key, work) {
  if (unsupported.has(key) || groupingQueue.length >= 32) return;
  groupingQueue.push(async () => {
    if (unsupported.has(key)) return;
    try { await work(); }
    catch (err) {
      if (Number(err?.code) === -32601 || /method not found/i.test(err?.message)) unsupported.add(key);
    }
  });
  drain();
}

function drain() {
  while (active < 2 && groupingQueue.length) {
    active++;
    groupingQueue.shift()().finally(() => { active--; drain(); });
  }
}

async function section(rpc, name, create = false) {
  const find = async () => (await pages(rpc, 'threadSection/list', {}, s => s.name === name))[0]?.id;
  if (!create) return find();
  const key = JSON.stringify([rpc.codexHome ?? process.env.CODEX_HOME ?? '', name]);
  if (!creating.has(key)) {
    const job = find().then(async existing => {
      const id = existing || (await rpc.request('threadSection/create', { name }, 2500)).section?.id;
      if (!id) throw new Error('无法创建分组');
      return id;
    });
    creating.set(key, job.finally(() => creating.delete(key)));
  }
  return creating.get(key);
}

export async function groupThread(rpc, thread, cfg, title) {
  if (!owned(thread) || (cfg?.historyMode ?? 'section') !== 'section') return;
  const sectionId = await section(rpc, nameOf(cfg), true);
  await rpc.request('thread/section/move', { threadId: thread.id, sectionId }, 2500);
  const brief = redactText(String(title || '')).split('\n')[0].trim().replace(/(?:\/Users\/|\/home\/)\S+/g, '…');
  await rpc.request('thread/name/set', { threadId: thread.id, name: Array.from(brief || 'Tensa').slice(0, 48).join('') }, 2500);
}

export async function restoreThread(rpc, threadId) {
  const [t] = await pages(rpc, 'thread/list', { archived: true, sourceKinds: [] }, row => row.id === threadId);
  if (!owned(t) || !idle(t)) return false;
  await rpc.request('thread/unarchive', { threadId }, 3000);
  return true;
}

export async function manageHistory(rpc, cfg, action, busy, reserve) {
  const sectionName = nameOf(cfg);
  const moving = action === 'move_to_section';
  const threads = new Map();
  for (const t of await pages(rpc, 'thread/list', { archived: false, sourceKinds: [] })) {
    if (owned(t) && idle(t)) threads.set(t.id, t);
  }
  let sectionId = await section(rpc, sectionName).catch(err => {
    if (action !== 'archive_completed') throw err;
  });
  const pending = await busy();
  const eligible = [...threads.values()].filter(t => !pending.has(t.id));
  const ungrouped = eligible.filter(t => !sectionId || (t.section?.id ?? t.sectionId ?? t.section) !== sectionId);
  if (!action) return { ok: true, available: true, total: eligible.length, ungroupedCount: ungrouped.length,
    archivableCount: eligible.length, sectionName, sectionId: sectionId || null };
  if (!moving && action !== 'archive_completed') throw new Error('无效的整理方式');
  const targets = moving ? ungrouped : eligible;
  if (moving && targets.length && !sectionId) sectionId = await section(rpc, sectionName, true);
  let processed = 0, failed = 0, uncertain = 0;
  for (const { id: threadId } of targets) {
    const release = await reserve?.(threadId);
    try {
      if ((await busy()).has(threadId)) continue;
      try {
        await rpc.request(moving ? 'thread/section/move' : 'thread/archive',
          moving ? { threadId, sectionId } : { threadId }, 4000);
        processed++;
      } catch (err) {
        // A JSON-RPC error response is a definite refusal. Lost transport is not.
        if (Number.isInteger(err?.code)) { failed++; continue; }
        uncertain++;
        await rpc.stopAndWait?.();
        break;
      }
    } finally { release?.(); }
  }
  return { ok: true, action, processed, skipped: targets.length - processed - failed - uncertain,
    failed, ...(uncertain && { uncertain }), sectionName };
}
