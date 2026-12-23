import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import { CONTROL_NAMES, GEMINI_VERSION_RE, TASK_NAMES, parseVersionCheck } from '../../shared/gemini-version.mjs';

/**
 * Gemini replaces itself without asking, and a changed window is what breaks the driver. When a new version is
 * running, this looks at the window once and remembers the outcome. It only reads: no click, no focus, no quota.
 *
 * It cannot see everything. The send button exists only once something is typed, and pasting can only be proven
 * by doing it. Those are remembered from real tasks that worked on the same version.
 */
const RETRY_MS = 60_000;

export function readVersionCheck(file) {
  try { return parseVersionCheck(readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * `readVersion` gives the version of the running process, `look` a read-only view of the window:
 * { ok, complete, chatPage, controls }.
 */
export function createVersionCheck({ file, readVersion, look, onProblem = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now }) {
  let state = readVersionCheck(file), pending = null, lastTry = -Infinity;

  function save(next) {
    state = next;
    const tmp = `${file}.${randomUUID()}`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file);
    } catch { /* A lost note only means looking again. */ }
  }

  /** Names the controls that are missing, or null when this view proves nothing. */
  async function missingControls() {
    const seen = await look().catch(() => null);
    if (!seen?.ok || seen.complete === false || seen.chatPage === false || !seen.controls) return null;
    return Object.keys(CONTROL_NAMES).filter(name => seen.controls[name] !== true);
  }

  const blank = version => ({ version, result: '', missing: [], told: [], checkedAt: 0, tasks: {} });
  const running = async () => {
    const version = await readVersion().catch(() => '');
    return GEMINI_VERSION_RE.test(version || '') ? version : '';
  };

  async function check(version, onStart) {
    if (state?.version !== version) save(blank(version));
    onStart?.(version);
    let missing = await missingControls();
    if (missing?.length) {
      // A page that is still loading lacks controls too. Only what is missing twice counts.
      await sleep(3000);
      const again = await missingControls();
      missing = again && missing.filter(name => again.includes(name));
    }
    // Gemini may have restarted into another version meanwhile. Then nobody knows whose window this was.
    if (!missing || await running() !== version || state?.version !== version) return state;
    const news = missing.filter(name => !state.told.includes(name));
    save({ ...state, result: missing.length ? 'problem' : 'passed', missing, told: [...state.told, ...news], checkedAt: now() });
    if (news.length) onProblem(state);
    return state;
  }

  return {
    running,
    /** What is known about this version, or null. */
    status: version => (state && state.version === version ? state : null),
    /** Looks at the window when a version is running that was not looked at yet. Never throws. */
    run({ onStart, force = false } = {}) {
      return pending ??= (async () => {
        const version = await running();
        if (!version) return null;
        const known = state?.version === version;
        if (known && (state.result === 'passed' || (!force && now() - lastTry < RETRY_MS))) return state;
        // A known problem is looked at again now and then: the window may have been in an unusual state.
        lastTry = now();
        return check(version, known ? undefined : onStart);
      })().catch(() => null).finally(() => { pending = null; });
    },
    /** A real task worked. `version` is the one that ran when it started; a restart in between proves nothing. */
    async record(version, kinds) {
      if (!version || await running() !== version) return;
      const base = state?.version === version ? state : blank(version);
      const fresh = kinds.filter(kind => Object.hasOwn(TASK_NAMES, kind) && !base.tasks[kind]);
      if (fresh.length) save({ ...base, tasks: { ...base.tasks, ...Object.fromEntries(fresh.map(kind => [kind, now()])) } });
    }
  };
}
