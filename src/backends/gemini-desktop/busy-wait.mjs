import { stoppedBeforeSend } from './failure-evidence.mjs';

export const isInventoryRefusal = err =>
  ['gemini-space-window-unreachable', 'window-inventory-incomplete'].includes(err?.code);

export const BUSY_WAIT_MS = 120_000;
/** Kept free at the end of the run, so that a wait never uses up the time needed to report how it ended. */
export const BUSY_RESERVE_MS = 30_000;
const POLL_MS = 2000;
const RETRY_MS = [2500, 5000, 10_000];
const LATER = new Set(['conversation-busy', 'approval-pending']);

/**
 * Gemini was still answering, or waiting for the user's approval, and the driver states that nothing of ours
 * reached the composer or its folders. Asking again later is then safe. Opening the conversation counts as
 * `uiMutated`. That alone must not end the wait: unless the conversation is the one on screen, the first look
 * at it has to open it.
 */
export function untouchedBusy(res) {
  return LATER.has(res?.code) && !res.ok && stoppedBeforeSend(res)
    && res.textWritten !== true && res.pasteAttempted !== true && !(res.pastedCount > 0)
    && (res.pasteState == null || res.pasteState === 'not-pasted')
    && res.folderMutationAttempted !== true && res.folderSelectionAttempted !== true;
}

/**
 * Waits, reading only, while the sidebar shows an answer in progress. `readState(deadline)` answers 'busy',
 * 'free', or '' when it cannot tell. Returns 'go', 'busy' when the time ran out, or 'stopped'.
 */
export async function untilFree({ readState, sleep, deadline, onWait = () => {}, stopped = () => false, now = Date.now }) {
  let busy = false;
  while (true) {
    if (stopped()) return 'stopped';
    if (now() >= deadline) return 'busy';
    const state = await readState(deadline).catch(err => {
      if (isInventoryRefusal(err)) throw err;
      return '';
    });
    if (stopped()) return 'stopped';
    // The read itself may have waited for the window lock.
    if (now() >= deadline) return 'busy';
    // After "in progress", a sidebar that cannot be read is no proof that the answer ended.
    busy = state === 'busy' || (busy && state === '');
    if (!busy) return 'go';
    onWait('busy');
    await sleep(Math.min(POLL_MS, deadline - now()));
  }
}

/** Sends once the conversation is free. Returns the receipt, a refusal when the time ran out, or null when stopped. */
export async function sendWhenFree(options) {
  const { send, sleep, deadline, onWait = () => {}, now = Date.now } = options;
  let last = { ok: false, submitted: false, phase: 'before-send', code: 'conversation-busy' };
  for (let attempt = 0; ; attempt++) {
    const gate = await untilFree(options);
    if (gate === 'stopped') return null;
    if (gate === 'busy') return last;
    last = await send();
    if (!untouchedBusy(last) || now() >= deadline) return last;
    onWait(last.code === 'approval-pending' ? 'approval' : 'busy');
    await sleep(Math.min(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)], Math.max(1, deadline - now())));
  }
}
