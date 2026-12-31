import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { getPluginRoot } from './constants.mjs';
import { readSubagentRecursionEnv } from './env.mjs';

const nativeRequire = createRequire(import.meta.url);
let peercredAddon = null;

function loadPeercredAddon() {
  if (peercredAddon !== null) return peercredAddon;
  const addonPath = join(getPluginRoot(), 'dist', 'peercred.node');
  if (existsSync(addonPath)) {
    try {
      peercredAddon = nativeRequire(addonPath);
      return peercredAddon;
    } catch {}
  }
  peercredAddon = false;
  return false;
}

export function getKernelPeerCredentials(socket) {
  const fd = socket?._handle?.fd;
  if (!Number.isInteger(fd) || fd < 0) {
    return null;
  }
  const addon = loadPeercredAddon();
  if (!addon || typeof addon.getPeerCredentials !== 'function') {
    return null;
  }
  try {
    return addon.getPeerCredentials(fd);
  } catch {
    return null;
  }
}

function execFileText(bin, args, timeoutMs = 2000) {
  return new Promise((resolveOut, rejectOut) => {
    execFile(
      bin,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' }
      },
      (err, stdout) => {
        if (err) rejectOut(err);
        else resolveOut(stdout || '');
      }
    );
  });
}

async function psProcessInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  try {
    const out = await execFileText('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,uid=,lstart=,args='], 1500);
    const line = out.trim();
    if (!line) return null;
    const m = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
    if (!m) return null;
    return {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      uid: Number(m[3]),
      startTime: m[4].trim(),
      args: m[5].trim()
    };
  } catch {
    return null;
  }
}

function legacyStartTime(startUs) {
  const date = new Date(Math.floor(startUs / 1000));
  const day = date.toDateString().slice(0, 10).replace(/ 0(\d)$/, '  $1');
  return `${day} ${date.toTimeString().slice(0, 8)} ${date.getFullYear()}`;
}

export async function readProcessStartTime(pid) {
  const info = kernelProcessInfo(pid);
  if (Number.isSafeInteger(info?.startUs) && info.startUs > 0) return legacyStartTime(info.startUs);
  return (await psProcessInfo(pid))?.startTime || '';
}

function sameIdentity(initial, current) {
  return current?.pid === initial.pid && current.ppid === initial.ppid && current.uid === initial.uid
    && current.startUs === initial.startUs;
}

function splitArgv(cmd) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote && (quote === "'" || cmd[i - 1] !== '\\')) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const SAFE_NODE_FLAGS = new Set([
  '--no-warnings',
  '--enable-source-maps',
  '--experimental-sqlite'
]);

const FORBIDDEN_CODE_INJECTION_FLAGS = /^-(?:r|e|p|c|m)(?:$|=)|^--(?:require|import|loader|experimental-loader|eval|print|input-type|inspect|inspect-brk|inspect-port|inspect-wait|env-file)(?:$|=)/i;

function extractNodeScriptPath(argv, { allowTestFlags = false } = {}) {
  if (argv.length < 2) return null;
  const exe = basename(argv[0]).toLowerCase();
  if (exe !== 'node') return null;
  const isNodeTestWorker = allowTestFlags && argv.some(t => t === '--test' || t.startsWith('--test-isolation='));
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      return argv[i + 1] || null;
    }
    if (tok.startsWith('-')) {
      // Node 24's built-in `node --test` worker automatically passes `--inspect-port=127.0.0.1:9229`
      // without enabling the inspector; allow only that default value inside test workers.
      if (isNodeTestWorker && tok === '--inspect-port=127.0.0.1:9229') continue;
      if (FORBIDDEN_CODE_INJECTION_FLAGS.test(tok)) return null;
      // Production: strict positive whitelist ONLY (reject any '=' flag or unknown flag!)
      if (SAFE_NODE_FLAGS.has(tok)) continue;
      // Test mode ONLY: allow Node 24's built-in `node --test` worker internal flags (still blocking code-injection flags above)
      if (isNodeTestWorker && tok.startsWith('--')) continue;
      return null;
    }
    return tok;
  }
  return null;
}

