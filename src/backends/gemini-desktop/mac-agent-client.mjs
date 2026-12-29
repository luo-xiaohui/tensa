import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

const MAC_AGENT_STATE = join(homedir(), '.mac-agent-mcp');
const ADMIN_SOCK = join(MAC_AGENT_STATE, 'admin.sock');
const ADMIN_TOKEN_FILE = join(MAC_AGENT_STATE, 'admin_token');
const EVENTS_JSONL = join(MAC_AGENT_STATE, 'events.jsonl');
const AUDIT_LOG = join(MAC_AGENT_STATE, 'audit.log');
const CONFIG_FILE = join(MAC_AGENT_STATE, 'config.json');

export function getMacAgentPaths(stateDir = MAC_AGENT_STATE) {
  return {
    stateDir,
    adminSock: join(stateDir, 'admin.sock'),
    adminTokenFile: join(stateDir, 'admin_token'),
    eventsJsonl: join(stateDir, 'events.jsonl'),
    auditLog: join(stateDir, 'audit.log'),
    configFile: join(stateDir, 'config.json')
  };
}

function readAdminToken(tokenFilePath) {
  if (!tokenFilePath || !existsSync(tokenFilePath)) return '';
  try {
    return readFileSync(tokenFilePath, 'ascii').trim();
  } catch {
    return '';
  }
}

function sortKeysDeep(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(sortKeysDeep);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    out[k] = sortKeysDeep(val[k]);
  }
  return out;
}

/**
 * Canonical JSON serialization matching Python `json.dumps(..., ensure_ascii=True, sort_keys=True, separators=(",", ":"))`.
 * Uses recursive key sorting and `/[\u007f-\uffff]/g` (escaping DEL 0x7f and non-ASCII just like Python).
 */
