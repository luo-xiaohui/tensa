// Process-group and session lifecycle helpers backed by native hostsys (zero /bin/ps calls).

import { loadHostsys } from './hostsys.mjs';

const DEFAULT_GRACE_MS = 500;
const POLL_INTERVAL_MS = 25;
const WAIT_EXIT_MS = 3000;

export function nowUs() {
  // Subtract 500ms tolerance so wall-clock quantization between Date.now() and
  // pbi_start_tvsec/tvusec never excludes a process spawned immediately after.
  return Math.max(0, Math.floor(Date.now() * 1000) - 500_000);
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// nowUs() is a lower bound. Pin the kernel birth time synchronously while
// the just-spawned child has not yet been reaped by Node.
export function resolveSpawnStartUs(sys, pid, lowerBound) {
  if (!Number.isInteger(pid)) return null;
  try {
    const info = sys?.processInfo?.(pid);
    if (info?.sid === pid && Number.isSafeInteger(info.startUs) && info.startUs >= lowerBound) return info.startUs;
  } catch {
    // A short-lived command can exit before inspection.
  }
  return null;
}

export function pinSpawnStart(sys, meta) {
  const child = meta.child;
  if (meta.startUs == null && child?.pid === meta.pid && child.exitCode == null && child.signalCode == null) {
    meta.startUs = resolveSpawnStartUs(sys, meta.pid, meta.startLowerBoundUs);
  }
  return meta.startUs;
}

export function sessionOptions(sys, meta) {
  return { hostsys: sys, startUs: pinSpawnStart(sys, meta), startLowerBoundUs: meta.startLowerBoundUs,
    trackedEscaped: meta.escaped, child: meta.child };
}

function matchesLeader(info, pid, startUs) {
  return info?.sid === pid && (startUs === 0 ? info.startUs > 0 : info.startUs === startUs);
}

export function sendPgid(pgid, sig, { startUs = 0, hostsys = undefined } = {}) {
  const sys = hostsys !== undefined ? hostsys : loadHostsys();
  try {
    process.kill(-pgid, sig);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    if (err.code === 'EPERM' && process.platform === 'darwin' && sys) {
      // Darwin can return EPERM for a process group whose only remaining member is an unreaped zombie.
      const res = sys.sessionMembers(pgid, startUs);
      if (res && res.state === 'empty') {
        return false;
      }
    }
    throw err;
  }
}

// An SID alone cannot authorize signalling after leader exit or PID reuse.
export function observeSession(sys, pid, startUs, startLowerBoundUs = 0) {
  const unknown = { state: 'unknown', members: [], verified: false };
  try {
    const { state, members } = sys.sessionMembers(pid, startUs ?? startLowerBoundUs);
    if (!Array.isArray(members)) return unknown;
    const current = sys.processInfo(pid);
    if (state === 'empty' && !members.length && current == null) {
      return { state, members, verified: false };
    }
    const verified = startUs != null && matchesLeader(current, pid, startUs) &&
      members.some(m => m.pid === pid && matchesLeader(m, pid, startUs));
    const complete = verified && state === 'alive' &&
      members.every(m => m.sid === pid && Number.isSafeInteger(m.startUs) && m.startUs >= startUs &&
        Number.isInteger(m.pid) && m.pid > 1 && Number.isInteger(m.pgid) && m.pgid > 1);
    return { state: complete ? 'alive' : 'unknown', members, verified };
  } catch {
    return unknown;
  }
}

export function inspectSession(leaderPid, { startUs = 0, startLowerBoundUs, hostsys = undefined, trackedEscaped = null } = {}) {
  const sys = hostsys !== undefined ? hostsys : loadHostsys();
  if (!Number.isInteger(leaderPid) || leaderPid <= 1) {
    return { state: 'empty', members: [], escaped: [], pgids: [] };
  }

  if (sys) {
    let { state, members, verified } = observeSession(sys, leaderPid, startUs, startLowerBoundUs);
    const pgidSet = new Set();
    if (verified) {
      for (const member of members) {
        if (member.sid === leaderPid && member.startUs >= startUs &&
            Number.isInteger(member.pgid) && member.pgid > 1 && member.pgid !== leaderPid) {
          pgidSet.add(member.pgid);
        }
      }
      // Signal the leader last so it can still be verified for the other groups.
      pgidSet.add(leaderPid);
    }

    trackedEscaped ??= new Map();
    if (verified && typeof sys.descendantPids === 'function') {
      try {
        const descendants = sys.descendantPids(leaderPid);
        if (!Array.isArray(descendants) || descendants.length >= 4096) state = 'unknown';
        else {
          for (const desc of descendants) {
            if (desc && Number.isInteger(desc.pid) && desc.pid > 1 && desc.sid !== leaderPid && desc.startUs >= startUs) {
              trackedEscaped.set(desc.pid, desc);
            }
          }
        }
      } catch {
        state = 'unknown';
      }
    }

    const escaped = [];
    if (trackedEscaped instanceof Map) {
      for (const [pid, info] of trackedEscaped.entries()) {
        let live;
        try { live = sys.processInfo(pid); } catch { state = 'unknown'; continue; }
        if (live && live.startUs === info.startUs) {
          escaped.push(info);
        } else {
          trackedEscaped.delete(pid);
        }
      }
    }

    return {
      state,
      members,
      escaped,
      pgids: [...pgidSet]
    };
  }

  // Non-darwin / no-hostsys fallback without spawning /bin/ps.
  try {
    process.kill(-leaderPid, 0);
    return { state: 'alive', members: [], escaped: [], pgids: [leaderPid] };
  } catch (err) {
    if (err.code === 'ESRCH') {
      return { state: 'empty', members: [], escaped: [], pgids: [] };
    }
    return { state: 'alive', members: [], escaped: [], pgids: [leaderPid] };
  }
}

export function groupHasLivingMembers(leaderPid, opts = {}) {
  const info = inspectSession(leaderPid, opts);
  if (info.state === 'alive' || info.state === 'unknown') return true;
  return info.escaped.length > 0;
}

export function signalSession(leaderPid, sig, { startUs = 0, startLowerBoundUs, hostsys = undefined, trackedEscaped = null } = {}) {
  const sys = hostsys !== undefined ? hostsys : loadHostsys();
  const info = inspectSession(leaderPid, { startUs, startLowerBoundUs, hostsys: sys, trackedEscaped });
  let signalled = false;

  for (const pgid of info.pgids) {
    try {
      if (sys && !matchesLeader(sys.processInfo?.(leaderPid), leaderPid, startUs)) break;
      if (sendPgid(pgid, sig, { startUs, hostsys: sys })) {
        signalled = true;
      }
    } catch {
      // Continue signalling remaining groups.
    }
  }

  for (const esc of info.escaped) {
    try {
      // An escaped PID's identity does not establish ownership of its group.
      if (sys?.processInfo?.(esc.pid)?.startUs !== esc.startUs) continue;
      process.kill(esc.pid, sig);
      signalled = true;
    } catch {
      // Ignore already-exited escaped process.
    }
  }

  return signalled;
}

function waitChildExit(child, timeoutMs = WAIT_EXIT_MS) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off('exit', finish);
      child.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once('exit', finish);
    child.once('close', finish);
  });
}

