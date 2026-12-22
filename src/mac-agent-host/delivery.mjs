import { commitDelivery } from './receipt.mjs';
import { hasVisibleText, MAX_RESULT_MARKDOWN_BYTES } from './receipt-validate.mjs';

function lines(text) {
  if (typeof text !== 'string') throw Error('Expected newline-separated names.');
  if (!text) return [];
  return text.replace(/(?:\r\n|[\n\r])$/, '').split(/\r\n|[\n\r]/);
}

// Stable field order makes a byte-identical handoff retriable through either entry point.
function encode(value) {
  return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])));
}

export async function deliver(runs, actor, name, args, { callId = actor?.callId, started, hostsys, flush } = {}) {
  const row = runs.runs.get(actor?.runId);
  const slot = row?.deliverySlot;
  if (!slot || !actor || actor.telemetryOnly) throw Error('An active delivery run is required.');
  runs.checkLive(row, actor, name);
  if (slot.nonce !== args?.handoff_nonce) throw Error('Delivery is no longer current.');
  const options = { actor, tool: name, callId, started, hostsys, flush };
  if (name === 'subagent_progress') {
    if (!hasVisibleText(args.message)) throw Error('Progress not accepted.');
    const progress = Array.from(args.message).slice(0, 300).join('');
    return commitDelivery(runs, row, { ...options, progress, content: encode({ phase: 'running', message: progress }) });
  }
  const receipt = { task_id: slot.taskId, turn: slot.turn, handoff_nonce: slot.nonce };
  let result;
  if (name === 'subagent_request_images') {
    const paths = lines(args.paths);
    if (paths.length < 1 || paths.length > 8 || paths.some(path => !hasVisibleText(path) ||
        /^(?:\/|[a-z]:)/i.test(path) || /[\\\0]/.test(path) || path.split('/').includes('..'))) {
      throw Error('Expected relative image names.');
    }
    Object.assign(receipt, { status: 'input_required', requested_images: paths, question: args.question || '请补充图片' });
  } else if (name === 'subagent_complete') {
    if (!hasVisibleText(args.result) || Buffer.byteLength(args.result) > MAX_RESULT_MARKDOWN_BYTES) {
      throw Error('Result empty or too large.');
    }
    const status = args.status === undefined ? 'completed' : args.status;
    if (!['completed', 'failed'].includes(status)) throw Error('Invalid delivery status.');
    result = Buffer.from(args.result);
    Object.assign(receipt, { status, touched_files: lines(args.artifacts ?? '') });
    if (status === 'failed') receipt.error = args.result;
  } else {
    throw Error('Unknown delivery tool.');
  }
  return commitDelivery(runs, row, { ...options, result, content: encode(receipt) });
}
