import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, fsync, fsyncSync, readFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { hasVisibleText, validateReceipt, MAX_RESULT_MARKDOWN_BYTES } from './receipt-validate.mjs';

const syncFile = promisify(fsync);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const tempName = () => '.delivery-' + randomBytes(16).toString('hex');

export function openOutbox(hostsys, outboxDir, identity) {
  if (!hostsys || !['openDir', 'openAt', 'linkAt', 'unlinkAt', 'renameAt', 'renameAtExcl']
    .every(key => typeof hostsys[key] === 'function')) throw Error('Delivery requires hostsys.');
  const fd = hostsys.openDir(outboxDir);
  try {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    if (identity && (identity.dev !== dev || identity.ino !== ino)) throw Error('Delivery directory changed.');
    return { fd, identity: Object.freeze({ dev, ino }) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function bindDelivery(meta, outboxDir, identity) {
  const taskId = meta?.taskId ?? meta?.task_id;
  const nonce = meta?.nonce ?? meta?.handoff_nonce;
  const turn = meta?.turn;
  if (!outboxDir || !hasVisibleText(taskId) || !Number.isSafeInteger(turn) || turn < 1 ||
      typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) throw Error('Invalid delivery registration.');
  const revision = Number.isInteger(meta.revision) && meta.revision >= 1 ? meta.revision : 1;
  return Object.seal({ taskId, turn, revision, nonce, outboxDir, identity, accepted: null,
    resultDigest: null, directorySynced: false, emitted: false });
}

function inspect(h, dir, name, callback) {
  let file;
  try {
    file = h.openAt(dir, name, 'rdonly_nonblock', 0);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(file, { bigint: true });
    if (!stat.isFile()) throw Error('Expected a regular delivery file.');
    return callback(stat, file);
  } finally {
    closeSync(file);
  }
}

async function stage(h, dir, data, temps, flush) {
  const name = tempName();
  const fd = h.openAt(dir, name, 'wronly_excl', 0o600);
  try {
    temps.set(name, null);
    const stat = fstatSync(fd, { bigint: true });
    temps.set(name, { dev: stat.dev, ino: stat.ino, data });
    for (let offset = 0; offset < data.length;) {
      const n = writeSync(fd, data, offset, data.length - offset);
      if (!n) throw Error('Incomplete delivery write.');
      offset += n;
    }
    await flush(fd);
    return name;
  } finally {
    closeSync(fd);
  }
}

function publishPair(h, dir, receipt, result, temps) {
  if (inspect(h, dir, 'DONE.json', () => true)) throw Error('Already delivered.');
  let prior;
  if (result && inspect(h, dir, 'RESULT.md', () => true)) {
    prior = tempName();
    h.renameAtExcl(dir, 'RESULT.md', dir, prior);
  }
  let installed = false;
  try {
    if (result) {
      h.renameAtExcl(dir, result, dir, 'RESULT.md');
      installed = true;
    }
    h.linkAt(dir, receipt, dir, 'DONE.json');
  } catch (error) {
    if (installed) h.unlinkAt(dir, 'RESULT.md');
    if (prior) h.renameAtExcl(dir, prior, dir, 'RESULT.md');
    throw error;
  }
  if (prior) temps.set(prior, null);
}

// Both entry points take their own in-flight reference, including tokenless handoffs.
// All asynchronous work finishes before the final liveness check and publication.
export async function commitDelivery(runs, row, { actor, tool, callId, started = performance.now(),
  content, result, progress, hostsys = runs.hostsys, flush = syncFile }) {
  const slot = row.deliverySlot;
  const checkLive = () => {
    if (!slot || row.deliverySlot !== slot) throw Error('Delivery no longer current.');
    runs.checkLive(row, actor, tool);
  };
  checkLive();
  row.inFlight++;
  const temps = new Map();
  let dir;
  try {
    dir = openOutbox(hostsys, slot.outboxDir, slot.identity).fd;
    const isProgress = progress !== undefined;
    const value = isProgress ? null :
      validateReceipt(content, slot.taskId, slot.turn, slot.nonce, { paired: true });
    const data = Buffer.from(content);
    const digest = sha(data);
    const resultDigest = result === undefined ? null : sha(result);
    const published = slot.accepted !== null;
    const resultName = published || result === undefined ? null : await stage(hostsys, dir, result, temps, flush);
    const name = published ? null : await stage(hostsys, dir, data, temps, flush);
    const reply = tool === 'fs_write'
      ? { path: join(slot.outboxDir, 'DONE.json'), bytes_written: data.length }
      : { accepted: true };

    // Synchronous commit. A rotation invalidates the captured slot by object identity.
    checkLive();
    closeSync(openOutbox(hostsys, slot.outboxDir, slot.identity).fd);
    for (const [tmp, before] of temps) {
      const valid = inspect(hostsys, dir, tmp, (stat, fd) =>
        stat.dev === before.dev && stat.ino === before.ino && stat.nlink === 1n &&
        stat.size === BigInt(before.data.length) && readFileSync(fd).equals(before.data));
      if (!valid) throw Error('Delivery staging file changed.');
    }
    if (slot.accepted !== null) {
      if (isProgress || slot.accepted !== digest || (resultDigest && slot.resultDigest !== resultDigest)) {
        throw Error('Already delivered.');
      }
      if (slot.emitted) return { ...reply, duplicate: true };
      // Publication survived a failed directory sync. Verify both files before
      // resuming so an external replacement cannot receive the original proof.
      const intact = inspect(hostsys, dir, 'DONE.json', (stat, fd) =>
        stat.size === BigInt(data.length) && readFileSync(fd).equals(data));
      if (!intact || (slot.resultDigest && !inspect(hostsys, dir, 'RESULT.md', (stat, fd) =>
        stat.size <= MAX_RESULT_MARKDOWN_BYTES && sha(readFileSync(fd)) === slot.resultDigest))) {
        throw Error('Published delivery changed.');
      }
    } else if (isProgress) {
      if (inspect(hostsys, dir, 'DONE.json', () => true)) throw Error('Progress not accepted.');
      hostsys.renameAt(dir, name, dir, 'progress.json');
      temps.delete(name);
    } else {
      let pairedDigest = resultDigest;
      if (!resultName && value.status === 'completed' && !Object.hasOwn(value, 'result_markdown')) {
        pairedDigest = inspect(hostsys, dir, 'RESULT.md', (stat, file) => {
          if (stat.size > MAX_RESULT_MARKDOWN_BYTES) throw Error('Invalid answer.');
          return sha(readFileSync(file));
        });
        if (!pairedDigest) throw Error('Missing delivery text.');
      }
      publishPair(hostsys, dir, name, resultName, temps);
      slot.accepted = digest;
      if (resultName) temps.delete(resultName);
      slot.resultDigest = pairedDigest;
    }
    if (!slot.directorySynced) {
      fsyncSync(dir);
      if (!isProgress) slot.directorySynced = true;
    }
    runs.emitRunEvent(row, {
      call_id: callId, phase: 'end', tool, status: 'ok',
      auth_source: actor ? 'run-token' : 'handoff', delivery_revision: slot.revision || 1, nonce_verified: true,
      ...(isProgress ? { message: progress, target_hint: 'progress.json' } : {
        receipt_sha256: digest, delivery_kind: actor ? 'run' : 'handoff', target_hint: 'DONE.json'
      }),
      elapsed_ms: Math.max(0, Math.round(performance.now() - started))
    });
    if (!isProgress) slot.emitted = true;
    return reply;
  } finally {
    try {
      let cleanupError;
      for (const name of temps.keys()) {
        try { hostsys.unlinkAt(dir, name); } catch (error) {
          if (error.code !== 'ENOENT') cleanupError ??= error;
        }
      }
      if (cleanupError) throw cleanupError;
    } finally {
      try { if (dir !== undefined) closeSync(dir); } finally { runs.leave(row.runId); }
    }
  }
}

// null delegates only ordinary paths to the caller's filesystem implementation.
export async function receive(runs, args, { actor = null, edit = false, callId = actor?.callId,
  started, hostsys, flush } = {}) {
  const raw = args?.path;
  if (typeof raw !== 'string' || !raw) return null;
  const dest = runs.resolvePath(raw);
  if (![raw, dest].some(p => basename(p).toLowerCase() === 'done.json')) return null;
  const parents = [dirname(raw), dirname(dest)].map(p => p.normalize('NFC').toLowerCase());
  const matches = [...runs.runs.values()].filter(row => row.deliverySlot &&
    parents.includes(row.outboxDir.normalize('NFC').toLowerCase()));
  if (!matches.length) {
    // No directory or slot is persisted. Never let an unbound handoff become
    // an ordinary write after restart, including JSON with escaped field names.
    if (runs.hasRestartedRuns && typeof args.content === 'string') {
      let value;
      try { value = JSON.parse(args.content); } catch { /* ordinary non-JSON content */ }
      if (value && Object.hasOwn(value, 'handoff_nonce')) throw Error('Delivery is not active after restart.');
    }
    return null;
  }
  if (edit) throw Error('Managed receipts cannot be edited.');
  if (matches.length !== 1) throw Error('Ambiguous delivery.');
  const [row] = matches;
  if (dest !== join(row.outboxDir, 'DONE.json') || raw !== dest) throw Error('Use the assigned delivery file.');
  if (args.overwrite !== false) throw Error('Delivery requires overwrite=false.');
  if (Object.keys(args).some(key => !['path', 'content', 'overwrite', 'create_dirs'].includes(key)) ||
      (Object.hasOwn(args, 'create_dirs') && typeof args.create_dirs !== 'boolean')) throw Error('Invalid delivery arguments.');
  return commitDelivery(runs, row, { actor, tool: 'fs_write', callId, started, content: args.content, hostsys, flush });
}