export async function terminateSession(
  leaderPid,
  { startUs = 0, startLowerBoundUs, graceMs = DEFAULT_GRACE_MS, hostsys = undefined, trackedEscaped = null, child = null } = {}
) {
  const sys = hostsys !== undefined ? hostsys : loadHostsys();
  if (Number.isInteger(leaderPid) && leaderPid > 0) {
    const options = { startUs, startLowerBoundUs, hostsys: sys, trackedEscaped };
    const send = sig => {
      const sent = signalSession(leaderPid, sig, options);
      // A live ChildProcess is still safe to signal directly if inspection failed.
      if (!sent && child?.pid === leaderPid && child.exitCode == null && child.signalCode == null) {
        try { return child.kill(sig); } catch { return false; }
      }
      return sent;
    };
    if (send('SIGTERM') || groupHasLivingMembers(leaderPid, options)) {
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && groupHasLivingMembers(leaderPid, options)) {
        await sleepMs(POLL_INTERVAL_MS);
      }
      if (groupHasLivingMembers(leaderPid, options)) send('SIGKILL');
    }
  }
  if (child) {
    await waitChildExit(child, WAIT_EXIT_MS);
    return child.exitCode !== null ? child.exitCode : (child.signalCode ? -1 : null);
  }
  return null;
}
