/**
 * Antigravity CDP Host Bridge v7 (Native React UI Mode — modeled on agy-powertools).
 * - Connects to Antigravity's DevToolsActivePort when available (non-fatal if absent).
 * - Security hardened:
 *   1. Excludes daemon's own HTTP port and probes for `[data-testid="sidebar-navigation-items"]`
 *      before injecting so ordinary localhost pages/previews are NEVER attached.
 *   2. Requires a per-session `actionNonce` and the top frame's default context on every
 *      `Runtime.bindingCalled` RPC (`__agysubNativeHost`).
 * - Native UI injection:
 *   - Discovers Antigravity's `/main.js` top-level `declaredNames` (cached on disk by version)
 *     so the native bundle can bind Antigravity's own React UI primitives (`Uy`, `XP`,
 *     `dq`, `k0`, `HC/IC/JC`, `NativeMarkdown`, `createFileRoute`).
 *   - Injects `dist/native-ui.js` (registering native `/subagents` route, left sidebar link,
 *     Overview collapsible section, and native Right Aux Pane tab + docked workspace with
 *     Anti-Squish Overview coordinator).
 * - Real-time push:
 *   - Pushes `snapshot`, `run_status`, and 90ms-coalesced live `event` deltas directly into
 *     Antigravity's native React store (`__agysubNativePush`), with zero polling lag.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERVIEW_LIMIT } from '../shared/overview.mjs';
import { UiRpcRouter, mergeOverview, sanitizeConflict } from './ui-router.mjs';
import { createWireDeltaDecoder, createWireDeltaEncoder, isCompactBoundary } from './event-bus.mjs';

const NATIVE_UI_VERSION = 7;
const HOST_BINDING_NAME = '__agysubNativeHost';
const REPLY_CHUNK_CHARS = 512 * 1024;
const RUN_SESSION_CACHE_MAX = 512;
const EVENT_FLUSH_MS = 90;
// Lifecycle changes (run_status, status_line phase transitions, RPC mutations) snapshot after a short
// debounce. Non-lifecycle churn (status_line text, usage_update) already reaches the page through the
// fast `event` channel, so its full `sessions.list` + sha256 snapshot rebuild is throttled.
const SNAPSHOT_DEBOUNCE_MS = 200;
export const SNAPSHOT_THROTTLE_MS = 1500;
export const MAX_CLIPBOARD_BYTES = 2 * 1024 * 1024;
const RUN_PHASE_MEMO_MAX = 512;

function evalFailed(res) {
  return Boolean(res?.exceptionDetails);
}

function resolvePluginRoot() {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works both from src/core/cdp-bridge.mjs and bundled sidecars/core/main.mjs
  const candidates = [
    resolve(here, '../..'),
    resolve(here, '..'),
    process.cwd()
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'dist', 'native-ui.js'))) return dir;
  }
  return candidates[0];
}

function resolveDevToolsPortFile() {
  if (process.env.ANTIGRAVITY_CDP_PORT_FILE) return process.env.ANTIGRAVITY_CDP_PORT_FILE;
  if (process.env.AGY_BROWSER_ACTIVE_PORT_FILE) return process.env.AGY_BROWSER_ACTIVE_PORT_FILE;
  const home = homedir();
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity', 'DevToolsActivePort');
}

function readCdpPort() {
  const portFile = resolveDevToolsPortFile();
  if (!existsSync(portFile)) return 0;
  try {
    const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/)[0]?.trim() || '';
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

function fetchJsonTargets(port, timeoutMs = 2500) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs },
      res => {
        const chunks = [];
        let bytes = 0;
        res.on('data', c => {
          bytes += c.length;
          if (bytes > 2 * 1024 * 1024) {
            req.destroy(new Error('CDP /json/list response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolveReq(Array.isArray(parsed) ? parsed : []);
          } catch (err) {
            rejectReq(err);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(new Error('CDP /json/list timeout')); });
    req.on('error', rejectReq);
  });
}

function isMainWorkbenchTarget(t, excludePort = 0) {
  if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) return false;
  const url = String(t.url || '');
  const m = /^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//i.exec(url);
  if (!m) return false;
  if (excludePort && Number(m[1]) === Number(excludePort)) return false;
  if (/^devtools:|^chrome-extension:|^data:|^about:/i.test(url)) return false;
  if (!/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(String(t.webSocketDebuggerUrl))) return false;
  return true;
}

function parseDeclaredNames(source) {
  return [...new Set([...String(source || '').matchAll(/(?:\b(?:var|const|let)\s+|[,;])([A-Za-z_$][\w$]*)\s*=/g)].map(m => m[1]))];
}

function readLocalMainBundle(origin, headers = {}) {
  const url = new URL('/main.js', origin);
  if (!['https:', 'http:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return Promise.reject(new Error('Non-local origin'));
  }
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolveReq, rejectReq) => {
    const req = client.get(url, { rejectUnauthorized: false, headers }, res => {
      if (res.statusCode === 304) { res.resume(); resolveReq({ status: 304, headers: res.headers }); return; }
      if (res.statusCode !== 200) { res.resume(); rejectReq(new Error(`HTTP ${res.statusCode}`)); return; }
      let source = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        source += chunk;
        if (source.length > 32 * 1024 * 1024) req.destroy(new Error('Bundle too large'));
      });
      res.on('end', () => resolveReq({ status: 200, headers: res.headers, source }));
      res.on('error', rejectReq);
    });
    req.setTimeout(5000, () => req.destroy(new Error('Bundle fetch timeout')));
    req.on('error', rejectReq);
  });
}

export async function copyClipboardMac(text) {
  if (typeof text !== 'string') {
    throw Object.assign(new Error('Clipboard text must be a string.'), { code: 'invalid-clipboard-text' });
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    throw Object.assign(new Error('Clipboard text exceeds the 2 MiB UTF-8 limit.'), {
      code: 'clipboard-too-large'
    });
  }
  return new Promise((resolveCopy, rejectCopy) => {
    if (process.platform !== 'darwin') {
      rejectCopy(new Error('Clipboard helper only supported on macOS'));
      return;
    }
    const child = execFile('/usr/bin/pbcopy', [], { timeout: 2500 }, err => {
      if (err) rejectCopy(err);
      else resolveCopy(true);
    });
    child.stdin?.on('error', rejectCopy);
    child.stdin?.end(text);
  });
}

export class CdpTargetSession {
  constructor(target, onRpc, onClose) {
    this.id = target.id;
    this.url = target.url;
    this.wsUrl = target.webSocketDebuggerUrl;
    this.onRpc = onRpc;
    this.onClose = onClose;
    this.actionNonce = randomBytes(16).toString('hex');
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.origin = '';
    this.topFrameId = '';
    this.executionContexts = new Map();
    this.declaredNames = [];
  }

  isAuthorizedContext(executionContextId) {
    const ctx = this.executionContexts.get(executionContextId);
    return Boolean(this.origin && this.topFrameId && ctx?.isDefault === true && ctx.type === 'default'
      && ctx.frameId === this.topFrameId && ctx.origin === this.origin);
  }

  connect(timeoutMs = 3000) {
    return new Promise((resolveConn, rejectConn) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          rejectConn(new Error('CDP connect timeout'));
        }
      }, timeoutMs);

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveConn();
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectConn(new Error('CDP WebSocket error'));
        }
      });

      ws.addEventListener('close', event => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectConn(new Error(`CDP WebSocket closed before open (${event.code})`));
        }
        this.closed = true;
        this.executionContexts.clear();
        for (const p of this.pending.values()) p.reject(new Error('CDP closed'));
        this.pending.clear();
        this.onClose?.(this.id);
      });

      ws.addEventListener('message', ev => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
          return;
        }
        const params = msg.params;
        if (msg.method === 'Page.frameNavigated' && params?.frame?.id && !params.frame.parentId) {
          this.topFrameId = params.frame.id;
        } else if (msg.method === 'Runtime.executionContextCreated' && Number.isInteger(params?.context?.id)) {
          const { id, origin, auxData } = params.context;
          this.executionContexts.set(id, {
            id, origin, isDefault: Boolean(auxData?.isDefault),
            type: auxData?.type || '', frameId: auxData?.frameId || ''
          });
        } else if (msg.method === 'Runtime.executionContextDestroyed') {
          this.executionContexts.delete(params?.executionContextId);
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          this.executionContexts.clear();
        } else if (msg.method === 'Runtime.bindingCalled' && params?.name === HOST_BINDING_NAME) {
          try {
            const payload = JSON.parse(params.payload || '{}');
            if (payload?.nonce !== this.actionNonce || !this.isAuthorizedContext(params.executionContextId)) return;
            void this.onRpc?.(this, payload, params.executionContextId);
          } catch {}
        }
      });
    });
  }

  send(method, params = {}, timeoutMs = 8000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket not open'));
    }
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`CDP ${method} timeout`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: val => { clearTimeout(timer); resolveReq(val); },
        reject: err => { clearTimeout(timer); rejectReq(err); }
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(err);
      }
    });
  }

  evalExpr(expression, { awaitPromise = false, returnByValue = true, contextId } = {}) {
    return this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      ...(Number.isInteger(contextId) ? { contextId } : {})
    }, 15000);
  }

  /**
   * Deliver an RPC reply into the page. Throws (instead of silently succeeding) when the reply cannot
   * be serialized or when the page-side receiver threw (`Runtime.evaluate` reports `exceptionDetails`
   * without rejecting), so the caller can fall back to an explicit error reply.
   */
  async sendRpcReply(requestId, reply, contextId) {
    let payload = reply ?? {};
    if (payload && typeof payload === 'object' && payload.error && payload.conflict) {
      const safeConflict = sanitizeConflict(payload.conflict);
      payload = safeConflict ? { ...payload, conflict: safeConflict } : payload;
    }
    const serialized = JSON.stringify(payload);
    if (typeof serialized !== 'string') {
      throw new Error('RPC reply is not JSON-serializable');
    }
    const idLit = JSON.stringify(String(requestId));
    if (serialized.length <= REPLY_CHUNK_CHARS) {
      const res = await this.evalExpr(
        `globalThis.__agysubNativeReceive?.(${idLit}, ${serialized});`,
        { contextId, returnByValue: false }
      );
      if (evalFailed(res)) throw new Error('Page-side RPC receiver threw');
      return;
    }
    const total = Math.ceil(serialized.length / REPLY_CHUNK_CHARS);
    for (let i = 0; i < total; i++) {
      const chunk = serialized.slice(i * REPLY_CHUNK_CHARS, (i + 1) * REPLY_CHUNK_CHARS);
      const res = await this.evalExpr(
        `globalThis.__agysubNativeReceiveChunk?.(${idLit}, ${i}, ${total}, ${JSON.stringify(chunk)});`,
        { contextId, returnByValue: false }
      );
      if (evalFailed(res)) throw new Error(`Page-side RPC chunk receiver threw (chunk ${i + 1}/${total})`);
    }
  }

  close() {
    this.closed = true;
    this.executionContexts.clear();
    try { this.ws?.close(); } catch {}
    for (const p of this.pending.values()) p.reject(new Error('CDP closed'));
    this.pending.clear();
  }
}

