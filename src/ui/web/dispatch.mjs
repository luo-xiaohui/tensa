// Keep unresolved requests in this workbench only. Never persist prompts or
// replay writes on reconnect. Only a user's submit can reuse an existing key.
// The key survives a same-tab reload through a digest-only receipt ledger.
import { createWebReceiptLedger, sendWithReceipt } from '../shared/receipt.mjs';

const fingerprint = data => JSON.stringify(Object.entries(data).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0));

export function createSubmission(store, { ledger = createWebReceiptLedger({ embedded: Boolean(store?.hostScoped) }) } = {}) {
  const unresolved = new Map();
  const listeners = new Set();
  let drafts = [];
  let inflight;
  function submit(data, recovery = null) {
    const input = fingerprint(data);
    if (inflight) {
      if (inflight.input === input) return inflight.promise;
      return Promise.reject(Object.assign(new Error('另一个任务正在派发，请稍后再提交。'), {
        code: 'submission-in-progress'
      }));
    }
    const wasPending = unresolved.has(input);
    // Derive the recovery checkbox from what actually went on the wire, even
    // when no conversation was available. Keep UI flags out of the request.
    // Never restore a stale source after the user detached or rebound the draft.
    const { sourceIntent, retryOfSessionId, notifyOnComplete, conversationId, ...draftOptions } = recovery || {};
    const entry = unresolved.get(input) ?? {
      data: { ...data },
      draft: {
        ...draftOptions, ...data,
        ...(data.hostKind === 'antigravity' && { linkConversation: Boolean(data.conversationId) })
      }
    };
    const promise = Promise.resolve().then(async () => {
      try {
        const accepted = await sendWithReceipt(ledger, 'runs.start', entry.data,
          params => store.request('runs.start', params),
          res => Boolean(res?.sessionId && res?.runId));
        unresolved.delete(input);
        return accepted;
      } catch (error) {
        // A refusal on a later attempt says nothing about the first attempt.
        // The ledger keeps reused keys on refusal and drops poisoned ones.
        if (error.receiptPending === true) unresolved.set(input, entry);
        else if (error.receiptPending === false) unresolved.delete(input);
        throw error;
      }
    }).finally(() => {
      inflight = undefined;
      if (wasPending !== unresolved.has(input)) {
        drafts = Array.from(unresolved.values(), entry => entry.draft);
        for (const notify of listeners) notify();
      }
    });
    inflight = { input, promise };
    return promise;
  }
  submit.unconfirmed = () => drafts;
  submit.subscribe = notify => {
    listeners.add(notify);
    return () => listeners.delete(notify);
  };
  submit.needsReceipt = data => unresolved.has(fingerprint(data));
  /** True after a reload too: the digest ledger still holds an unconfirmed key for this exact request. */
  submit.hasPendingReceipt = data => ledger.has('runs.start', data);
  return submit;
}
