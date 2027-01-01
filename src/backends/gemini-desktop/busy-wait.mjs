import { sleepAbortable } from './desktop-async.mjs';
import { uncertainSubmission } from './dispatch-journal.mjs';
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

const INPUT_BACKOFF_MS = [2000, 4000, 6000, 8000, 10000, 10000, 10000, 10000];
const INPUT_WAIT_MS = 75_000;

// Legacy helpers omit negative Send evidence. Menu, folder, paste and tree proof must be explicit.
export function canRetryInputBusy(res) {
  return res?.code === 'input-busy' && res.stage === 'prepare' && res.phase === 'before-send'
    && stoppedBeforeSend(res) && !uncertainSubmission(res)
    && [res.ok, res.submitted, res.submissionUnconfirmed, res.textWritten, res.folderConnected,
      res.modelSwitchAttempted, res.attachedInUi, res.visionConnected].every(v => v === undefined || v === false)
    && res.pressReported == null && (res.sendState == null || res.sendState === 'not-sent')
    && res.pasteAttempted === false && (res.pastedCount === undefined || res.pastedCount === 0)
    && (res.pasteState == null || res.pasteState === 'not-pasted')
    && res.folderMutationAttempted === false && res.folderSelectionAttempted === false
    && res.readComplete === true && res.menuClosed === true && res.attachmentCount === 0 && res.stillUploading === false
    && ((res.uiMutated === false && (res.navigationAttempted === undefined || res.navigationAttempted === false))
      || (res.uiMutated === true && res.inputBusyRetrySafe === true && res.navigationAttempted === true));
}

/**
 * Each attempt owns and releases its own GUI lock. The deadline is the last admissible
 * queue time (the caller reserves the hard timeout margin). Never interrupt an admitted send.
 */
export async function submitWithInputBackoff({
  attempt, signal, stopped = () => false, deadline = Infinity, sleep = sleepAbortable, now = Date.now,
  onWait = () => {}, onRetry = () => {}, maxRetries = 8, backoffMs = INPUT_BACKOFF_MS, metrics
}) {
  let until = deadline;
  let last;
  let thrown;
  const finish = (exhausted = false) => {
    if (metrics && exhausted) metrics.inputBusyExhausted = true;
    if (thrown) throw last;
    return last;
  };
  for (let retry = 0; ; retry++) {
    if (signal?.aborted || stopped()) return null;
    let queueSignal = signal;
    if (retry) {
      const remaining = until - now();
      if (!(remaining > 0)) return finish(true);
      const timeout = AbortSignal.timeout(Math.ceil(remaining));
      queueSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      onRetry(retry);
      if (signal?.aborted || stopped()) return null;
      if (metrics) metrics.inputBusyRetries++;
    }
    let result, failed = false;
    try {
      result = await attempt(queueSignal);
    } catch (error) {
      result = error;
      failed = true;
    }
    if (retry && queueSignal.aborted && !signal?.aborted && !uncertainSubmission(result)
        && (result?.code === 'ABORT_ERR' || result?.name === 'AbortError') && stoppedBeforeSend(result)) {
      return finish(true);
    }
    last = result;
    thrown = failed;
    if (metrics && last?.code === 'input-busy') metrics.inputBusyRefusals++;
    if (!canRetryInputBusy(last)) return finish();
    if (!retry) until = Math.min(deadline, now() + INPUT_WAIT_MS);
    if (signal?.aborted || stopped()) return null;
    const ms = backoffMs[Math.min(retry, backoffMs.length - 1)];
    if (retry >= maxRetries || !(ms >= 0 && now() + ms < until)) return finish(true);
    onWait(retry + 1, ms, maxRetries);
    const start = now();
    try {
      await sleep(ms, signal);
    } finally {
      if (metrics) metrics.inputBusyWaitMs += Math.max(0, now() - start);
    }
  }
}

const TRANSIENT_BEFORE_SEND_CODES = new Set([
  'tree-incomplete', 'snapshot-failed', 'inspect-failed', 'pre-send-ax-error', 'context-unstable'
]);
const TRANSIENT_RETRY_DELAY_MS = 2000;

/**
 * A transient before-send interface-incomplete failure during `prepare` may be rescheduled once
 * when the driver proves nothing was sent, written, pasted, or had its folder changed.
 * Navigation-only mutation (`uiMutated: true`) is allowed ONLY when Swift explicitly emits
 * `navigationOnlyMutation: true`; a missing field is treated as non-retryable.
 */
export function canRetryTransientBeforeSend(res) {
  return Boolean(res) && res.ok === false && res.stage === 'prepare' && res.phase === 'before-send'
    && (TRANSIENT_BEFORE_SEND_CODES.has(res.code)
      || (res.code === 'window-inventory-incomplete' && res.untouchedInventory === true
        && res.submitted === false && res.uiMutated === false && res.navigationAttempted === false))
    && stoppedBeforeSend(res) && !uncertainSubmission(res)
    && res.pressReported == null && (res.sendState == null || res.sendState === 'not-sent')
    && res.textWritten !== true && res.clickedStop !== true
    && res.pasteAttempted !== true && !(res.pastedCount > 0)
    && (res.pasteState == null || res.pasteState === 'not-pasted')
    && res.folderMutationAttempted !== true && res.folderSelectionAttempted !== true
    && res.folderConnected !== true && res.attachedInUi !== true && res.visionConnected !== true
    && res.modelSwitchAttempted !== true && res.popoverDismissed !== false && res.menuClosed !== false
    && ((res.uiMutated === false && (res.navigationAttempted === undefined || res.navigationAttempted === false))
      || (res.uiMutated === true && res.navigationAttempted === true && res.navigationOnlyMutation === true));
}

export async function submitWithTransientRetry({
  attempt, signal, stopped = () => false, deadline = Infinity, sleep = sleepAbortable, now = Date.now,
  onWait = () => {}, onRetry = () => {}, delayMs = TRANSIENT_RETRY_DELAY_MS, maxRetries = 1, budget
}) {
  const cap = Math.min(1, Math.max(0, Number(maxRetries) || 0));
  let last;
  let thrown = false;
  const finish = () => {
    if (thrown) throw last;
    return last;
  };
  for (let retry = 0; ; retry++) {
    if (signal?.aborted || stopped()) return null;
    let queueSignal = signal;
    if (retry) {
      const remaining = deadline - now();
      if (!(remaining > 0)) return finish();
      if (Number.isFinite(remaining)) {
        const timeout = AbortSignal.timeout(Math.ceil(remaining));
        queueSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      }
      onRetry(retry);
      if (signal?.aborted || stopped()) return null;
    }
    let result, failed = false;
    try {
      result = await attempt(queueSignal);
    } catch (error) {
      result = error;
      failed = true;
    }
    if (retry && queueSignal?.aborted && !signal?.aborted && !stopped()) {
      // The inner input backoff returns null when the outer queue deadline expires.
      if (result === null || (!uncertainSubmission(result) &&
          (result?.code === 'ABORT_ERR' || result?.name === 'AbortError') && stoppedBeforeSend(result))) return finish();
    }
    last = result;
    thrown = failed;
    const allowed = budget ? budget.remaining > 0 : retry < cap;
    if (!allowed || retry >= cap || !canRetryTransientBeforeSend(last)) return finish();
    if (signal?.aborted || stopped()) return null;
    if (!(delayMs >= 0 && now() + delayMs < deadline)) return finish();
    if (budget) budget.remaining -= 1;
    onWait(retry + 1, delayMs, cap);
    if (signal?.aborted || stopped()) return null;
    await sleep(delayMs, signal);
  }
}