export class CdpHostBridge extends UiRpcRouter {
  constructor({
    remote,
    homeDir,
    dbPath,
    hostNativeSubagents,
    orchestrator,
    eventBus,
    settingsStore,
    dataDir = '',
    excludePort = 0,
    buildStatusPayload,
    requestIdleRestart,
    pickDirectory,
    issueEmbedTicket,
    navigateNativeUi
  }) {
    super({remote, homeDir, dbPath, hostNativeSubagents, pickDirectory, copyClipboard:copyClipboardMac, hostKind:'antigravity'});
    this.orchestrator = orchestrator;
    this.eventBus = eventBus;
    this.settingsStore = settingsStore;
    this.dataDir = dataDir;
    this.excludePort = Number(excludePort || 0);
    this.buildStatusPayload = buildStatusPayload;
    this.requestIdleRestart = requestIdleRestart;
    this.issueEmbedTicket = issueEmbedTicket;
    this.navigateNativeUi = navigateNativeUi;

    this.sessions = new Map();
    this.pollTimer = null;
    this.snapshotTimer = null;
    this.snapshotThrottleTimer = null;
    this.lastSnapshotAt = 0;
    this.runPhases = new Map(); // bounded LRU runId -> last status_line phase
    this.eventFlushTimer = null;
    this.pendingEvents = new Map(); // `${runId}:${itemId}` -> { runId, sessionId, event }
    // Wire Delta Contract: one bounded lastSentText encoder per CDP target (reset on attach, reinjection,
    // failed delivery and detach) so long streams are not re-inlined into Runtime.evaluate every flush.
    this.wireEncoders = new Map(); // targetId -> encoder
    // Inbound `ui.events` from the owner daemon may already be delta-encoded; rebuild full events.
    this.wireDecoder = createWireDeltaDecoder();
    this.runToSession = new Map(); // bounded LRU runId -> sessionId (survives activeRuns deletion at terminal status)
    this.unsubEvents = null;
    this.stopped = false;
    this.scanning = false;
    this.snapshotDeliveries = new Map();
    this.snapshotsInFlight = new Map();
    this.snapshotRevision = 0;
    this.summaryRevision = remote ? Date.now() : 0;
    this.lastPushedSummaryRevision = 0;
    this.statusRevision = 0;
    this.declCache = new Map();
    this.bundleCache = null;
  }

