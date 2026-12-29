import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getDataPaths } from '../shared/constants.mjs';
import {
  authorizeHostTool, buildProtectedPathRules, toolsForProfile, HOST_META_AUDIT_KEY, validateAllowedToolsList
} from '../shared/host-contract.mjs';
import { observeSession, pinSpawnStart } from './process-group.mjs';
import { loadHostsys } from './hostsys.mjs';
import { AuditLog } from './audit-log.mjs';
import { Sessions } from './sessions.mjs';
import { bindDelivery, openOutbox, receive } from './receipt.mjs';
import { deliver } from './delivery.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const programs = new Set(('git npm pnpm yarn bun cargo docker kubectl brew go swift xcodebuild launchctl ' +
  'gh uv pip pip3 make codex claude agy cua-driver').split(' '));
const wrappers = new Set(['env', 'sudo', 'command', 'builtin', 'nohup', 'time']);
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MANDATORY_ATTRIBUTION_EXEC_TOOLS = new Set(['run_shell', 'job_start', 'mac_applescript', 'mac_open']);
const within = (path, root) => path === root || path.startsWith(root === '/' ? '/' : root + '/');
const clip = (s, n) => Array.from(s).slice(0, n).join('');

export function isToolError(name, data) {
  if (data?.timed_out || data?.cancelled || data?.error || data?.isError) return true;
  const code = data?.exit_code;
  return code != null && code !== 0 && !(name === 'fs_search' && code === 1);
}

function taskPath(row) {
  try { return row.outboxDir && canonical(join(dirname(row.outboxDir), 'TASK.md')); }
  catch { return null; }
}

function canonical(path) {
  let parent = path;
  const tail = [];
  for (;;) {
    try { return join(realpathSync.native(parent), ...tail.reverse()); } catch (error) {
      if (error.code !== 'ENOENT' || parent === dirname(parent)) throw error;
      tail.push(basename(parent));
      parent = dirname(parent);
    }
  }
}

function expand(path, home) {
  if (path === '~') return home ?? homedir();
  if (path.startsWith('~/')) return resolve(home ?? homedir(), path.slice(2));
  return resolve(home ?? process.cwd(), path);
}

// Tokenize only for telemetry. No expansion, command execution or comment stripping.
function shellWords(text, punctuation = false) {
  const words = [];
  let word = '', quote = '', pending = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (!quote && (/\s/.test(c) || (punctuation && /[();<>|&]/.test(c)))) {
      if (pending) words.push(word);
      word = '';
      pending = false;
      continue;
    }
    pending = true;
    if (c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (c === '\\' && quote !== "'") {
      if (++i === text.length) throw Error('Incomplete shell escape');
      if (quote && !['"', '\\'].includes(text[i])) word += '\\';
      word += text[i];
    } else word += c;
  }
  if (quote) throw Error('Incomplete quote');
  if (pending) words.push(word);
  return words;
}

export function sanitizeShellCommandHint(command) {
  if (typeof command !== 'string' || !command.trim()) return '<shell>';
  let words;
  try { words = shellWords(command); } catch { words = command.trim().split(/\s+/); }
  let i = 0;
  while (assignment.test(words[i])) i++;
  if (i === words.length) return '<env>';
  let raw = words[i];
  if (wrappers.has(raw) && i + 1 < words.length) {
    i++;
    while (i < words.length && (words[i].startsWith('-') || assignment.test(words[i]))) i++;
    raw = words[i] ?? raw;
  }
  const prog = basename(raw).trim();
  if (!/^[\w.+-]{1,40}$/.test(prog)) return '<shell>';
  const next = words[i + 1];
  return programs.has(prog) && next && /^[a-z][a-z0-9_-]{0,23}$/.test(next) ? prog + ' ' + next : prog;
}

export function buildTargetHint(tool, args, { cwd, outboxDir, home, secretsPaths = [], redacted } = {}) {
  if (redacted) return '<redacted>';
  if (!args || typeof args !== 'object') return '';
  if (tool.startsWith('fs_')) {
    if (typeof args.path !== 'string' || !args.path.trim()) return '';
    try {
      const raw = expand(args.path, home);
      const path = canonical(raw);
      if (secretsPaths.some(p => within(raw, p) || within(path, p) || within(path, canonical(p)))) return '<redacted>';
      if (outboxDir && path === taskPath({ outboxDir })) return 'TASK.md';
      const root = cwd && canonical(cwd);
      return clip(root && within(path, root) ? relative(root, path) || '.' : path, 200);
    } catch { return '<redacted>'; }
  }
  if (tool === 'run_shell' || tool === 'job_start') return sanitizeShellCommandHint(args.command);
  if (tool === 'job_status' || tool === 'job_kill') return typeof args.job_id === 'string' ? clip(args.job_id, 40) : '';
  if (tool === 'mac_clipboard') return ['get', 'set'].includes(args.action) ? args.action : '';
  if (tool === 'mac_notify') return typeof args.title === 'string' ? clip(args.title, 40) : 'Mac Agent';
  if (tool === 'mac_applescript') return args.language === 'JavaScript' ? args.language : 'AppleScript';
  if (tool === 'mac_open') {
    if (typeof args.app === 'string' && args.app.trim()) return clip(basename(args.app.trim()), 60);
    if (typeof args.target === 'string' && args.target.trim()) {
      const scheme = args.target.match(/^[a-z][a-z0-9+.-]*:/i);
      return scheme ? scheme[0] + '//' : clip(basename(args.target.trim()), 60);
    }
  }
  return '';
}

