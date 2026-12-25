import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const NATIVE_HELPER_NAME = 'gemini-native-driver';
export const DEFAULT_NATIVE_HELPER = resolve(HERE, HERE.endsWith('/sidecars/core') ? '../../dist' : HERE.endsWith('/dist') ? '.' : '../../../dist', NATIVE_HELPER_NAME);
export const NATIVE_SWIFT_SOURCE = join(HERE, `${NATIVE_HELPER_NAME}.swift`);

const sha256File = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const statSig = path => {
  try { const st = statSync(path); return `${st.isFile() ? 'f' : 'x'}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}`; } catch { return '-'; }
};

/** Repo source that the build stamp binds a helper to: `<plugin>/dist/<helper>` -> `<plugin>/src/.../<helper>.swift`. */
export function nativeHelperSourceFor(helperPath) {
  return resolve(dirname(helperPath), '..', 'src', 'backends', 'gemini-desktop', `${NATIVE_HELPER_NAME}.swift`);
}

const verifyCache = new Map();
const warned = new Set();

/**
 * Decides whether a prebuilt native helper may be executed. The build writes
 * `<helper>.stamp.json` = { swiftVersion, flags, sourceSha256, binarySha256 } next to the binary.
 *  - binary missing / not an executable file             -> { ok:false, reason:'missing' }
 *  - source present: stamp missing / source hash differs / binary hash differs -> stale, refused
 *  - stamp records optimizer flags other than -Onone      -> refused ('flags-mismatch')
 *  - source absent (binary-only distribution): stamp present -> binarySha256 must match;
 *    no stamp -> allowed ('unstamped-binary-only').
 * Results are cached on (binary, stamp, source) stat signatures so hot paths do not re-hash.
 */
export function verifyNativeHelper(helperPath, { sourcePath = nativeHelperSourceFor(helperPath), stampPath = `${helperPath}.stamp.json` } = {}) {
  const key = `${helperPath}\0${sourcePath}\0${stampPath}`;
  const sig = [statSig(helperPath), statSig(stampPath), statSig(sourcePath)].join('|');
  const hit = verifyCache.get(key);
  if (hit && hit.sig === sig) return hit.result;
  const result = computeVerdict(helperPath, sourcePath, stampPath);
  verifyCache.set(key, { sig, result });
  if (!result.ok && result.reason !== 'missing' && !warned.has(key + sig)) {
    warned.add(key + sig);
    console.warn(`[tensa] Refusing native helper ${helperPath} (${result.reason}); using cua-driver. Rebuild with swiftc (npm run build).`);
  }
  return result;
}

function computeVerdict(helperPath, sourcePath, stampPath) {
  try {
    const st = statSync(helperPath);
    if (!st.isFile() || !(st.mode & 0o111)) return { ok: false, reason: 'missing' };
  } catch {
    return { ok: false, reason: 'missing' };
  }
  let stamp = null;
  let stampError = null;
  try {
    const value = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) stamp = value;
    else stampError = 'invalid-stamp';
  } catch (err) {
    stampError = err?.code === 'ENOENT' ? 'missing' : 'invalid-stamp';
  }
  let hasSource = false;
  try { hasSource = statSync(sourcePath).isFile(); } catch {}
  if (stampError === 'invalid-stamp') return { ok: false, reason: 'invalid-stamp' };
  // -Onone is a product red line: any stamped build must explicitly record ['-Onone'].
  if (stamp && (!Array.isArray(stamp.flags) || stamp.flags.length !== 1 || stamp.flags[0] !== '-Onone')) {
    return { ok: false, reason: 'flags-mismatch' };
  }
  try {
    if (hasSource) {
      if (!stamp) return { ok: false, reason: 'stamp-missing' };
      if (stamp.sourceSha256 !== sha256File(sourcePath)) return { ok: false, reason: 'source-mismatch' };
      if (stamp.binarySha256 !== sha256File(helperPath)) return { ok: false, reason: 'binary-mismatch' };
      return { ok: true, reason: 'stamp-verified' };
    }
    if (!stamp) return { ok: true, reason: 'unstamped-binary-only' };
    if (stamp.binarySha256 !== sha256File(helperPath)) return { ok: false, reason: 'binary-mismatch' };
    return { ok: true, reason: 'binary-verified' };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

export function abortError(msg) {
  return Object.assign(new Error(msg), { code: 'ABORT_ERR' });
}

/**
 * Verifies a real native helper binary on disk before execution (never spawns `codesign`).
 * Throws `native-helper-failed` when missing/non-executable, or `native-helper-untrusted`
 * when the stamp/source/binary/flags checks fail.
 */
export function assertVerifiedNativeHelper(helperPath, { command = 'run' } = {}) {
  const verdict = verifyNativeHelper(helperPath);
  if (!verdict.ok) {
    throw Object.assign(
      new Error(`native helper ${command} refused: ${verdict.reason}`),
      { code: verdict.reason === 'missing' ? 'native-helper-failed' : 'native-helper-untrusted', reason: verdict.reason }
    );
  }
  return verdict;
}

/** Default helper runner: JSON on stdin, last JSON line on stdout. */
export function execHelper(helperPath, command, args = {}, { timeoutMs = 20_000, signal = null } = {}) {
  if (signal?.aborted) return Promise.reject(abortError('Cancelled before native helper call'));
  // Every real helper binary is verified against its build stamp before execution (stale/tampered builds are refused).
  try {
    assertVerifiedNativeHelper(helperPath, { command });
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolveRun, rejectRun) => {
    const child = execFile(helperPath, [command], {
      timeout: timeoutMs, killSignal: command === 'probe' ? 'SIGKILL' : 'SIGTERM',
      maxBuffer: 16 * 1024 * 1024, signal: signal || undefined
    },
      (err, stdout) => {
        if (signal?.aborted) return rejectRun(abortError('Cancelled native helper read'));
        const last = String(stdout || '').trim().split('\n').filter(Boolean).at(-1);
        let parsed = null;
        try { parsed = last ? JSON.parse(last) : null; } catch {}
        if (parsed && typeof parsed === 'object') return resolveRun(parsed);
        // Never echo prompt text; report only the failure class.
        rejectRun(Object.assign(new Error(`native helper ${command} failed: ${err?.code || err?.signal || 'no output'}`),
          { code: err?.name === 'AbortError' ? 'ABORT_ERR' : 'native-helper-failed', timedOut: err?.killed === true && Boolean(err.signal) }));
      });
    // A helper that dies before reading stdin raises EPIPE on the pipe; the callback reports it.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(args));
  });
}