  _loadNativeUiBundle() {
    const bundlePath = join(resolvePluginRoot(), 'dist', 'native-ui.js');
    if (!existsSync(bundlePath)) return null;
    const stat = statSync(bundlePath);
    const stamp = `${bundlePath}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (this.bundleCache?.stamp === stamp) return this.bundleCache;
    const code = readFileSync(bundlePath, 'utf8');
    const hash = createHash('sha256').update(code).digest('hex').slice(0, 16);
    this.bundleCache = { code, hash, stamp };
    return this.bundleCache;
  }

  getStatusSummary() {
    let hash = '';
    try {
      hash = this._loadNativeUiBundle()?.hash || '';
    } catch {}
    if (!hash) {
      hash = [...this.sessions.values()].find(sess => sess.bootstrapHash)?.bootstrapHash || '';
    }
    const bundleHash = /^[0-9a-f]{16}/i.exec(hash)?.[0] || '';
    return {
      attachedTargets: this.sessions.size,
      bundleHash,
      nativeUiVersion: bundleHash ? NATIVE_UI_VERSION : null
    };
  }

  async _discoverDeclaredNames(sess, origin, version) {
    const cacheKey = `${version}:${origin}`;
    if (this.declCache.has(cacheKey)) return this.declCache.get(cacheKey);
    const cacheDir = this.dataDir ? join(this.dataDir, 'native-components') : '';
    const diskKey = createHash('sha256').update(`${process.platform}:${version}`).digest('hex');
    const diskPath = cacheDir ? join(cacheDir, `${diskKey}.json`) : '';
    let cached = null;
    if (diskPath && existsSync(diskPath)) {
      try {
        const rec = JSON.parse(readFileSync(diskPath, 'utf8'));
        if (rec?.version === version && Array.isArray(rec.names) && rec.names.length > 0) {
          cached = rec;
        }
      } catch {}
    }

    try {
      const headers = {};
      if (cached?.etag) headers['If-None-Match'] = cached.etag;
      let res;
      try {
        res = await readLocalMainBundle(origin, headers);
      } catch {
        const fetched = await sess.evalExpr(
          `fetch('/main.js').then(async r=>({status:r.status,source:r.ok?await r.text():'',headers:{etag:r.headers.get('etag')||undefined}}))`,
          { awaitPromise: true, returnByValue: true }
        );
        res = fetched?.result?.value || null;
      }
      if (res?.status === 304 && cached) {
        this.declCache.set(cacheKey, cached.names);
        return cached.names;
      }
      if (res?.status === 200 && typeof res.source === 'string' && res.source.length > 0) {
        const names = parseDeclaredNames(res.source);
        if (names.length > 0) {
          this.declCache.set(cacheKey, names);
          if (cacheDir) {
            try {
              mkdirSync(cacheDir, { recursive: true });
              const tmp = join(cacheDir, `${diskKey}.${randomUUID()}.tmp`);
              writeFileSync(tmp, JSON.stringify({ version, names, etag: res.headers?.etag }));
              renameSync(tmp, diskPath);
            } catch {}
          }
          return names;
        }
      }
    } catch {}
    if (cached?.names) {
      this.declCache.set(cacheKey, cached.names);
      return cached.names;
    }
    return [];
  }

  _buildBootstrapSource({ origin, bundleCode, bundleHash, declaredNames, actionNonce }) {
    return `if (location.origin === ${JSON.stringify(origin)} && window === window.top && (globalThis.__agysubNative?.version !== ${NATIVE_UI_VERSION} || globalThis.__agysubNative?.bundleHash !== ${JSON.stringify(bundleHash)} || !globalThis.__agysubNative?.active || !globalThis.__agysubNative?.isConnection?.(${JSON.stringify(actionNonce)}))) {
${bundleCode}
(function __agysubBootRetry() {
  if (!document.head || !document.body || !globalThis.React || !globalThis.ReactDOM?.createRoot) {
    setTimeout(__agysubBootRetry, 120);
    return;
  }
  try {
    globalThis.__agysubBootNativeUi?.({
      declaredNames: ${JSON.stringify(declaredNames)},
      actionNonce: ${JSON.stringify(actionNonce)},
      bundleHash: ${JSON.stringify(bundleHash)}
    });
  } catch (err) {
    console.error('[tensa] Native UI boot error:', err);
  }
})();
}`;
  }

  async _registerBootstrap(sess, bundle, source) {
    if (sess.bootstrapHash === bundle.hash) return;
    if (sess.bootstrapId) {
      await sess.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: sess.bootstrapId });
      sess.bootstrapId = null;
      sess.bootstrapHash = null;
    }
    const { identifier } = await sess.send('Page.addScriptToEvaluateOnNewDocument', { source });
    sess.bootstrapId = identifier;
    sess.bootstrapHash = bundle.hash;
  }

  _forgetTarget(id, sess) {
    if (this.sessions.get(id) !== sess) return;
    this.sessions.delete(id);
    this.wireEncoders.delete(id);
    this.snapshotDeliveries.delete(id);
    this.snapshotsInFlight.delete(id);
  }

  /**
   * Resolve (and remember) the owning sessionId of a run: explicit hint -> bounded cache ->
   * orchestrator.activeRuns. The cache keeps terminal `run_status` pushes attributable even after
   * the orchestrator has already removed the run from `activeRuns`.
   */
  _rememberRunSession(runId, hint = '') {
    if (!runId) return '';
    let sid = typeof hint === 'string' && hint ? hint : '';
    if (!sid) sid = this.runToSession.get(runId) || '';
    if (!sid) sid = this.orchestrator?.activeRuns?.get?.(runId)?.sessionId || '';
    if (sid) {
      this.runToSession.delete(runId);
      this.runToSession.set(runId, sid);
      while (this.runToSession.size > RUN_SESSION_CACHE_MAX) {
        this.runToSession.delete(this.runToSession.keys().next().value);
      }
    }
    return sid;
  }

  /**
   * EventBus subscriber. EventBus broadcasts `{ kind: 'event', event: record }` where the runId
   * lives on `record.runId` (never top-level), and `{ kind: 'run_status', runId, status, sessionId? }`.
   */
  _onBusMessage(msg) {
    if (isCompactBoundary(msg?.event)) return;
    if (!msg || this.stopped) return;
    if (msg.kind === 'run_status') {
      this.statusRevision += 1;
      this.runPhases.delete(msg.runId);
      const sessionId = this._rememberRunSession(msg.runId, msg.sessionId);
      if (this.sessions.size === 0) return;
      // Preserve ordering: deliver buffered deltas of this run before its status transition
      this._flushEventsNow();
      this.scheduleSnapshotPush();
      this._pushToAll({ kind: 'run_status', runId: msg.runId, sessionId, status: msg.status });
      return;
    }
    if (msg.kind === 'event' && msg.event) {
      const event = this.wireDecoder.decodeEvent(msg.event);
      if (!event) return; // delta without a known base: wait for the next full version
      if (event !== msg.event) msg = { ...msg, event };
      const runId = msg.runId || msg.event.runId;
      if (!runId) return;
      const sessionId = this._rememberRunSession(runId, msg.sessionId);
      if (this.sessions.size === 0) return;
      const t = msg.event.type;
      if (t === 'status_line') {
        if (this._rememberRunPhase(runId, msg.event.payload?.phase)) this.scheduleSnapshotPush();
        else this.scheduleThrottledSnapshotPush();
      } else if (t === 'usage_update') {
        this.scheduleThrottledSnapshotPush();
      }
      const key = `${runId}:${msg.event.itemId || t}`;
      this.pendingEvents.delete(key); // re-insert so the batch stays in emission order
      this.pendingEvents.set(key, { runId, sessionId, event: msg.event });
      this._scheduleEventFlush();
      return;
    }
    if (msg.kind === 'follow_up_changed' || msg.kind === 'ui_language') {
      this._pushToAll(msg);
      return;
    }
    if (msg.kind === 'ui_navigate') {
      if (this.sessions.size === 0) return;
      this._pushToAll({ kind: 'navigate', tab: msg.tab, sessionId: msg.sessionId });
    }
  }

  start() {
    if (this.stopped) return;
    if (this.eventBus) {
      this.unsubEvents = this.eventBus.subscribe(msg => this._onBusMessage(msg));
    }
    this._scanAndAttach().catch(() => {});
    this.pollTimer = setInterval(() => {
      this._scanAndAttach().catch(() => {});
    }, 5000);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  _scheduleEventFlush() {
    if (this.stopped || this.eventFlushTimer) return;
    this.eventFlushTimer = setTimeout(() => {
      this.eventFlushTimer = null;
      this._flushEventsNow();
    }, EVENT_FLUSH_MS);
    if (typeof this.eventFlushTimer.unref === 'function') this.eventFlushTimer.unref();
  }

  /**
   * Push all buffered events as ONE `event_batch` message wrapped in try/catch, so a single bad item
   * (or a page-side handler error) can never silently drop the rest of the batch.
   */
  _flushEventsNow() {
    if (this.eventFlushTimer) {
      clearTimeout(this.eventFlushTimer);
      this.eventFlushTimer = null;
    }
    if (this.stopped || this.sessions.size === 0 || this.pendingEvents.size === 0) {
      if (this.sessions.size === 0) this.pendingEvents.clear();
      return;
    }
    const batch = [...this.pendingEvents.values()];
    this.pendingEvents.clear();
    for (const [targetId, sess] of this.sessions) {
      const encoder = this._wireEncoderFor(targetId);
      const items = [];
      for (const item of batch) {
        try {
          const json = JSON.stringify({ runId: item.runId, sessionId: item.sessionId || '', event: encoder.encodeEvent(item.event) });
          if (typeof json === 'string') items.push(json);
        } catch {}
      }
      if (items.length === 0) continue;
      const expr = this._pushExpr(`{"kind":"event_batch","items":[${items.join(',')}]}`);
      // A failed or undelivered push may have lost a base text: inspect both rejection and CDP result,
      // and reset this target's wire encoder whenever delivery is not explicitly acknowledged.
      const reset = () => { if (this.wireEncoders.get(targetId) === encoder) encoder.reset(); };
      try {
        Promise.resolve(sess.evalExpr(expr, { returnByValue: true })).then(res => {
          if (!res || res.exceptionDetails || res.result?.value !== true) reset();
        }, reset);
      } catch {
        reset();
      }
    }
  }

  _wireEncoderFor(targetId) {
    let encoder = this.wireEncoders.get(targetId);
    if (!encoder) {
      encoder = createWireDeltaEncoder();
      this.wireEncoders.set(targetId, encoder);
    }
    return encoder;
  }

  _pushExpr(payloadJson) {
    return `try { if (typeof globalThis.__agysubNativePush === 'function') { globalThis.__agysubNativePush(${payloadJson}); true; } else { false; } } catch (e) { try { console.warn('[tensa] native push failed', e); } catch {} false; }`;
  }

  _evalOnAll(payloadJson) {
    if (this.stopped || this.sessions.size === 0) return Promise.resolve([]);
    const expr = this._pushExpr(payloadJson);
    return Promise.allSettled([...this.sessions.values()].map(s => s.evalExpr(expr, { returnByValue: false })));
  }

  _pushToAll(payload) {
    if (this.stopped || this.sessions.size === 0) return;
    let json;
    try {
      json = JSON.stringify(payload);
    } catch {
      return;
    }
    void this._evalOnAll(json);
  }

  /** Remember a run's status_line phase; true when it is new or changed (a lifecycle transition). */
  _rememberRunPhase(runId, phase) {
    const next = typeof phase === 'string' ? phase : '';
    const known = this.runPhases.has(runId);
    const prev = this.runPhases.get(runId);
    this.runPhases.delete(runId);
    this.runPhases.set(runId, next);
    while (this.runPhases.size > RUN_PHASE_MEMO_MAX) {
      this.runPhases.delete(this.runPhases.keys().next().value);
    }
    return !known || prev !== next;
  }

  scheduleSnapshotPush() {
    if (this.stopped || this.sessions.size === 0) return;
    this.summaryRevision += 1;
    if (this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      this.pushSnapshotAll().catch(() => {});
    }, SNAPSHOT_DEBOUNCE_MS);
    if (typeof this.snapshotTimer.unref === 'function') this.snapshotTimer.unref();
  }

  /** Non-lifecycle snapshot: at most one full rebuild per SNAPSHOT_THROTTLE_MS. */
  scheduleThrottledSnapshotPush() {
    if (this.stopped || this.sessions.size === 0) return;
    this.summaryRevision += 1;
    if (this.snapshotTimer || this.snapshotThrottleTimer) return; // a snapshot is already on its way
    const wait = Math.max(SNAPSHOT_DEBOUNCE_MS, SNAPSHOT_THROTTLE_MS - (Date.now() - this.lastSnapshotAt));
    this.snapshotThrottleTimer = setTimeout(() => {
      this.snapshotThrottleTimer = null;
      this.pushSnapshotAll().catch(() => {});
    }, wait);
    if (typeof this.snapshotThrottleTimer.unref === 'function') this.snapshotThrottleTimer.unref();
  }

  async _buildSnapshot(conversationId = '', base = null) {
    const listed = base || await this._listOverview(conversationId, OVERVIEW_LIMIT, { includeArchived: true });
    const current = base && conversationId
      ? await this._overviewPage({ conversationId, excludeArchived: true, limit: OVERVIEW_LIMIT })
      : null;
    const backendHealth = listed.backendHealth || this.orchestrator?.getBackendHealth?.() || null;
    return this._withConversationTitles({
      kind: 'snapshot',
      conversationId,
      daemonReady: true,
      showHostNativeSubagents: typeof listed.showHostNativeSubagents === 'boolean'
        ? listed.showHostNativeSubagents
        : this.settingsStore?.get?.()?.global?.showHostNativeSubagents !== false,
      ...(backendHealth && typeof backendHealth === 'object' ? { backendHealth } : {}),
      activeRuns: this.orchestrator.activeRuns.size,
      sessions: mergeOverview(listed.sessions, current?.sessions)
    });
  }

  async pushSnapshotAll({ force = false } = {}) {
    if (this.stopped || this.sessions.size === 0) return;
    // Any snapshot carries the newest rows: it satisfies a pending throttled one
    this.lastSnapshotAt = Date.now();
    if (this.snapshotThrottleTimer) {
      clearTimeout(this.snapshotThrottleTimer);
      this.snapshotThrottleTimer = null;
    }
    const snapshotRequest = ++this.snapshotRevision;
    const revision = ++this.summaryRevision;
    const statusRevision = this.statusRevision;
    const targets = [...this.sessions.entries()];
    const byArchive = new Map();
    const byConversation = new Map();
    const results = await Promise.allSettled(targets.map(async ([id, sess]) => {
      const includeArchived = sess.includeArchived === true;
      const conversationId = sess.overviewConversationId || '';
      if (!byArchive.has(includeArchived)) {
        byArchive.set(includeArchived, this._listOverview('', OVERVIEW_LIMIT, { includeArchived }));
      }
      const key = JSON.stringify([includeArchived, conversationId]);
      if (!byConversation.has(key)) {
        byConversation.set(key, byArchive.get(includeArchived).then(base => this._buildSnapshot(conversationId, base)));
      }
      const snap = await byConversation.get(key);
      if (this.stopped || this.sessions.get(id) !== sess || snapshotRequest !== this.snapshotRevision
          || statusRevision !== this.statusRevision || conversationId !== (sess.overviewConversationId || '')
          || includeArchived !== (sess.includeArchived === true)) return false;
      const serialized = JSON.stringify(snap);
      const hash = createHash('sha256').update(serialized).digest('hex');
      const inFlight = this.snapshotsInFlight.get(id);
      if (!force && inFlight?.hash === hash) return false;
      if (!force && !inFlight && this.snapshotDeliveries.get(id)?.hash === hash) return true;
      const delivery = { hash, revision };
      this.snapshotsInFlight.set(id, delivery);
      // The revision changes even when the snapshot content is identical.
      const payload = `${serialized.slice(0, -1)},"revision":${revision}}`;
      const connectionCheck = sess.actionNonce
        ? ` && globalThis.__agysubNative?.isConnection?.(${JSON.stringify(sess.actionNonce)})`
        : '';
      try {
        const res = await sess.evalExpr(
          `try { if (typeof globalThis.__agysubNativePush === 'function'${connectionCheck}) { globalThis.__agysubNativePush(${payload}); true; } else { false; } } catch { false; }`
        );
        if (!evalFailed(res) && res?.result?.value === true && this.sessions.get(id) === sess
            && this.snapshotsInFlight.get(id) === delivery) {
          this.snapshotDeliveries.set(id, delivery);
          return true;
        }
        return false;
      } finally {
        if (this.snapshotsInFlight.get(id) === delivery) this.snapshotsInFlight.delete(id);
      }
    }));
    if (snapshotRequest === this.snapshotRevision
        && results.every(result => result.status === 'fulfilled' && result.value)) {
      this.lastPushedSummaryRevision = revision;
    }
  }

  async _discoverTargets() {
    const port = readCdpPort();
    return port ? fetchJsonTargets(port) : null;
  }

  async _scanAndAttach() {
    if (this.stopped || this.scanning) return;
    this.scanning = true;
    try {
      const bundle = this._loadNativeUiBundle();
      if (!bundle) return;
      const targets = await this._discoverTargets();
      if (!targets || this.stopped) return;

      const validIds = new Set();
      let attachedOrReinjected = false;

      for (const t of targets) {
        if (this.stopped) break;
        if (!isMainWorkbenchTarget(t, this.excludePort)) continue;
        validIds.add(t.id);

        const existing = this.sessions.get(t.id);
        if (existing) {
          const alive = await existing.evalExpr(
            `Boolean(globalThis.__agysubNative?.version === ${NATIVE_UI_VERSION} && globalThis.__agysubNative?.bundleHash === ${JSON.stringify(bundle.hash)} && globalThis.__agysubNative?.active && globalThis.__agysubNative?.isConnection?.(${JSON.stringify(existing.actionNonce)}))`
          ).then(r => Boolean(r?.result?.value)).catch(() => false);
          if ((!alive || existing.bootstrapHash !== bundle.hash) && !this.stopped) {
            try {
              const source = this._buildBootstrapSource({
                origin: existing.origin,
                bundleCode: bundle.code,
                bundleHash: bundle.hash,
                declaredNames: existing.declaredNames,
                actionNonce: existing.actionNonce
              });
              await this._registerBootstrap(existing, bundle, source).catch(() => {});
              if (!alive) {
                await existing.evalExpr(source, { returnByValue: false });
                this.wireEncoders.delete(t.id); // fresh page realm: next events must carry full text
                this.snapshotDeliveries.delete(t.id);
                this.snapshotsInFlight.delete(t.id);
                attachedOrReinjected = true;
              }
            } catch {
              existing.close();
              this._forgetTarget(t.id, existing);
            }
          }
          continue;
        }

        const sess = new CdpTargetSession(
          t,
          (s, payload, ctxId) => this._handleRpc(s, payload, ctxId),
          id => this._forgetTarget(id, sess)
        );
        try {
          await sess.connect();
          if (this.stopped) { sess.close(); break; }
          await sess.send('Page.enable');
          const tree = await sess.send('Page.getFrameTree');
          sess.topFrameId ||= tree?.frameTree?.frame?.id || '';
          if (!sess.topFrameId) { sess.close(); continue; }
          await sess.send('Runtime.enable');
          const probeRes = await sess.evalExpr(
            `({ ok: Boolean(document.querySelector('[data-testid="sidebar-navigation-items"]')), origin: location.origin, ua: navigator.userAgent })`
          );
          const probe = probeRes?.result?.value;
          if (!probe?.ok || !probe.origin) {
            sess.close();
            continue;
          }
          sess.origin = probe.origin;
          const agyVersion = String(probe.ua || '').match(/Antigravity\/([0-9.]+)/)?.[1] || 'unknown';
          sess.declaredNames = await this._discoverDeclaredNames(sess, probe.origin, agyVersion);
          if (this.stopped) { sess.close(); break; }

          await sess.send('Runtime.addBinding', { name: HOST_BINDING_NAME });

          // Clean up any legacy v4/v5 injected script before booting native v6
          await sess.evalExpr('try { window.__agysubCdp?.dispose?.(); } catch {}', { returnByValue: false }).catch(() => {});

          const source = this._buildBootstrapSource({
            origin: probe.origin,
            bundleCode: bundle.code,
            bundleHash: bundle.hash,
            declaredNames: sess.declaredNames,
            actionNonce: sess.actionNonce
          });
          await this._registerBootstrap(sess, bundle, source).catch(() => {});
          await sess.evalExpr(source, { returnByValue: false });

          if (this.stopped) {
            await sess.evalExpr('try { globalThis.__agysubNative?.dispose?.(); } catch {}', { returnByValue: false }).catch(() => {});
            sess.close();
            break;
          }
          this.sessions.set(t.id, sess);
          this.wireEncoders.delete(t.id);
          attachedOrReinjected = true;
        } catch {
          sess.close();
        }
      }

      for (const [id, sess] of this.sessions.entries()) {
        if (!validIds.has(id)) {
          sess.close();
          this._forgetTarget(id, sess);
        }
      }

      if (this.sessions.size > 0 && !this.stopped
          && (attachedOrReinjected || this.summaryRevision !== this.lastPushedSummaryRevision)) {
        await this.pushSnapshotAll();
      }
    } catch {
      // Non-fatal: Antigravity may not be launched with DevToolsActivePort
    } finally {
      this.scanning = false;
    }
  }

  async stop() {
    this.stopped = true;
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = null; }
    if (this.snapshotThrottleTimer) { clearTimeout(this.snapshotThrottleTimer); this.snapshotThrottleTimer = null; }
    this.runPhases.clear();
    if (this.eventFlushTimer) { clearTimeout(this.eventFlushTimer); this.eventFlushTimer = null; }
    this.pendingEvents.clear();
    this.wireEncoders.clear();
    this.wireDecoder.reset();
    this.runToSession.clear();
    if (this.unsubEvents) { this.unsubEvents(); this.unsubEvents = null; }
    await Promise.allSettled(
      [...this.sessions.values()].map(s =>
        s.evalExpr('try { globalThis.__agysubNative?.dispose?.(); } catch {}', { returnByValue: false }).catch(() => {})
      )
    );
    for (const sess of this.sessions.values()) sess.close();
    this.sessions.clear();
    this.snapshotDeliveries.clear();
    this.snapshotsInFlight.clear();
  }
}
