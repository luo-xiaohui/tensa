import { knownFailureCodes } from '../../shared/failure-guide.mjs';

/** Turns what the drivers reported about one turn into the few facts worth keeping when it fails. */

// Closed lists: a file name or a word from the conversation could look just like a category.
const CATEGORIES = {
  stage: new Set(['discover', 'snapshot', 'prepare', 'paste-image', 'send', 'stop', 'detach-folder',
    'pre_send', 'open_new_chat', 'switch_task_mode', 'select_model', 'prepare_send', 'click_send']),
  causeCode: new Set(knownFailureCodes()),
  phase: new Set(['before-send', 'prepared', 'pasted', 'after-paste', 'after-send']),
  pasteState: new Set(['not-pasted', 'pasted', 'confirmed', 'unknown']),
  reason: new Set(['ambiguous-no-retry', 'client-rejected', 'composer-busy', 'incomplete', 'invalid-conversation-id', 'ipc', 'multiple-outline-selections',
    'multiple-selected-buttons', 'no-effect', 'outline-button-disagreement', 'partial', 'paste-inserted-text', 'timed-out', 'tree-incomplete',
    'truncated', 'unresolved-outline-row', 'upload-late', 'window-changed', 'window-identity-mismatch'])
};
// The first four tell why a send that met a busy keyboard was or was not tried again.
const FLAGS = ['uiMutated', 'navigationAttempted', 'menuClosed', 'inputBusyRetrySafe', 'textWritten', 'rollbackVerified', 'readComplete', 'stillUploading'];
const COUNTS = ['pastedCount', 'attachmentCount', 'baselineAttachments', 'folderForegroundMs'];

export function failureFields(source) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const [name, allowed] of Object.entries(CATEGORIES)) {
    if (typeof source[name] === 'string' && source[name]) out[name] = allowed.has(source[name]) ? source[name] : 'other';
  }
  for (const name of FLAGS) if (typeof source[name] === 'boolean') out[name] = source[name];
  for (const name of COUNTS) if (Number.isInteger(source[name]) && source[name] >= 0) out[name] = source[name];
  return out;
}

/**
 * The driver itself says that it stopped before Send. An error that says nothing is not such a statement.
 * A cancellation is one: once Send may have been pressed, the drivers mark it submissionUnconfirmed.
 */
export function stoppedBeforeSend(res) {
  return Boolean(res) && res.submitted !== true && res.submissionUnconfirmed !== true && res.sendState !== 'unknown'
    && (res.phase === 'before-send' || res.submitted === false || res.beforeScript === true || res.sendState === 'not-sent'
      || res.code === 'ABORT_ERR' || res.name === 'AbortError');
}

/**
 * `sent`, `not-sent`, `followup-not-sent` (the task went out, a later batch of pictures did not) or `unknown`.
 * `trail.attempt` follows the latest message: '' (none started), 'unknown', 'refused' or 'sent'.
 */
export function messageState(trail, code = '') {
  if (code === 'submission-unknown' || trail.attempt === 'unknown') return 'unknown';
  if (trail.confirmed) return trail.followup && trail.attempt !== 'sent' ? 'followup-not-sent' : 'sent';
  return trail.mayHaveRun() ? 'unknown' : 'not-sent';
}
