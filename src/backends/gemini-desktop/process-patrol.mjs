// Gemini draws only the selected conversation, so the steps of parallel tasks stay out of sight.
// Now and then this visits each running conversation in turn and reads its list of steps, which is kept from the start.
export const PATROL_DEFAULT_SEC = 30;
export const PATROL_MIN_SEC = 10;
export const PATROL_MAX_SEC = 600;
const RECHECK_MS = 2000;
/** At least this much rest between two rounds, however long one takes. */
const REST_MS = 10_000;
/** A reading that already holds the interface lock ends well within this time. */
const FREE_MS = 3000;
/** The longest one conversation may be held on screen. */
const VISIT_MS = 6000;

const TIMED_OUT = 'visit-timeout';
/** One conversation could not be opened. That says nothing about the next one. */
const ONLY_THIS_ONE = new Set([TIMED_OUT, 'tree-incomplete', 'conversation-not-visible', 'conversation-ambiguous', 'conversation-not-selected',
  'navigation-row-unavailable', 'selection-unconfirmed']);

/** Seconds from the start of one round to the next, 0 when the user has it switched off. */
export function patrolSeconds(settings) {
  const gemini = settings?.platforms?.['gemini-desktop'];
  if (gemini?.processPatrol !== true) return 0;
  const sec = gemini.processPatrolSec;
  return Number.isInteger(sec) && sec >= PATROL_MIN_SEC && sec <= PATROL_MAX_SEC ? sec : PATROL_DEFAULT_SEC;
}

/**
 * Tasks register before anything is sent and leave when they have ended, a confirmed stop included:
 * - `busy()`: this task is being dispatched, waits for the user, or is being stopped. Any such task holds back the round.
 * - `absent()`: there is nothing to visit, for example because it has just delivered.
 * - `target()`: what identifies its conversation.
 * - `look(signal)`: reads the steps while the conversation is on screen.
 * - `attention()`: a question for the user was found there.
 *
 * `free(signal)` settles once nobody holds the interface lock, `visit(target, look)` takes it without waiting.
 * While `visiting()`, the tasks leave their own regular readings out: all of them share one queue. `interrupt()` ends a visit early, for anyone who needs the lock.
 */
export function createProcessPatrol({ interval, isBusy = () => false, visit, selected, free = async () => {}, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  const tasks = new Map(), seenAt = new Map();
  let timer = null, current = null, startedAt = 0, endedAt = 0, ended = true;
  /** A round that was cut short: what was open before it, and what it showed last. */
  let unfinished = null;

  const held = () => isBusy() || [...tasks.values()].some(task => task.busy());
  const targets = () => [...tasks].filter(([, task]) => !task.absent?.());
  const wanted = () => interval() > 0 && targets().length > 1;

  function plan(ms) {
    if (timer || current || interval() <= 0 || tasks.size < 2) return;
    timer = setTimer(tick, ms);
    timer?.unref?.();
  }

  /** True when every conversation was reached. */
  async function round(control) {
    // A slow conversation costs its own turn only. `control` stands for someone who needs the lock.
    const limited = async (fn, ms = VISIT_MS) => {
      const own = new AbortController();
      const limit = setTimer(() => own.abort(), ms);
      limit?.unref?.();
      try { return await fn(AbortSignal.any([control.signal, own.signal])); }
      catch (err) { return { ok: false, code: own.signal.aborted ? TIMED_OUT : err?.code || 'failed' }; }
      finally { clearTimer(limit); }
    };
    // Much can change while waiting, a stop for example.
    const lockFree = async () => { await limited(free, FREE_MS); return !control.signal.aborted && !held(); };
    if (!await lockFree()) return false;
    // Whatever was open comes back afterwards. Without knowing it, nothing is touched.
    const open = await limited(signal => selected({ signal }));
    if (typeof open !== 'string' || !open) return false;
    const before = unfinished?.shown === open ? unfinished.before : open;
    let shown = open;
    unfinished = null;
    // A round that was cut short goes on with the ones it did not reach.
    const order = targets().filter(([id]) => (seenAt.get(id) ?? 0) < startedAt)
      .sort(([a], [b]) => (seenAt.get(a) ?? 0) - (seenAt.get(b) ?? 0));
    for (const [id, task] of order) {
      if (tasks.get(id) !== task || task.absent?.()) continue;
      if (control.signal.aborted || !wanted() || held()) return false;
      if (!await lockFree() || !wanted()) return false;
      if (tasks.get(id) !== task || task.absent?.()) continue;
      const target = task.target();
      const seen = await limited(signal => visit({ ...target, signal }, task.look));
      if (seen?.navigated === true) shown = target.convId;
      if (shown !== before) unfinished = { before, shown };
      if (seen?.code === 'approval-pending' && seen.own) task.attention?.();
      if (control.signal.aborted) return false;
      // A dispatch took the lock, a question is on screen or the user came to Gemini. Try again a little later.
      if (!seen?.ok && !ONLY_THIS_ONE.has(seen?.code)) return false;
      if (tasks.has(id)) seenAt.set(id, now());
    }
    if (shown !== before && await lockFree()) {
      // Tasks are recognised by their tag, any other conversation by its title.
      const own = targets().map(([, task]) => task.target()).find(target => target.convId === before);
      await limited(signal => visit({ ...(own ?? { convId: before }), from: shown, signal }, null));
      if (!control.signal.aborted) unfinished = null;
    }
    return true;
  }

  async function tick() {
    timer = null;
    const due = Math.max(startedAt + interval() * 1000, endedAt + REST_MS) - now();
    if (ended && due > 0) return plan(due);
    // Due while a task is being dispatched: wait for that to finish, then look.
    if (!wanted() || held()) return plan(RECHECK_MS);
    const control = current = new AbortController();
    if (ended) startedAt = now();
    ended = false;
    try { ended = await round(control); } catch { /* Reading steps must never disturb a task. */ }
    current = null;
    if (ended) endedAt = now();
    plan(ended ? RECHECK_MS : control.signal.aborted ? RECHECK_MS : 10_000);
  }

  const interrupt = () => current?.abort();
  return {
    interrupt,
    visiting: () => current !== null,
    add(id, task) {
      if (tasks.size === 0) { startedAt = now(); endedAt = 0; ended = true; unfinished = null; }
      tasks.set(id, task);
      interrupt();
      plan(RECHECK_MS);
    },
    remove(id) {
      tasks.delete(id);
      seenAt.delete(id);
      if (tasks.size < 2) { interrupt(); clearTimer(timer); timer = null; }
    },
    /** The interval or the switch changed. */
    refresh() {
      if (interval() <= 0) interrupt();
      clearTimer(timer);
      timer = null;
      plan(RECHECK_MS);
    }
  };
}
