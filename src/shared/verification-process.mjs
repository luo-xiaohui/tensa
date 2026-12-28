import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { kernelProcessInfo } from './peer-auth.mjs';
import { buildSubagentRecursionEnv } from './env.mjs';
import { terminateProcessGroup, isProcessGroupAlive } from './process-group.mjs';
export { terminateProcessGroup, isProcessGroupAlive, observeProcessExit } from './process-group.mjs';

export function captureWorkspaceIdentity(cwd) {
  const realpath = realpathSync.native(cwd);
  const stat = statSync(realpath, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Invalid workspace');
  return { realpath, dev: String(stat.dev), ino: String(stat.ino) };
}

export function verifyWorkspaceIdentity(cwd, expected) {
  try {
    const actual = captureWorkspaceIdentity(cwd);
    return actual.realpath === expected.realpath && actual.dev === String(expected.dev)
      && actual.ino === String(expected.ino);
  } catch { return false; }
}

export function containsPath(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export const TRUSTED_PATH_DIRS = Object.freeze([
  dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'
]);

export function trustedDirectories(dirs = TRUSTED_PATH_DIRS, cwd = process.cwd()) {
  const root = realpathSync.native(cwd);
  const paths = new Set();
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    try {
      const real = realpathSync.native(dir);
      if (!real.includes(':') && !containsPath(root, real) && statSync(real).isDirectory()) paths.add(real);
    } catch { /* optional toolchain */ }
  }
  return [...paths];
}

function executable(path) {
  const real = realpathSync.native(path);
  if (!statSync(real).isFile()) throw new Error('Invalid executable');
  accessSync(real, constants.X_OK);
  return real;
}

export function resolveTrustedExecutable(cmd, trustedPathDirs, effectiveCwd) {
  const root = realpathSync.native(effectiveCwd);
  if (isAbsolute(cmd)) return executable(cmd);
  if (cmd.includes('/')) {
    const real = executable(root + '/' + cmd);
    if (containsPath(root, real)) return real;
  } else {
    for (const dir of trustedDirectories(trustedPathDirs, root)) {
      try {
        const real = executable(join(dir, cmd));
        if (!containsPath(root, real)) return real;
      } catch { /* try the next trusted directory */ }
    }
  }
  throw new Error('Untrusted or missing executable');
}

export function buildVerificationEnv({ isolatedHome, isolatedTmp, trustedPathDirs, effectiveCwd }) {
  const paths = trustedDirectories(trustedPathDirs, effectiveCwd);
  if (!paths.length) throw new Error('No trusted PATH');
  return { PATH: paths.join(':'), HOME: isolatedHome, TMPDIR: isolatedTmp, TEMP: isolatedTmp,
    TMP: isolatedTmp, CI: '1', NO_COLOR: '1', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
    ...buildSubagentRecursionEnv(randomUUID()) };
}

// Source checkouts lack the packaged peercred addon. Darwin proc_bsdinfo
// ends with two uint64 fields, pbi_start_tvsec and pbi_start_tvusec.
const readDarwinStart = `
import ctypes,sys
info=(ctypes.c_uint64*17)()
if ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo(int(sys.argv[1]),3,0,info,136)==136:
    print(info[15]*1000000+info[16])
`;
export function readProcessStartTimeUs(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  let start = kernelProcessInfo(pid)?.startUs;
  if (!start && process.platform === 'darwin') {
    try {
      start = Number(execFileSync('/usr/bin/python3', ['-I', '-S', '-c', readDarwinStart, String(pid)],
        { cwd: '/', env: { PATH: '/usr/bin:/bin' }, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch { return null; }
  }
  return Number.isSafeInteger(start) && start > 0 ? start : null;
}

export async function terminateAndVerifyGroup({
  pid, pgid, procStartTimeUs, graceMs = 300, killWaitMs = 2000, child
}) {
  let escalatedToKill = false;
  const outcome = exited => ({ exited, escalatedToKill, residualUnconfirmed: !exited });
  if (!Number.isInteger(pid) || pid <= 1 || pid !== pgid || pid === process.pid) return outcome(false);
  // A live ChildProcess is owned until reaped. Recovered records require
  // independent kernel identity before signalling a possibly recycled PID.
  const owned = child?.pid === pid;
  function matches(verifiedBeforeTerm = false) {
    if (owned && child.exitCode === null && child.signalCode === null) return true;
    const current = readProcessStartTimeUs(pid);
    return current ? current === procStartTimeUs : owned || verifiedBeforeTerm;
  }
  if (!isProcessGroupAlive(pgid)) return outcome(true);
  if (!matches()) return { ...outcome(false), identityMismatch: true };
  if (await terminateProcessGroup(pgid, { signals: [['SIGTERM', graceMs]] })) return outcome(true);
  // The verified leader can die from TERM while descendants keep its PGID.
  if (!matches(true)) return outcome(false);
  escalatedToKill = true;
  return outcome(await terminateProcessGroup(pgid, { signals: [['SIGKILL', killWaitMs]] }));
}