function telemetryPaths(tool, args, home) {
  if (!args || typeof args !== 'object' || Object.hasOwn(args, '_run_token')) return [];
  const paths = [];
  try {
    if (tool.startsWith('fs_')) {
      for (const key of ['path', 'paths', 'src', 'dst', 'cwd']) {
        const value = args[key];
        if (paths.length >= 64) break;
        if (Array.isArray(value)) paths.push(...value.slice(0, 64 - paths.length));
        else paths.push(value);
      }
    } else if (tool === 'run_shell' || tool === 'job_start') {
      if ('cwd' in args) paths.push(args.cwd);
      else if (typeof args.command === 'string') {
        for (let word of shellWords(args.command.slice(0, 8192), true)) {
          if (word.startsWith('-') || assignment.test(word)) word = word.split('=').slice(1).join('=');
          if (word.startsWith('/') || word.startsWith('~/')) paths.push(word);
          if (paths.length === 64) break;
        }
      }
    }
    return paths.filter(p => typeof p === 'string' && p).map(p => canonical(expand(p, home)));
  } catch { return []; }
}

function bestMatch(row, path, tool, args) {
  let best;
  const match = (root, isAnchor, bonus = 0) => {
    if (!root || !within(path, root)) return;
    const depth = (root === '/' ? 1 : root.split('/').length) + bonus;
    if (!best || depth > best.depth || (depth === best.depth && isAnchor)) best = { row, depth, isAnchor };
  };
  match(row.cwd, false);
  if (tool.startsWith('fs_') || 'cwd' in args) match(row.outboxDir, true);
  if (tool === 'fs_read' && path === taskPath(row)) match(path, true, 1);
  return best;
}

function ttlMs(ttl = 1800) {
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > 86400) throw Error('ttl_sec must be between 30 and 86400.');
  return ttl * 1000;
}

