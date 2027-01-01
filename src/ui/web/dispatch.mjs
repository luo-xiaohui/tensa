// Keep unresolved requests in this workbench only. Never persist prompts or
// replay writes on reconnect. Only a user's submit can reuse an existing key.
// The key survives a same-tab reload through a digest-only receipt ledger.
import { t } from '../../i18n/ui.mjs';
import { createWebReceiptLedger, sendWithReceipt } from '../shared/receipt.mjs';

const inputKey = (scope, data) => JSON.stringify([scope, Object.entries(data).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)]);

export function createSubmission(store, { getScope = () => '', ledger = createWebReceiptLedger({ embedded: Boolean(store?.hostScoped) }) } = {}) {
  const unresolved = new Map();
  const listeners = new Set();
  const drafts = new Map();
  const empty = [];
  // Scope only the local digest. The host supplies the conversation on the wire.
  const receiptMethod = scope => scope ? ['runs.start', scope] : 'runs.start';
  let inflight;
  function submit(data, recovery = null) {
    const scope = getScope();
    const input = inputKey(scope, data);
    if (inflight) {
      if (inflight.input === input) return inflight.promise;
      return Promise.reject(Object.assign(new Error(t('另一个任务正在派发，请稍后再提交。')), {
        code: 'submission-in-progress'
      }));
    }
    const wasPending = unresolved.has(input);
    // Derive the recovery checkbox from what actually went on the wire, even
    // when no conversation was available. Keep UI flags out of the request.
    // Never restore a stale source after the user detached or rebound the draft.
    const { sourceIntent, retryOfSessionId, notifyOnComplete, conversationId, ...draftOptions } = recovery || {};
    const entry = unresolved.get(input) ?? {
      scope, data: { ...data },
      draft: {
        ...draftOptions, ...data,
        ...(data.hostKind === 'antigravity' && { linkConversation: Boolean(data.conversationId) })
      }
    };
    const promise = Promise.resolve().then(async () => {
      try {
        const accepted = await sendWithReceipt(ledger, receiptMethod(scope), entry.data, params => {
          if (scope !== getScope()) throw Object.assign(Error(t('宿主对话已切换，请回到原对话再提交。')), { code: 'host-scope-denied' });
          return store.request('runs.start', params);
        }, res => Boolean(res?.sessionId && res?.runId));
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
        const pending = [...unresolved.values()].filter(item => item.scope === scope);
        if (pending.length) drafts.set(scope, pending.map(item => item.draft));
        else drafts.delete(scope);
        for (const notify of listeners) notify();
      }
    });
    inflight = { input, promise };
    return promise;
  }
  submit.unconfirmed = () => drafts.get(getScope()) ?? empty;
  submit.subscribe = notify => {
    listeners.add(notify);
    return () => listeners.delete(notify);
  };
  submit.needsReceipt = data => unresolved.has(inputKey(getScope(), data));
  /** True after a reload too: the digest ledger still holds an unconfirmed key for this exact request. */
  submit.hasPendingReceipt = data => ledger.has(receiptMethod(getScope()), data);
  return submit;
}