function safeRealpath(p) {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function strictRealpath(p) {
  if (typeof p !== 'string' || !p) return null;
  try { return realpathSync(p); } catch { return null; }
}

function psStartTimeMatches(psStartTime, startUs) {
  if (!psStartTime || !Number.isSafeInteger(startUs) || startUs <= 0) return false;
  if (psStartTime === legacyStartTime(startUs)) return true;
  const parsedMs = Date.parse(psStartTime);
  if (!Number.isFinite(parsedMs)) return false;
  const psEpochSec = Math.floor(parsedMs / 1000);
  const kernelEpochSec = Math.floor(startUs / 1_000_000);
  return Math.abs(psEpochSec - kernelEpochSec) <= 1;
}

/**
 * Authenticate an accepted Unix Domain Socket connection strictly from OS kernel credentials
 * (LOCAL_PEERPID + getpeereid). Never trusts client-declared PIDs or proxy flags.
 *
 * Returns { ok, role, pid, startTime } or { ok: false, reason }.
 */
export async function verifyUdsSocketPeer(socket, { allowTestPeers = false, universal = false, blockedGroups = new Set() } = {}) {
  const creds = getKernelPeerCredentials(socket);
  if (!creds || !Number.isInteger(creds.pid) || creds.pid <= 0) {
    return { ok: false, reason: 'Failed to obtain kernel LOCAL_PEERPID credentials for UDS peer.' };
  }

  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (myUid >= 0 && creds.uid !== myUid) {
    return { ok: false, reason: `Kernel peer UID ${creds.uid} does not match daemon UID ${myUid}.` };
  }

  const initial = kernelProcessInfo(creds.pid);
  if (initial?.pid !== creds.pid || initial.uid !== creds.uid || !Number.isSafeInteger(initial.startUs) || initial.startUs <= 0) {
    return { ok: false, reason: 'Kernel peer identity unavailable.' };
  }

  // Anti-recursion & preload defense: reject ANY peer carrying subagent markers or NODE_OPTIONS
  const forbiddenEnvEntry = /^(?:TENSA_SUBAGENT_RUN_ID=|TENSA_SUBAGENT_DEPTH=0*[1-9]|AGY_SUBAGENT_RUN_ID=|AGY_SUBAGENT_DEPTH=0*[1-9]|NODE_OPTIONS=|DYLD_)/;
  const forbidden = /(?:^|\s)(?:TENSA_SUBAGENT_RUN_ID=|TENSA_SUBAGENT_DEPTH=0*[1-9]|AGY_SUBAGENT_RUN_ID=|AGY_SUBAGENT_DEPTH=0*[1-9]|NODE_OPTIONS=|DYLD_)/;
  let argv, marked;
  try {
    const addon = loadPeercredAddon();
    if (typeof addon.processCommand === 'function') {
      const command = addon.processCommand(creds.pid);
      const cmdReal = strictRealpath(command?.execPath);
      const initReal = strictRealpath(initial.path);
      if (!command || !sameIdentity(initial, command) || !Array.isArray(command.argv) || !Array.isArray(command.env)
          || !cmdReal || !initReal || cmdReal !== initReal) {
        return { ok: false, reason: 'Unverified command or changed UDS peer.' };
      }
      argv = command.argv;
      marked = command.env.some(entry => forbiddenEnvEntry.test(entry)) || argv.some(entry => forbidden.test(entry));
    } else {
      const info = await psProcessInfo(creds.pid);
      if (info?.pid !== creds.pid || info.uid !== initial.uid || info.ppid !== initial.ppid
          || !psStartTimeMatches(info.startTime, initial.startUs)) {
        return { ok: false, reason: `Peer PID ${creds.pid} exited or changed during inspection.` };
      }
      argv = splitArgv(info.args);
      const envOut = await execFileText('/bin/ps', ['eww', '-p', String(creds.pid), '-o', 'command='], 1500);
      if (!envOut.trim()) return { ok: false, reason: 'Empty peer environment inspection.' };
      marked = forbidden.test(envOut);
    }
  } catch {
    return { ok: false, reason: `Failed to verify environment of peer PID ${creds.pid}.` };
  }
  if (marked) return { ok: false, reason: `Rejected peer PID ${creds.pid} carrying forbidden subagent/preload env vars.` };

  const pluginRoot = strictRealpath(getPluginRoot());
  if (!pluginRoot) return { ok: false, reason: 'Plugin root could not be resolved.' };
  const mcpBundle = strictRealpath(join(pluginRoot, 'dist', 'mcp-server.mjs'));
  const mcpSrc = strictRealpath(join(pluginRoot, 'src', 'mcp', 'server.mjs'));
  const sidecarBundle = strictRealpath(join(pluginRoot, 'sidecars', 'core', 'main.mjs'));
  const sidecarSrc = strictRealpath(join(pluginRoot, 'src', 'core', 'daemon.mjs'));
  const testsRoot = strictRealpath(join(pluginRoot, 'tests'));

  const scriptRaw = extractNodeScriptPath(argv, { allowTestFlags: allowTestPeers });
  let role = '';
  if (scriptRaw) {
    if (isAbsolute(scriptRaw)) {
      const scriptReal = strictRealpath(scriptRaw);
      if (scriptReal && ((mcpBundle && scriptReal === mcpBundle) || (mcpSrc && scriptReal === mcpSrc))) {
        role = 'mcp';
      } else if (scriptReal && ((sidecarBundle && scriptReal === sidecarBundle) || (sidecarSrc && scriptReal === sidecarSrc))) {
        role = 'sidecar-proxy';
      } else if (scriptReal && scriptReal === strictRealpath(join(pluginRoot, 'bin/tensa.mjs'))) {
        role = 'cli-wait';
      } else if (scriptReal && ['dist/claude-hook.mjs', 'src/cli/claude-hook.mjs']
          .some(entry => scriptReal === strictRealpath(join(pluginRoot, entry)))) {
        role = 'claude-hook';
      } else if (scriptReal && ['dist/codex-hook.mjs', 'src/cli/codex-hook.mjs']
          .some(entry => scriptReal === strictRealpath(join(pluginRoot, entry)))) {
        role = 'codex-hook';
      } else if (allowTestPeers && ((scriptReal && testsRoot && scriptReal.startsWith(testsRoot + '/')) || creds.pid === process.pid)) {
        role = 'test';
      }
    } else if (allowTestPeers) {
      const resolvedRel = strictRealpath(resolve(pluginRoot, scriptRaw));
      if ((resolvedRel && testsRoot && resolvedRel.startsWith(testsRoot + '/')) || creds.pid === process.pid) {
        role = 'test';
      }
    }
  } else if (allowTestPeers && creds.pid === process.pid) {
    role = 'test';
  }

  if (!role) {
    return { ok: false, reason: `Peer PID ${creds.pid} entrypoint is outside the strict positive whitelist.` };
  }

  if (isRestrictedRole(role) && extractNodeScriptPath(argv) !== scriptRaw)
    return { ok: false, reason: 'Unverified restricted entrypoint.' };
  const peer = kernelProcessInfo(creds.pid);
  const peerReal = strictRealpath(peer?.path);
  const selfExecReal = strictRealpath(process.execPath);
  if (!sameIdentity(initial, peer) || peer.path !== initial.path || !peerReal || !selfExecReal || peerReal !== selfExecReal) {
    return { ok: false, reason: 'Unverified Node runtime or changed UDS peer.' };
  }
  const startTime = legacyStartTime(peer.startUs);
  // Isolated test daemons exercise real UDS credentials and entrypoint checks.
  // Their runner may itself be launched from any IDE, including Codex.
  if (allowTestPeers && !isRestrictedRole(role)) return { ok: true, role, hostKind: 'antigravity', ownerKey: '', pid: peer.pid, startTime };
  const verified = verifyHostChain(peer, { role, universal, blockedGroups, daemonPid: process.pid, maxHops: 12 });
  if (!verified.ok) return verified;
  return { ...verified, role, pid: peer.pid, startTime };
}

export function isRestrictedRole(role) {
  return role === 'cli-wait' || role === 'claude-hook' || role === 'codex-hook';
}

export function kernelProcessInfo(pid, checkSignature = false) {
  try { return loadPeercredAddon()?.processInfo(pid, checkSignature) || null; }
  catch { return null; }
}

// The native host signature check returns an empty kind for both shells and
// failed host checks. Trust only OS-protected terminal paths in that case.
const terminalPaths = new Set([
  '/bin/sh', '/bin/bash', '/bin/zsh', '/bin/ksh', '/bin/tcsh', '/bin/csh',
  '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'
]);

// Claude Desktop may place its signed disclaimer helper immediately above
// Node. Verify both running guests and their exact relationship. Never scan
// past an arbitrary wrapper for an unrelated signed ancestor.
export function verifyHostChain(peer, { role, universal = false, blockedGroups = new Set(),
  daemonPid, inspect = kernelProcessInfo, maxHops = 64 } = {}) {
  const restricted = isRestrictedRole(role);
  const limit = Math.min(restricted ? 6 : 64, maxHops);
  const deny = reason => ({ ok: false, reason, ...(restricted && { code: 'peer-denied' }) });
  const seen = new Set();
  let host, helper;
  let terminal = false;
  let current = peer;
  for (let hop = 0; hop <= limit; hop++) {
    if (!current || !current.path || current.pid <= 1 || !current.ppid || seen.has(current.pid)) {
      return deny('Incomplete or cyclic peer ancestry.');
    }
    if (current.pid === daemonPid || blockedGroups.has(current.sid) || blockedGroups.has(current.pgid)
        || /\/(?:Gemini(?:\s+[^/]+)?\.app\/Contents|mac-agent-mcp)\//i.test(current.path)) {
      return deny('Recursive or disallowed peer ancestry.');
    }
    seen.add(current.pid);
    if (restricted) {
      if (!Number.isSafeInteger(current.startUs) || current.startUs <= 0) return deny('Invalid ancestor identity.');
      if (hop === 1 && current.uid !== peer.uid) return deny('Unexpected parent UID.');
      if (hop && !host && current.signatureValid === false) return deny('Unverified ancestor signature.');
      if (hop && !host && !current.hostKind) {
        const login = current.path === '/usr/bin/login' && (current.uid === 0 || current.uid === peer.uid);
        if (!login && (current.uid !== peer.uid || !terminalPaths.has(current.path)))
          return deny('Unverified terminal ancestor.');
        if (!login) terminal = true;
      }
      if (hop && current.hostKind) {
        const kind = current.hostKind === 'claude-desktop' ? 'claude' : current.hostKind;
        if (current.uid !== peer.uid || !['claude', 'codex', 'antigravity', 'agy'].includes(kind))
          return deny('Unverified host.');
        host ??= { ...current, hostKind: kind };
      }
    } else if (hop === 1 && current.hostKind === 'claude-helper') {
      if (!universal || role !== 'mcp' || current.uid !== peer.uid ||
          !Number.isSafeInteger(current.startUs) || !current.path.endsWith('/Claude.app/Contents/Helpers/disclaimer')) {
        return deny('Unverified Claude Desktop helper.');
      }
      helper = current;
    } else if (hop === 1 || (hop === 2 && helper)) {
      if (helper && (current.hostKind !== 'claude-desktop' ||
          current.path !== resolve(helper.path, '../../MacOS/Claude') ||
          current.startUs > helper.startUs)) return deny('Unverified Claude Desktop parent.');
      host = current.hostKind === 'claude-desktop' ? { ...current, hostKind: 'claude' } : current;
      if (!host.hostKind || host.uid !== peer.uid || !Number.isSafeInteger(host.startUs)) return deny('Unverified direct host.');
      if (host.hostKind !== 'antigravity' && (!universal || role !== 'mcp' || !['claude', 'codex', 'agy'].includes(host.hostKind))) {
        return deny('Host not enabled for this peer role.');
      }
    }
    if (current.ppid === 1) {
      if (role === 'codex-hook' && host?.hostKind !== 'codex') return deny('Codex host required.');
      if (role === 'claude-hook' && host?.hostKind !== 'claude') return deny('Claude host required.');
      if (role === 'cli-wait' && !host && terminal) return { ok: true, hostKind: 'terminal', scope: 'terminal', ownerKey: null, allowGlobalWatch: true };
      if (!host) return deny('Missing direct host.');
      return { ok: true, hostKind: host.hostKind,
        ...(role === 'cli-wait' && { scope: 'host', allowGlobalWatch: false }),
        ownerKey: ['antigravity', 'agy'].includes(host.hostKind) ? '' : host.hostKind,
        hostInstance: [host.hostKind, host.pid, host.startUs].join(':') };
    }
    if (hop === limit) break;
    if (seen.has(current.ppid)) return deny('Cyclic peer ancestry.');
    const parent = inspect(current.ppid, (restricted && !host) || hop === 0 || (hop === 1 && !!helper));
    if (parent?.pid !== current.ppid) return deny('Cannot verify peer ancestor.');
    if (Number.isSafeInteger(parent.startUs) && Number.isSafeInteger(current.startUs) && parent.startUs > current.startUs) {
      return deny('Peer ancestor started after child process.');
    }
    current = parent;
  }
  return deny(`Peer ancestry exceeds ${limit} hops.`);
}

// A nested CLI may start the sidecar before its MCP client connects. Reject
// descendants of the current owner even if a launcher removed child markers.
export async function assertIndependentDaemon(discoveryPath) {
  const reject = () => { throw Object.assign(new Error('Refusing to start a daemon inside a subagent.'), { code: 'recursion-guard' }); };
  if (readSubagentRecursionEnv(process.env).isManagedChild) reject();
  let owner;
  try { owner = JSON.parse(readFileSync(discoveryPath, 'utf8')); } catch { return; }
  if (!Number.isInteger(owner?.pid) || owner.pid <= 1) return;
  if (owner.startUs ? owner.startUs !== kernelProcessInfo(owner.pid)?.startUs
    : !owner.startTime || owner.startTime !== await readProcessStartTime(owner.pid)) return;
  let pid = process.ppid;
  for (let hops = 0; pid > 1 && hops < 64; hops++) {
    if (pid === owner.pid) reject();
    const info = kernelProcessInfo(pid);
    if (!info) reject();
    pid = info.ppid;
  }
  if (pid !== 1) reject();
}