function writeSnapshot(path, runs) {
  const rows = Array.from(runs.values(), r => ({
    run_id: r.runId, generation: r.generation, token_hash: r.tokenHash, status: r.status, created_at: r.createdAt,
    expires_at: r.expiresAt, revoked_at: r.revokedAt, processes: [...r.processes.values()]
  }));
  const tmp = path + '.' + randomUUID();
  const { O_NOFOLLOW, O_WRONLY, O_CREAT, O_EXCL } = constants;
  const fd = openSync(tmp, O_NOFOLLOW | O_WRONLY | O_CREAT | O_EXCL, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify({ v: 1, runs: rows }) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

function newRow(runId) {
  return {
    runId, generation: randomUUID(), epoch: 0, revokedController: new AbortController(),
    revokedAt: null, inFlight: 0, telemetryInFlight: 0, waiters: new Set(), processes: new Map(),
    deliverySlot: null, deliveryRevision: 1, nonces: new Set(), runSecret: null, subscribers: new Set()
  };
}

function archiveFiles(h, fd, turn, archive, round) {
  if (!archive) return;
  if (round !== undefined && (!Number.isSafeInteger(round) || round < 1)) throw Error('Invalid archive round.');
  const key = round === undefined ? turn : turn + '-' + round;
  const pairs = [
    ['DONE.json', archive.done ?? archive['DONE.json'] ?? 'DONE-prev-' + key + '.json'],
    ['RESULT.md', archive.result ?? archive['RESULT.md'] ?? 'RESULT-prev-' + key + '.md']
  ];
  for (const [, newName] of pairs) {
    if (typeof newName !== 'string' || !newName || basename(newName) !== newName ||
        /^(done\.json|result\.md|progress\.json)$/i.test(newName)) throw Error('Invalid archive name.');
  }
  return moveDeliveryFiles(h, fd, pairs, true);
}

function moveDeliveryFiles(h, fd, pairs, allowMissing) {
  const moved = [];
  try {
    for (const [oldName, newName] of pairs) {
      try {
        h.renameAtExcl(fd, oldName, fd, newName);
        moved.push([oldName, newName]);
      } catch (error) {
        if (!allowMissing || error.code !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    for (const [oldName, newName] of moved.reverse()) h.renameAtExcl(fd, newName, fd, oldName);
    throw error;
  }
  return moved;
}

function identity(proc) {
  const pid = proc?.leaderPid ?? proc?.pid;
  const startUs = proc?.spawnStartUs ?? proc?.startUs;
  const pgid = proc?.pgid ?? pid;
  const sid = proc?.sid ?? pid;
  const pending = startUs === null && pid === sid;
  const time = pending ? proc.startLowerBoundUs : startUs;
  if (![pid, pgid, sid].every(n => Number.isSafeInteger(n) && n > 1 && n <= 0x7fffffff) ||
      !Number.isSafeInteger(time) || time <= 0 ||
      pid === process.pid || sid === process.pid) throw Error('Invalid process identity.');
  return { pid, pgid, sid, startUs, ...(pending && { startLowerBoundUs: time }) };
}

// Only the live child handle can upgrade a lower bound, never a restart.
const pendingSpawns = new WeakMap();
const processKey = p => p.pid + ':' + (p.startUs ?? 'pending-' + p.startLowerBoundUs);
function rememberSpawn(map, h, proc) {
  if (proc.child && proc.startLowerBoundUs != null) pinSpawnStart(h, proc);
  const p = remember(map, proc);
  if (p.startUs === null && proc.child) pendingSpawns.set(p, proc);
  if (proc.startLowerBoundUs != null && p.startUs !== null) {
    map.delete(processKey({ pid: p.pid, startUs: null, startLowerBoundUs: proc.startLowerBoundUs }));
  }
  return p;
}

function remember(map, proc) {
  const p = identity(proc);
  map.set(processKey(p), p);
  return p;
}

// A persisted leader owns a session only for its original lifetime. A sampled
// non-leader owns only its exact PID/start pair, never an unrelated session.
function scan(h, processes) {
  const alive = new Map();
  const sessions = new Set();
  let unknown = false;
  for (const root of processes.values()) {
    try {
      if (root.pid !== root.sid) {
        const current = h.processInfo(root.pid);
        if (current?.startUs === root.startUs) remember(alive, current);
        continue;
      }
      const { state, members, verified } = observeSession(h, root.pid, root.startUs, root.startLowerBoundUs);
      if (state === 'unknown') unknown = true;
      if (!verified) continue;
      sessions.add(root.sid);
      for (const member of members) {
        if (member.sid !== root.sid || member.startUs < root.startUs) {
          unknown = true;
          continue;
        }
        remember(alive, member);
      }
    } catch { unknown = true; }
  }
  return { alive, sessions, unknown };
}

function sample(h, processes) {
  const before = processes.size;
  const observed = new Map();
  let changed = false;
  let unknown = false;
  for (const root of [...processes.values()]) {
    try {
      if (root.pid !== root.sid) {
        // A sampled non-leader is tracked by its own birth time across setsid().
        if (h.processInfo(root.pid)?.startUs !== root.startUs) {
          processes.delete(processKey(root));
          changed = true;
        }
        continue;
      }
      const pending = pendingSpawns.get(root);
      if (pending && pinSpawnStart(h, pending) != null) {
        processes.delete(processKey(root));
        root.startUs = pending.startUs;
        delete root.startLowerBoundUs;
        pendingSpawns.delete(root);
        processes.set(processKey(root), root);
        changed = true;
      }
      const { state, verified } = observeSession(h, root.pid, root.startUs, root.startLowerBoundUs);
      if (state === 'empty') {
        processes.delete(processKey(root));
        changed = true;
        continue;
      }
      if (state === 'unknown') unknown = true;
      if (!verified) continue;
      const children = h.descendantPids(root.pid);
      if (!Array.isArray(children) || children.length >= 4096) unknown = true;
      for (const child of children) {
        if (child.startUs >= root.startUs) {
          const p = remember(processes, child);
          observed.set(processKey(p), p);
        } else unknown = true;
      }
    } catch { unknown = true; }
  }
  return { changed: changed || processes.size !== before, unknown, observed };
}

function signalMembers(kill, { alive, sessions }, signal) {
  const targets = new Set();
  for (const p of alive.values()) targets.add(sessions.has(p.sid) ? -p.pgid : p.pid);
  let failed = false;
  for (const target of targets) {
    try { kill(target, signal); } catch (error) {
      if (error.code !== 'ESRCH') failed = true;
    }
  }
  return failed;
}

function waitForCalls(row) {
  if (!row.inFlight) return;
  return new Promise(done => {
    const finish = () => {
      clearTimeout(timer);
      row.waiters.delete(finish);
      done();
    };
    const timer = setTimeout(finish, 500);
    row.waiters.add(finish);
  });
}

function snapshot(row, foreground, jobStore, h) {
  const foregroundPids = new Set(), jobIds = new Set();
  let unknown = false;
  function capture(proc) {
    const p = rememberSpawn(row.processes, h, proc);
    for (const child of proc.escaped?.values() ?? []) remember(row.processes, child);
    return p.pid;
  }
  try {
    for (const item of foreground?.snapshotAndMarkCancelled(row.runId) ?? []) {
      try { foregroundPids.add(capture(item)); } catch { unknown = true; }
    }
  } catch { unknown = true; }
  try {
    for (const item of jobStore?.snapshotActive(row.runId) ?? []) {
      const [id, proc] = Array.isArray(item) ? item : [item.jobId ?? item.job_id, item];
      try {
        const pid = capture(proc);
        jobIds.add(id ?? pid);
      } catch { unknown = true; }
    }
  } catch { unknown = true; }
  return { foregroundPids, jobIds, unknown, initial: row.inFlight };
}

function eventCopy(row, input) {
  const sensitive = text => (row.runSecret && text.includes(row.runSecret)) ||
    [...row.nonces].some(nonce => text.includes(nonce));
  const safeText = text => sensitive(text) || /_run_token|handoff_nonce/.test(text) ||
    text.match(/[A-Za-z0-9_-]{43}/g)?.some(value => hash(value) === row.tokenHash)
    ? '<redacted>' : text;
  const event = { at: new Date().toISOString(), run_id: row.runId, call_id: input.call_id || randomUUID() };
  for (const key of ['tool', 'phase', 'status', 'target_hint', 'job_id', 'delivery_kind', 'receipt_sha256', 'message']) {
    const value = input[key];
    if (typeof value === 'string') event[key] = value;
  }
  if (typeof event.call_id !== 'string') throw Error('Invalid call id');
  for (const key of ['elapsed_ms', 'exit_code', 'match_count']) {
    if (Number.isFinite(input[key])) event[key] = Math.trunc(input[key]);
  }
  if (['run-token', 'telemetry', 'handoff'].includes(input.auth_source)) event.auth_source = input.auth_source;
  if (Number.isInteger(input.delivery_revision) && input.delivery_revision >= 1) event.delivery_revision = input.delivery_revision;
  if (input.nonce_verified === true) event.nonce_verified = true;
  if (input.policy_violation === true) event.policy_violation = true;
  if (input.tool === 'run_shell' && Array.isArray(input.screenshots)) {
    event.screenshots = Object.freeze(input.screenshots.slice(0, 8)
      .filter(s => typeof s?.path === 'string' && typeof s.sha256 === 'string' && /^[a-f0-9]{64}$/.test(s.sha256))
      .map(({ path, sha256 }) => Object.freeze({ path: safeText(path), sha256 })));
  }
  for (const [key, value] of Object.entries(event)) {
    if (typeof value !== 'string') continue;
    if (key === 'message' || key === 'target_hint') event[key] = safeText(value);
    else if (sensitive(value)) event[key] = '<redacted>';
  }
  return Object.freeze(event);
}

export class RunRegistry {
  runs = new Map();
  byHash = new Map();
  #recovering = false;
  #actors = new WeakSet();
  #jobs;

  constructor({ dataDir, stateDir = join(getDataPaths(dataDir).stateDir, 'mac-agent-host'),
    home = homedir(), hostsys = loadHostsys(), now = Date.now, sessions = new Sessions(),
    hostStrictSession = false, tools, foreground = tools?.foreground, jobStore = tools?.jobStore,
    audit = new AuditLog(join(stateDir, 'audit.log')), kill = process.kill.bind(process),
    sleep = delay, secretsPaths } = {}) {
    Object.assign(this, { stateDir, home, hostsys, now, sessions, hostStrictSession, tools, foreground, jobStore, audit, kill, sleep });
    this.secretsPaths = secretsPaths ?? buildProtectedPathRules({ home, pluginDataDir: dataDir, hostStateDir: stateDir })
      .filter(rule => !rule.relative && rule.deny === 'rw').map(rule => rule.path);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.runsPath = join(stateDir, 'runs.json');
    this.#load();
    if (jobStore && 'onJobEnd' in jobStore && !jobStore.onJobEnd) {
      this.#jobs = new Map();
      jobStore.onJobEnd = (runId, jobId, status, exitCode, startCallId) => {
        const ctx = this.#jobs.get(jobId);
        if (!ctx || ctx.runId !== runId || (startCallId && startCallId !== ctx.callId)) return;
        this.#jobs.delete(jobId);
        this.emitRunEvent(ctx, { call_id: ctx.callId, tool: 'job_start', phase: 'job_end',
          auth_source: ctx.telemetryOnly ? 'telemetry' : 'run-token', delivery_revision: ctx.deliveryRevision,
          job_id: jobId, status, exit_code: exitCode });
      };
    }
    const orphans = [...this.runs.values()].filter(row => row.processes.size);
    this.#recovering = !!orphans.length;
    this.ready = Promise.all(orphans.map(async row => {
      const result = await this.#drain(row, snapshot(row));
      if (result.state !== 'drained') throw Error('Unconfirmed orphan session cleanup.');
    })).then(() => { this.#recovering = false; });
  }

  #load() {
    let fd;
    try {
      fd = openSync(this.runsPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let data;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1) throw Error('Unsafe runs.json');
      data = JSON.parse(readFileSync(fd, 'utf8'));
    } finally { closeSync(fd); }
    if (data.v !== 1 || !Array.isArray(data.runs)) throw Error('Invalid runs.json version.');
    for (const entry of data.runs) {
      const { run_id: runId, token_hash: tokenHash, status, processes } = entry;
      if (!runIdPattern.test(runId) || this.runs.has(runId) || !/^[a-f0-9]{64}$/.test(tokenHash) ||
          !['active', 'expired', 'revoked'].includes(status)) throw Error('Invalid persisted run.');
      const row = Object.assign(newRow(runId), {
        ...(typeof entry.generation === 'string' && entry.generation ? { generation: entry.generation } : {}),
        tokenHash, status: status === 'revoked' ? status : 'expired',
        createdAt: entry.created_at, expiresAt: entry.expires_at, revokedAt: entry.revoked_at });
      for (const proc of processes) remember(row.processes, proc);
      if (row.status === 'revoked') row.revokedController.abort();
      this.runs.set(runId, row);
      this.byHash.set(tokenHash, runId);
    }
    this.hasRestartedRuns = this.runs.size > 0;
    this.#persist();
  }

  #persist() { writeSnapshot(this.runsPath, this.runs); }

  #requireReady() {
    if (this.#recovering) throw Error('Orphan cleanup in progress.');
  }

  #get(runId) {
    const row = this.runs.get(runId);
    if (!row) throw Error('Unknown run_id.');
    if (row.status === 'active' && this.now() >= row.expiresAt) {
      row.status = 'expired';
      this.#persist();
    }
    return row;
  }

  issue(runId, options = {}) {
    this.#requireReady();
    if (typeof runId === 'object' && runId) { options = runId; runId = options.runId; }
    const { ttlSec, cwd, outboxDir, allowedTools, readOnly = false, delivery, depth = 1 } = options;
    if (typeof runId !== 'string' || !runIdPattern.test(runId)) throw Error('Invalid run_id.');
    if (!Number.isInteger(depth) || depth < 1 || depth > 16 || typeof readOnly !== 'boolean') throw Error('Invalid run options.');
    const isolated = options.memoryIsolated === true;
    const safe = isolated && toolsForProfile(readOnly ? 'read-only' : 'workspace-write',
      { structuredDelivery: Boolean(delivery) });
    if (isolated && (!cwd || !outboxDir)) throw Error('Isolated runs require a workspace and outbox.');
    const requested = allowedTools == null ? safe || null : validateAllowedToolsList(allowedTools);
    const allowed = requested && Object.freeze(isolated ? requested.filter(tool => safe.includes(tool)) : requested);
    for (const toolName of allowed ?? []) {
      const auth = authorizeHostTool({ toolName, readOnly });
      if (!auth.allowed) throw Error(auth.reason);
    }
    const previous = this.runs.has(runId) ? this.#get(runId) : null;
    if (previous && (previous.status !== 'expired' || previous.inFlight || previous.processes.size)) {
      throw Error('Cannot reissue ' + previous.status + ' or busy run.');
    }
    const createdAt = this.now(), expiresAt = createdAt + ttlMs(ttlSec);
    const runToken = token();
    const row = Object.assign(newRow(runId), { tokenHash: hash(runToken), runSecret: token(), status: 'active',
      ...(isolated && { memoryIsolated: true }),
      createdAt, expiresAt, depth, readOnly, allowedTools: allowed,
      cwd: cwd ? canonical(resolve(cwd)) : null, outboxDir: outboxDir ? canonical(resolve(outboxDir)) : null });
    if (previous) row.nonces = new Set(previous.nonces);
    if (delivery != null) {
      if (!outboxDir || row.outboxDir !== resolve(outboxDir)) throw Error('Delivery directory unavailable.');
      const { fd, identity } = openOutbox(this.hostsys, row.outboxDir);
      closeSync(fd);
      for (const other of this.runs.values()) {
        const slot = other.deliverySlot;
        if (slot && other !== previous && (slot.outboxDir === row.outboxDir ||
            (identity.dev === slot.identity.dev && identity.ino === slot.identity.ino))) throw Error('Delivery directory already assigned.');
      }
      row.deliverySlot = bindDelivery(delivery, row.outboxDir, identity);
      row.deliveryRevision = row.deliverySlot.revision;
      if (row.nonces.has(row.deliverySlot.nonce)) throw Error('Reused delivery nonce.');
      row.nonces.add(row.deliverySlot.nonce);
    }
    if (previous) this.byHash.delete(previous.tokenHash);
    this.runs.set(runId, row);
    this.byHash.set(row.tokenHash, runId);
    try { this.#persist(); } catch (error) {
      this.runs.delete(runId);
      this.byHash.delete(row.tokenHash);
      if (previous) {
        this.runs.set(runId, previous);
        this.byHash.set(previous.tokenHash, runId);
      }
      throw error;
    }
    previous?.revokedController.abort();
    return { run_id: runId, run_token: runToken, run_secret: row.runSecret, receipt_bound: !!row.deliverySlot,
      status: row.status, expires_at: expiresAt / 1000, generation: row.generation };
  }

  renew(runId, { ttlSec, delivery } = {}) {
    this.#requireReady();
    const row = this.#get(runId);
    const expiresAt = this.now() + ttlMs(ttlSec);
    if (row.status === 'revoked') throw Error('Cannot renew a revoked run.');
    if (!row.runSecret) throw Error('Cannot renew after restart.');
    if (delivery) this.rotateDelivery(runId, delivery);
    row.status = 'active';
    row.expiresAt = expiresAt;
    this.#persist();
    return { run_id: runId, status: row.status, expires_at: expiresAt / 1000 };
  }

  rotateDelivery(runId, options) {
    const row = this.#get(runId);
    this.checkLive(row);
    const slot = row.deliverySlot;
    if (!slot) throw Error('No live delivery to rotate.');
    const next = bindDelivery({ taskId: options.taskId ?? options.task_id ?? slot.taskId,
      revision: (slot.revision || 1) + 1, turn: options.turn ?? slot.turn,
      nonce: options.nonce ?? options.handoff_nonce }, slot.outboxDir, slot.identity);
    if (next.taskId !== slot.taskId || next.turn < slot.turn || row.nonces.has(next.nonce)) throw Error('Unexpected delivery rotation.');
    const { fd } = openOutbox(this.hostsys, slot.outboxDir, slot.identity);
    try {
      const moved = archiveFiles(this.hostsys, fd, slot.turn, options.archive ?? true, options.round);
      row.nonces.add(next.nonce);
      row.deliverySlot = next;
      row.deliveryRevision = next.revision;
      if (options.reversible && moved) {
        // Only the caller that staged this exact slot may undo it. Keep the abandoned nonce burned.
        return () => {
          this.checkLive(row);
          if (row.deliverySlot !== next || next.accepted !== null) throw Error('Delivery changed during rotation.');
          const { fd } = openOutbox(this.hostsys, slot.outboxDir, slot.identity);
          try {
            // Restore RESULT before publishing DONE. Never replace a late delivery.
            moveDeliveryFiles(this.hostsys, fd, moved.slice().reverse().map(([from, to]) => [to, from]), false);
            row.deliverySlot = slot;
            row.deliveryRevision = slot.revision;
          } finally { closeSync(fd); }
        };
      }
    } finally { closeSync(fd); }
  }

  checkLive(row, actor, toolName) {
    this.#requireReady();
    if (this.#get(row.runId) !== row || row.status !== 'active' || row.revokedController.signal.aborted || !row.runSecret ||
        (actor && (!this.#actors.has(actor) || actor.runId !== row.runId || actor.generation !== row.generation ||
          actor.telemetryOnly || actor.epoch !== row.epoch || actor.tool !== toolName))) {
      throw Error('Delivery is not active for this task.');
    }
    if (toolName) {
      const auth = authorizeHostTool({ toolName, allowedTools: row.allowedTools, readOnly: row.readOnly });
      if (!auth.allowed) throw Error(row.memoryIsolated ? 'Session policy_violation. ' + auth.reason : auth.reason);
    }
  }

  #enter(row, tool, { callId = randomUUID() } = {}, telemetryOnly = false) {
    const policyViolation = telemetryOnly && !authorizeHostTool({
      toolName: tool, allowedTools: row.allowedTools, readOnly: row.readOnly
    }).allowed;
    const ctx = Object.freeze({ runId: row.runId, callId, tool, generation: row.generation, epoch: row.epoch,
      ...(row.memoryIsolated && { memoryIsolated: true }),
      cwd: row.cwd, outboxDir: row.outboxDir, depth: row.depth, readOnly: row.readOnly,
      deliveryRevision: row.deliveryRevision, signal: row.revokedController.signal, telemetryOnly, policy_violation: policyViolation });
    if (policyViolation) {
      this.emitRunEvent(ctx, { call_id: callId, tool, phase: 'warning', auth_source: 'telemetry',
        delivery_revision: ctx.deliveryRevision, status: 'policy_violation', policy_violation: true });
      if (row.memoryIsolated || this.hostStrictSession) throw Error('Session policy_violation.');
    }
    if (telemetryOnly) row.telemetryInFlight++;
    else { this.#actors.add(ctx); row.inFlight++; }
    return ctx;
  }

  authenticateAndEnter(rawToken, tool, options) {
    this.#requireReady();
    if (typeof rawToken !== 'string' || !/^[\w-]{16,128}$/.test(rawToken)) throw Error('Invalid _run_token.');
    const id = this.byHash.get(hash(rawToken));
    if (!id) throw Error('Unknown _run_token.');
    const row = this.#get(id);
    if (row.status === 'revoked' || row.revokedController.signal.aborted) throw Error('Run credential revoked.');
    if (row.status !== 'active') throw Error('Run credential expired.');
    this.checkLive(row, null, tool);
    return this.#enter(row, tool, options);
  }

  leave(runId, { telemetryOnly = false, generation } = {}) {
    const row = this.runs.get(runId);
    if (!row || (generation && generation !== row.generation)) return;
    const field = telemetryOnly ? 'telemetryInFlight' : 'inFlight';
    if (row[field] > 0) row[field]--;
    if (!row.inFlight) for (const finish of row.waiters) finish();
  }

  resolvePath(raw) { return canonical(expand(raw, this.home)); }

  isTelemetryActive(runId) {
    if (!this.runs.has(runId)) return false;
    const row = this.#get(runId);
    return row.status === 'active' && !row.revokedController.signal.aborted && !!row.runSecret;
  }

  attributeTelemetryDetailed(tool, args, options) {
    const empty = { ctx: null, isAnchor: false, ambiguousSharedCwd: false };
    const active = [...this.runs.values()].filter(row => this.isTelemetryActive(row.runId));
    if (!active.length) return empty;
    let winner, isAnchor = false;
    for (const path of telemetryPaths(tool, args, this.home)) {
      const matches = active.map(row => bestMatch(row, path, tool, args)).filter(Boolean);
      if (!matches.length) continue;
      const depth = Math.max(...matches.map(m => m.depth));
      const best = matches.filter(m => m.depth === depth);
      if (best.length > 1) return { ...empty, ambiguousSharedCwd: best.every(m => !m.isAnchor) };
      if (winner && winner !== best[0].row) return empty;
      winner = best[0].row;
      isAnchor ||= best[0].isAnchor;
    }
    return winner ? { ctx: this.#enter(winner, tool, options, true), isAnchor, ambiguousSharedCwd: false } : empty;
  }

  attributeTelemetry(tool, args, options) {
    return this.attributeTelemetryDetailed(tool, args, options).ctx;
  }

  attributeTelemetryForSession(runId, tool, args, options) {
    if (!this.isTelemetryActive(runId)) return null;
    const row = this.runs.get(runId);
    const paths = telemetryPaths(tool, args, this.home);
    if (!paths.length || !paths.every(p => (row.cwd && within(p, row.cwd)) ||
        (row.outboxDir && within(p, row.outboxDir)) || (tool === 'fs_read' && p === taskPath(row)))) return null;
    return this.#enter(row, tool, options, true);
  }

  subscribeRunEvents({ runId, onVerifiedEvent }) {
    const row = this.#get(runId);
    const seen = new Set();
    const listener = event => {
      const key = [event.call_id, event.phase, event.job_id ?? ''].join(':');
      if (seen.has(key)) return;
      seen.add(key);
      try { Promise.resolve(onVerifiedEvent(event)).catch(() => {}); } catch {}
    };
    row.subscribers.add(listener);
    return { stop() {
      row.subscribers.delete(listener);
      return { verifiedEvents: seen.size, signatureFailures: 0, parseErrors: 0, readErrors: 0 };
    } };
  }

  emitRunEvent(source, input) {
    const row = this.runs.get(source.runId);
    if (!row || row.generation !== source.generation || !row.subscribers.size) return;
    const event = eventCopy(row, input);
    for (const listener of [...row.subscribers]) {
      if (row.subscribers.has(listener)) listener(event);
    }
  }

  #hasActiveOrUnconfirmedRun() {
    for (const row of this.runs.values()) {
      if (this.isTelemetryActive(row.runId)) return true;
      if (row.draining) return true;
      if (row.status === 'revoked' && (row.processes.size > 0 || row.inFlight > 0 || row.sampleUnknown)) return true;
    }
    return false;
  }

  /** `bound`: the live run whose task this session opened, when the path itself says nothing about a run. */
  #enforceConditionalAttribution(name, args, ctx, bound = null) {
    // Before opening TASK.md the client has no token. Unattributed calls
    // otherwise bypass the run-scoped PathGuard entirely.
    // Publication is complete only after the receipt and directory sync succeed.
    const isolatedActive = row => row.memoryIsolated && !row.deliverySlot?.emitted && this.isTelemetryActive(row.runId);
    if (name !== 'host_info' && (!ctx || ctx.memoryIsolated) &&
        (ctx ? isolatedActive(this.runs.get(ctx.runId)) : [...this.runs.values()].some(isolatedActive))) {
      const task = ctx?.outboxDir && join(dirname(ctx.outboxDir), 'TASK.md');
      if (name !== 'fs_read' || !task || typeof args.path !== 'string' ||
          canonical(resolve(args.path)) !== task || canonical(task) !== task) {
        throw Error('Memory isolation requires _run_token for this operation.');
      }
    }
    if (MANDATORY_ATTRIBUTION_EXEC_TOOLS.has(name) && this.#hasActiveOrUnconfirmedRun()) {
      throw Error(
        `Managed subagent run is active or unconfirmed; ${name} requires _run_token. Re-read TASK.md and pass _run_token on every tool call.`
      );
    }
    if (name !== 'fs_write' && name !== 'fs_edit') return;
    let targetPath = null;
    if (typeof args?.path === 'string' && args.path.trim()) {
      try { targetPath = canonical(expand(args.path, this.home)); } catch {}
    }
    if (ctx?.readOnly && !(targetPath && ctx.outboxDir && within(targetPath, ctx.outboxDir))) {
      throw Error(
        `Read-only managed subagent run cannot perform ${name} without valid _run_token. Re-read TASK.md and pass _run_token.`
      );
    }
    if (!targetPath) return;
    if (!ctx && bound && !(bound.outboxDir && within(targetPath, bound.outboxDir))) {
      throw Error(
        `This session works on managed subagent run ${bound.runId}; ${name} outside its workspace requires _run_token. Re-read TASK.md and pass _run_token.`
      );
    }
    for (const row of this.runs.values()) {
      if (!row.cwd || !within(targetPath, row.cwd)) continue;
      if (row.outboxDir && within(targetPath, row.outboxDir)) continue;
      if (row.status === 'revoked') {
        throw Error(
          `Target path belongs to revoked managed subagent run ${row.runId}; ${name} requires _run_token for an active run. Re-read TASK.md.`
        );
      }
      if (row.readOnly && this.isTelemetryActive(row.runId)) {
        throw Error(
          `Target path belongs to read-only managed subagent run ${row.runId}; ${name} is not permitted without valid _run_token. Re-read TASK.md.`
        );
      }
    }
  }

  // Dispatcher seam: only the authenticated actor reaches invoke. A workspace
  // match can add telemetry, never credentials or a run-scoped execution context.
  async dispatchTool(name, rawArgs, invoke = this.tools, { sessionKey, via, callId = randomUUID(), flush } = {}) {
    this.#requireReady();
    const started = performance.now();
    let ctx, actor = null, ambiguous = false, target = '<redacted>', status = 'error', data, managed = false;
    const args = { ...rawArgs };
    delete args._run_token;
    let emit;
    try {
      if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) throw Error('Invalid tool arguments.');
      let anchor = false, bound = null;
      if (Object.hasOwn(rawArgs, '_run_token')) {
        ctx = actor = this.authenticateAndEnter(rawArgs._run_token, name, { callId });
        anchor = true;
      } else {
        const detail = this.attributeTelemetryDetailed(name, args, { callId });
        ctx = detail.ctx;
        anchor = detail.isAnchor;
        ambiguous = detail.ambiguousSharedCwd;
        const session = !ctx && sessionKey && this.sessions.get(sessionKey);
        if (session?.telemetryRunId && !session.telemetryShared &&
            this.runs.get(session.telemetryRunId)?.generation === session.telemetryGeneration) {
          ctx = this.attributeTelemetryForSession(session.telemetryRunId, name, args, { callId });
          if (this.isTelemetryActive(session.telemetryRunId)) bound = this.runs.get(session.telemetryRunId);
        }
      }
      const callRevision = ctx?.deliverySlot?.revision || ctx?.deliveryRevision || 1;
      emit = (phase, extra = {}) => {
        if (!ctx) return;
        this.emitRunEvent(ctx, { call_id: callId, tool: name, phase, target_hint: target,
          policy_violation: ctx.policy_violation, ...extra,
          auth_source: actor ? 'run-token' : 'telemetry', delivery_revision: callRevision });
      };
      if (!actor) this.#enforceConditionalAttribution(name, args, ctx, bound);
      if (ctx) {
        if (anchor && sessionKey) {
          const session = this.sessions.observeRun(sessionKey, ctx.runId, id => this.isTelemetryActive(id));
          if (session && !session.telemetryShared) session.telemetryGeneration = ctx.generation;
        }
        target = buildTargetHint(name, args, { cwd: ctx.cwd, outboxDir: ctx.outboxDir,
          home: this.home, secretsPaths: this.secretsPaths });
        emit('start');
      }
      const options = { actor, callId, started, flush, edit: name === 'fs_edit' };
      if (name === 'fs_write' || name === 'fs_edit') data = await receive(this, args, options);
      else if (name.startsWith('subagent_')) data = await deliver(this, actor, name, args, options);
      managed = data != null;
      if (!managed) {
        if (actor) this.checkLive(this.runs.get(actor.runId), actor, name);
        const pending = typeof invoke === 'function' ? invoke(name, args, actor)
          : invoke.invoke(name, args, { runCtx: actor, callId });
        // The host registers children synchronously during invoke. Pin identities
        // before yielding so revoke and restart always see the same sessions.
        if (actor) {
          try { this.#captureChildren(actor.runId); } catch (error) {
            Promise.resolve(pending).catch(() => {});
            await this.revoke(actor.runId);
            throw error;
          }
        }
        data = await pending;
        if (actor && name === 'job_start' && data?.job_id) this.#jobs?.set(data.job_id, ctx);
      }
      status = isToolError(name, data) ? 'error' : 'ok';
      if (!ctx && ambiguous && status === 'ok' && data && typeof data === 'object') {
        data = { _subagent_hint: 'Multiple active runs share this workspace. Pass _run_token from TASK.md on every call.', ...data };
      }
      return { data, _meta: { [HOST_META_AUDIT_KEY]: callId } };
    } catch (error) {
      if (/protected credential/i.test(error.message)) target = '<redacted>';
      throw error;
    } finally {
      const elapsed_ms = Math.round(performance.now() - started);
      try {
        if (!managed || data.duplicate) emit?.('end', { elapsed_ms,
          status: data?.duplicate ? 'duplicate' : name === 'job_start' && status === 'ok' ? 'started' : status,
          exit_code: data?.exit_code, job_id: data?.job_id, match_count: data?.match_count, screenshots: data?.screenshots });
      } finally {
        if (ctx) this.leave(ctx.runId, ctx);
        if (actor) this.#actors.delete(actor);
      }
      this.audit?.append({ id: callId, tool: name, sessionKey, via, status, elapsed_ms, policy_violation: ctx?.policy_violation });
    }
  }

  #captureChildren(runId) {
    const row = this.#get(runId);
    const active = [...(this.foreground?.active?.values() ?? []), ...(this.jobStore?.processes?.values() ?? [])];
    for (const proc of active) {
      if (proc.runId !== runId || !proc.pid || [...row.processes.values()].some(p => p.pid === proc.pid)) continue;
      const release = this.trackProcess(runId, proc);
      proc.child?.once('exit', () => {
        try { release(); } catch { row.sampleUnknown = true; }
      });
    }
  }

  #sample(row) {
    const sampled = sample(this.hostsys, row.processes);
    if (sampled.changed) {
      try { this.#persist(); } catch { sampled.unknown = true; }
    }
    if (!row.processes.size) { clearInterval(row.timer); row.timer = null; }
    row.sampleUnknown = sampled.unknown;
    return sampled;
  }

  trackProcess(runId, proc) {
    const row = this.#get(runId);
    this.checkLive(row);
    const leader = rememberSpawn(row.processes, this.hostsys, proc);
    this.#persist();
    if (!row.timer) {
      row.timer = setInterval(() => {
        this.#sample(row);
      }, 250);
      row.timer.unref();
    }
    return () => {
      if (this.runs.get(runId) === row) this.untrackProcess(runId, leader);
    };
  }

  untrackProcess(runId, proc) {
    const row = this.#get(runId);
    if (row.status === 'revoked') return;
    const p = identity(proc);
    if (!row.processes.has(processKey(p))) return;
    const result = scan(this.hostsys, row.processes);
    row.sampleUnknown = result.unknown;
    if (!result.unknown) {
      for (const [key, tracked] of row.processes) {
        if (result.alive.has(key)) continue;
        if (tracked.sid === tracked.pid && [...result.alive.values()].some(m => m.sid === tracked.pid)) continue;
        row.processes.delete(key);
      }
    }
    if (!row.processes.size) { clearInterval(row.timer); row.timer = null; }
    this.#persist();
  }

  status(runId) {
    if (runId == null) return { runs: [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50).map(row => this.status(row.runId)) };
    const row = this.#get(runId);
    const { alive, unknown } = scan(this.hostsys, row.processes);
    return { run_id: runId, generation: row.generation, status: row.status, read_only: !!row.readOnly, expires_at: row.expiresAt / 1000,
      created_at: row.createdAt / 1000, revoked_at: row.revokedAt == null ? null : row.revokedAt / 1000,
      still_alive: alive.size, in_flight_calls: row.inFlight, ...((unknown || row.sampleUnknown) && { state: 'unconfirmed' }) };
  }

  revoke(runId, foreground = this.foreground, jobStore = this.jobStore) {
    this.#requireReady();
    const row = this.#get(runId);
    if (row.draining) return row.draining;
    const pending = Promise.withResolvers();
    row.draining = pending.promise;
    // Phase 1. No asynchronous boundary between disabling credentials and taking both snapshots.
    row.status = 'revoked';
    row.revokedAt ??= this.now();
    row.epoch++;
    row.revokedController.abort();
    const snap = snapshot(row, foreground, jobStore, this.hostsys);
    try { this.#persist(); } catch { snap.unknown = true; }
    this.#drain(row, snap, foreground, jobStore).finally(() => {
      clearInterval(row.timer);
      row.draining = null;
    }).then(pending.resolve, pending.reject);
    return pending.promise;
  }

  #scanForRevoke(row) {
    const sampled = this.#sample(row);
    const current = scan(this.hostsys, row.processes);
    // Sampling and session enumeration are independent observations. A process
    // observed during this pass cannot be declared gone on conflicting evidence.
    for (const key of sampled.observed.keys()) {
      if (!current.alive.has(key)) current.unknown = true;
    }
    current.unknown ||= sampled.unknown;
    return current;
  }

  async #drain(row, snap, foreground, jobStore) {
    let unknown = snap.unknown;
    const signal = type => {
      const current = this.#scanForRevoke(row);
      const failed = signalMembers(this.kill, current, type);
      unknown ||= current.unknown || failed;
    };
    if (row.processes.size) {
      signal('SIGTERM');
      await this.sleep(500);
      signal('SIGKILL');
      await this.sleep(500);
    }
    await waitForCalls(row);
    const late = snapshot(row, foreground, jobStore, this.hostsys);
    unknown ||= late.unknown;
    const final = this.#scanForRevoke(row);
    unknown ||= final.unknown;
    let alive = final.alive.size;
    const jobs = new Set([...snap.jobIds, ...late.jobIds]);
    let killed = 0;
    if (!alive && !unknown) {
      const result = jobStore?.markKilledAfterRevoke?.(row.runId, [...jobs]);
      alive = result?.stillAlive ?? 0;
      killed = result?.killed ?? jobs.size;
      unknown = !!result?.unknown;
    }
    if (!alive && !unknown) row.processes.clear();
    this.#persist();
    const state = unknown ? 'unconfirmed' : alive ? 'escaped' : row.inFlight ? 'draining' : 'drained';
    return { run_id: row.runId, generation: row.generation, state, still_alive: alive, in_flight_initial: snap.initial,
      in_flight_calls: row.inFlight, killed_foreground: alive || unknown ? 0 : snap.foregroundPids.size,
      killed_jobs: killed };
  }
}