export function canonicalPayloadForHmac(event) {
  const withoutMac = {};
  for (const [k, v] of Object.entries(event || {})) {
    if (k !== 'mac') withoutMac[k] = v;
  }
  return JSON.stringify(sortKeysDeep(withoutMac)).replace(/[\u007f-\uffff]/g, ch =>
    '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

export function verifyEventHmac(event, runSecret) {
  if (!event || typeof event !== 'object' || typeof event.mac !== 'string' || !runSecret) {
    return false;
  }
  const canonical = canonicalPayloadForHmac(event);
  const expected = createHmac('sha256', runSecret).update(canonical, 'utf8').digest('hex');
  const a = Buffer.from(event.mac, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class MacAgentAdminClient {
  constructor(paths = getMacAgentPaths()) {
    this.paths = paths;
  }

  request(method, routePath, body = null, { timeoutMs = 5000 } = {}) {
    return new Promise((resolveReq, rejectReq) => {
      const token = readAdminToken(this.paths.adminTokenFile);
      if (!token) {
        return rejectReq(new Error(`mac-agent-host admin_token not found at ${this.paths.adminTokenFile}`));
      }
      if (!existsSync(this.paths.adminSock)) {
        return rejectReq(new Error(`mac-agent-host admin.sock not found at ${this.paths.adminSock}`));
      }
      const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = {
        Authorization: `Bearer ${token}`
      };
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.length);
      }

      const req = http.request(
        {
          socketPath: this.paths.adminSock,
          path: routePath,
          method,
          headers,
          timeout: timeoutMs
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let data = {};
            try { data = raw ? JSON.parse(raw) : {}; } catch {}
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolveReq(data);
            } else {
              const err = new Error(data.error || `admin.sock ${method} ${routePath} returned HTTP ${res.statusCode}`);
              err.statusCode = res.statusCode;
              rejectReq(err);
            }
          });
        }
      );
      req.on('error', rejectReq);
      req.on('timeout', () => {
        req.destroy(new Error(`admin.sock ${method} ${routePath} timed out`));
      });
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async health() {
    try {
      const res = await this.request('GET', '/admin/health', null, { timeoutMs: 2000 });
      return { ok: res?.status === 'ok', ...res };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  issueRun({ runId, ttlSec = 1800, cwd = null, outboxDir = null, allowedTools = null, depth = 1, readOnly = false, delivery, memoryIsolated }) {
    if (memoryIsolated === true) throw Error('Memory isolation requires the built-in PathGuard host.');
    return this.request('POST', '/admin/runs/issue', {
      run_id: runId,
      ttl_sec: ttlSec,
      cwd,
      outbox_dir: outboxDir,
      allowed_tools: allowedTools,
      depth,
      ...(delivery && {delivery}),
      read_only: Boolean(readOnly)
    });
  }

  renewRun(runId, ttlSec = 1800, delivery) {
    return this.request('POST', '/admin/runs/renew', { run_id: runId, ttl_sec: ttlSec, ...(delivery && {delivery}) });
  }

  revokeRun(runId) {
    return this.request('POST', '/admin/runs/revoke', { run_id: runId }, { timeoutMs: 10_000 });
  }

  getRunStatus(runId) {
    return this.request('GET', `/admin/runs/status?run_id=${encodeURIComponent(runId)}`);
  }
}

const MAX_EVENT_LINE_CHARS = 1024 * 1024;

export class JsonlEventDecoder {
  constructor(onParseError) {
    this.onParseError = onParseError;
    this.decoder = new StringDecoder('utf8');
    this.remainder = '';
    this.discarding = false;
  }

  push(bytes) {
    const lines = this.decoder.write(bytes).split('\n');
    if (this.discarding && lines.length === 1) return [];
    lines[0] = this.discarding ? '' : this.remainder + lines[0];
    this.remainder = lines.pop() || '';
    this.discarding = this.remainder.length > MAX_EVENT_LINE_CHARS;
    if (this.discarding) this.remainder = '';
    const events = [];
    for (const line of lines) {
      if (!line || line.length > MAX_EVENT_LINE_CHARS) continue;
      try {
        const event = JSON.parse(line);
        if (event && typeof event === 'object') events.push(event);
      } catch {
        this.onParseError?.();
      }
    }
    return events;
  }
}

/**
 * Rotation-safe tailer for ~/.mac-agent-mcp/events.jsonl.
 * - Skips unchanged files using stat, then checks the opened inode with fstat.
 * - Holds the previous inode open until its unread bytes have drained.
 * - Uses StringDecoder('utf8') for split multi-byte UTF-8 safety.
 * - Verifies HMAC-SHA256(runSecret) on every event and deduplicates replays.
 */
export class MacAgentEventsTailer {
  #stats = { verifiedEvents: 0, signatureFailures: 0, parseErrors: 0, readErrors: 0 };

  constructor({ eventsPath = EVENTS_JSONL, runId, runSecret, onVerifiedEvent, startFromZero = false, maxReadBytes = 512 * 1024 }) {
    this.eventsPath = eventsPath;
    this.runId = runId;
    this.runSecret = runSecret;
    this.onVerifiedEvent = onVerifiedEvent;
    this.startFromZero = startFromZero;
    this.fileStat = null;
    this.maxReadBytes = maxReadBytes;
    this.currentFd = null;
    this.pendingFile = null;
    this._resetOffset();
    this.seenKeys = new Set();
    this.timer = null;
    this.stopped = false;
  }

  stats() {
    return { ...this.#stats };
  }

  _closeCurrentFd() {
    if (this.currentFd !== null) {
      try { closeSync(this.currentFd); } catch {}
      this.currentFd = null;
    }
  }

  _openFile() {
    const fd = openSync(this.eventsPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('mac-agent-host events path must be a regular file');
      return { fd, stat };
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  _useFile({ fd, stat }) {
    this.currentFd = fd;
    this.fileStat = stat;
  }

  start() {
    if (!this.startFromZero) {
      try {
        const stat = statSync(this.eventsPath);
        if (stat.isFile()) {
          this._useFile(this._openFile());
          this.offset = this.fileStat.size;
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') this.#stats.readErrors++;
        this._closeCurrentFd();
      }
    }
    this.timer = setInterval(() => this.poll(), 400);
    this.timer.unref();
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
    try {
      for (let i = 0; i < 32 && this.poll(); i++) await yieldToEventLoop();
    } finally {
      this._closeCurrentFd();
      if (this.pendingFile) {
        try { closeSync(this.pendingFile.fd); } catch {}
        this.pendingFile = null;
      }
    }
  }

  _consumeBytes(bytes) {
    for (const ev of this.decoder.push(bytes)) {
      if (ev.run_id !== this.runId) continue;
      if (!verifyEventHmac(ev, this.runSecret)) {
        this.#stats.signatureFailures++;
        continue;
      }
      const dedupKey = `${ev.call_id || ''}:${ev.phase || ev.event || ''}:${ev.job_id || ''}`;
      if (this.seenKeys.has(dedupKey)) continue;
      this.seenKeys.add(dedupKey);
      this.#stats.verifiedEvents++;
      try {
        this.onVerifiedEvent(ev);
      } catch {}
    }
  }

  _resetOffset() {
    this.offset = 0;
    this.decoder = new JsonlEventDecoder(() => { this.#stats.parseErrors++; });
  }

  _readAvailable(st, budget) {
    if (st.size < this.offset || st.size < this.fileStat.size) this._resetOffset();
    this.fileStat = st;
    const toRead = Math.min(st.size - this.offset, budget);
    if (toRead <= 0) return 0;
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(this.currentFd, buf, 0, toRead, this.offset);
    this.offset += bytesRead;
    this._consumeBytes(buf.subarray(0, bytesRead));
    return bytesRead;
  }

  poll() {
    try {
      let latest;
      try {
        latest = statSync(this.eventsPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      let budget = this.maxReadBytes;
      if (this.currentFd !== null) {
        const previous = this.fileStat;
        const sameFile = latest?.ino === previous.ino && latest.dev === previous.dev;
        if (sameFile && !this.pendingFile && latest.size === previous.size && latest.mtimeMs === previous.mtimeMs && this.offset === latest.size) {
          return false;
        }
        // Pin the next inode before yielding, so it can survive another rotation.
        if (!sameFile && latest?.isFile() && !this.pendingFile) this.pendingFile = this._openFile();
        budget -= this._readAvailable(sameFile ? latest : fstatSync(this.currentFd), budget);
        if (this.offset < this.fileStat.size) return true;
        if (!this.pendingFile) return false;
        if (budget === 0) return true;

        this._closeCurrentFd();
        this._resetOffset();
        this._useFile(this.pendingFile);
        this.pendingFile = null;
      } else {
        if (!latest?.isFile()) return false;
        this._useFile(this._openFile());
      }
      const current = fstatSync(this.currentFd);
      this._readAvailable(current, budget);
      return this.offset < current.size || (!!latest?.isFile() && (current.ino !== latest.ino || current.dev !== latest.dev));
    } catch {
      this.#stats.readErrors++;
      return false;
    }
  }
}
