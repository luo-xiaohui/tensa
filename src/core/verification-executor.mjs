import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERIFICATION_LIMITS as limits } from '../shared/verification-contract.mjs';
import { within } from '../shared/process-group.mjs';
import { createVerificationOutputCollector } from '../shared/verification-output.mjs';
import { buildVerificationEnv, captureWorkspaceIdentity, resolveTrustedExecutable,
  terminateAndVerifyGroup, verifyWorkspaceIdentity } from '../shared/verification-process.mjs';
import { buildSeatbeltProfile, probeSeatbeltSandbox, SANDBOX_EXEC } from './verification-seatbelt.mjs';
import { launchVerificationGate } from './verification-launcher.mjs';

let probed = false;
const denied = (errorCode = 'verify-permission-denied') => ({ status: 'permission_denied', errorCode });
const mismatch = () => denied('verify-workspace-mismatch');
const failed = (errorCode = 'verify-failed') => ({ status: 'failed', errorCode });
const timedOut = () => ({ status: 'timed_out', errorCode: 'verify-timeout' });
const cancelled = () => ({ status: 'cancelled', errorCode: 'verify-cancelled' });

async function executeGate(options, launch, deadline) {
  const { signal, onPrepared, onCommandStarted, index, cwd, graceMs, killWaitMs } = options;
  const { workspace, profile } = launch;
  const gate = launchVerificationGate(launch);
  const { child } = gate;
  const { promise: terminal, resolve } = Promise.withResolvers();
  let winner, identity, released = false;
  function win(value) {
    if (winner) return;
    winner = value;
    resolve(value);
  }
  function check() {
    if (signal?.aborted) win(cancelled());
    if (performance.now() >= deadline) win(timedOut());
    if (!winner && !verifyWorkspaceIdentity(cwd, workspace)) win(mismatch());
    return !winner;
  }
  const abort = () => win(cancelled());
  const timer = setTimeout(() => win(timedOut()), Math.max(0, deadline - performance.now()));
  signal?.addEventListener('abort', abort, { once: true });
  const gateError = () => profile ? denied('sandbox-unavailable') : failed();
  child.once('error', () => win(gateError()));
  child.once('exit', (exitCode, exitSignal) => {
    if (!released) return win(gateError());
    win({ ...(exitCode === 0 ? { status: 'passed', errorCode: null } : failed()), exitCode, exitSignal });
  });
  // Observe close immediately, but start the drain budget only after group cleanup.
  const closed = new Promise(resolveClose => child.once('close', () => resolveClose(true)));
  const output = createVerificationOutputCollector();
  for (const pipe of ['stdout', 'stderr']) {
    const stream = child[pipe];
    stream?.on('data', data => output.push(data, pipe));
    stream?.on('error', () => win(failed()));
  }
  async function prepare() {
    identity = await gate.ready;
    if (!check()) return;
    try {
      await onPrepared?.(index, { ...identity });
      if (!check()) return;
      await onCommandStarted?.(index, { ...identity });
    } catch { return win(failed('verify-persistence-failed')); }
    if (!check()) return;
    try {
      const decision = await options.authorize?.(index);
      if (decision === false || decision?.ok === false) return win(denied(decision?.errorCode || undefined));
    } catch { return win(denied()); }
    if (!check()) return;
    // A relative executable may have been replaced with an external
    // symlink during persistence. Recheck the canonical path at release.
    try {
      if (realpathSync.native(launch.argv[0]) !== launch.argv[0]) return win(mismatch());
    } catch { return win(mismatch()); }
    gate.release();
    released = true;
  }
  prepare().catch(() => win(gateError()));
  const result = await terminal;
  clearTimeout(timer);
  signal?.removeEventListener('abort', abort);
  const cleanup = child.pid ? await terminateAndVerifyGroup({
    pid: child.pid, pgid: child.pid, procStartTimeUs: identity?.procStartTimeUs, child, graceMs, killWaitMs
  }) : { exited: true, residualUnconfirmed: false, escalatedToKill: false };
  const drained = await within(closed, cleanup.residualUnconfirmed ? 500 : 1500);
  if (cleanup.residualUnconfirmed) child.unref();
  for (const stream of child.stdio) {
    stream?.removeAllListeners('data');
    stream?.destroy();
  }
  return { ...result, ...cleanup, output: output.finalize(),
    incomplete: cleanup.residualUnconfirmed || !drained };
}

export async function executeVerificationCommand(options) {
  const { command = options, permission, signal, cwd, expectedWorkspaceIdentity, trustedPathDirs,
    sandboxExecBin = SANDBOX_EXEC } = options;
  const index = options.index ?? command.index ?? 0;
  const timeout = options.timeoutMs ?? command.timeoutMs ?? limits.defaultTimeoutMs;
  const start = performance.now(), deadline = start + timeout;
  const sandbox = permission === 'workspace-exec';
  const executionMode = sandbox ? 'seatbelt' : permission === 'full-access' ? permission : null;
  let root;
  async function run() {
    if (!executionMode) return denied();
    if (signal?.aborted) return cancelled();
    if (!Number.isFinite(timeout) || timeout <= 0) return timedOut();
    let workspace;
    try { workspace = expectedWorkspaceIdentity ?? captureWorkspaceIdentity(cwd); }
    catch { return mismatch(); }
    if (!verifyWorkspaceIdentity(cwd, workspace)) return mismatch();
    const effectiveCwd = workspace.realpath;
    if (sandbox && (!probed || sandboxExecBin !== SANDBOX_EXEC)) {
      const probe = probeSeatbeltSandbox({ sandboxExecBin });
      if (!probe.ok || sandboxExecBin !== SANDBOX_EXEC) return denied('sandbox-unavailable');
      probed = true;
    }
    const [cmd, ...args] = command.argv;
    const bin = resolveTrustedExecutable(cmd, trustedPathDirs, effectiveCwd);
    root = mkdtempSync(join(realpathSync.native(tmpdir()), 'tensa-verify-'));
    const isolatedHome = join(root, 'home'), isolatedTmp = join(root, 'tmp');
    mkdirSync(isolatedHome);
    mkdirSync(isolatedTmp);
    const env = buildVerificationEnv({ isolatedHome, isolatedTmp, trustedPathDirs, effectiveCwd });
    let profile;
    if (sandbox) {
      try { profile = buildSeatbeltProfile({ effectiveCwd, isolatedTmpDir: root }); }
      catch { return denied('sandbox-unavailable'); }
    }
    if (!verifyWorkspaceIdentity(cwd, workspace)) return mismatch();
    if (performance.now() >= deadline) return timedOut();
    return executeGate({ ...options, index }, { argv: [bin, ...args], cwd: effectiveCwd, env, workspace, profile }, deadline);
  }
  let result;
  try { result = await run(); }
  catch { result = failed(); }
  finally {
    if (root) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 2 }); }
      catch { result = { ...result, incomplete: true, cleanupFailed: true }; }
    }
  }
  return { index, executionMode, durationMs: Math.round(performance.now() - start), ...result };
}
