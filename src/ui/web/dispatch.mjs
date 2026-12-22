// Keep unresolved requests in this workbench only. Never persist prompts or
// replay writes on reconnect. Only a user's submit can reuse an existing key.
// The key survives a same-tab reload through a digest-only receipt ledger.
import { createWebReceiptLedger, sendWithReceipt } from '../shared/receipt.mjs';

const fingerprint = data => JSON.stringify(Object.entries(data).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0));

export function createSubmission(store, { ledger = createWebReceiptLedger({ embedded: Boolean(store?.hostScoped) }) } = {}) {
  const unresolved = new Map();
  let inflight;
  function submit(data) {
    if (inflight) return inflight;
    const input = fingerprint(data);
    const entry = unresolved.get(input) ?? { data: {...data} };
    inflight = Promise.resolve().then(async () => {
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
    }).finally(() => { inflight = undefined; });
    return inflight;
  }
  submit.unconfirmed = () => Array.from(unresolved.values(), entry => entry.data);
  submit.needsReceipt = data => unresolved.has(fingerprint(data));
  /** True after a reload too: the digest ledger still holds an unconfirmed key for this exact request. */
  submit.hasPendingReceipt = data => ledger.has('runs.start', data);
  return submit;
}
