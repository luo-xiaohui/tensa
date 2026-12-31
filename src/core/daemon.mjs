#!/usr/bin/env node
import { assertTemplateCapability, assertTemplateOperation } from '../shared/template-contract.mjs';
import { execFile, spawn } from 'node:child_process';
import { createClaudeNotifications, createCodexNotifications } from './claude-notifications.mjs';
import { watchRuns } from './run-watch.mjs';
import { HostRegistry, SidecarLink } from './host-link.mjs';
import { claudeWake, codexReminder } from './claude-wake.mjs';
import { collectRecentWorkspaces } from './recent-workspaces.mjs';
import { panelAction, panelStatus } from './panel-actions.mjs';
import { panelPreferences, panelSettings, summarizeModels, scopePanel } from './host-scope.mjs';
import { CONNECTOR_SETUP_METHODS, SUPPORTED_UI_RPC_METHODS, UiRpcRouter, sanitizeConflict, spaceRpcTimeout } from './ui-router.mjs';
import { createClaudeConversationLookup } from './claude-conversation.mjs';
import { createHostNativeSubagents } from './host-native-subagents.mjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createDirectApiBackend } from '../backends/base.mjs';
import { createClaudeBackend } from '../backends/claude/index.mjs';
import { createAgyBackend } from '../backends/agy/index.mjs';
import { createCodexBackend } from '../backends/codex/index.mjs';
import { createGeminiDesktopBackend } from '../backends/gemini-desktop/index.mjs';
import { MacAgentHostController } from '../backends/gemini-desktop/mac-agent-controller.mjs';
import { createBuiltinMacAgentHost } from '../mac-agent-host/index.mjs';
import { BUILD_ID } from '../shared/release.mjs';
import { redactText } from '../shared/redact.mjs';
import { createDaemonLogger } from '../shared/daemon-log.mjs';
import { DbClient } from '../db/client.mjs';
import {
  LIMITS,
  TERMINAL_RUN_STATUSES,
  PLUGIN_ID,
  PLUGIN_VERSION,
  ensurePrivateDir,
  getDataPaths,
  getDefaultPluginDataDir,
  getLegacyPluginDataDir,
  getPluginRoot,
  isMigrationBackupName,
  parseDailyBackupDay
} from '../shared/constants.mjs';
import { kernelProcessInfo, assertIndependentDaemon, readProcessStartTime, isRestrictedRole, verifyUdsSocketPeer } from '../shared/peer-auth.mjs';
import { MODEL_CATALOG, SettingsStore } from '../shared/profiles.mjs';
import { CdpHostBridge } from './cdp-bridge.mjs';
import { EventBus, createWireDeltaEncoder, isCompactBoundary } from './event-bus.mjs';
import { createDesktopNotifier } from './notifications.mjs';
import { cancelOwnFollowUp, dispatchFollowUp, resumeOwnFollowUp } from './orchestrator-steer.mjs';
import { dispatchWorktreeOperation } from './orchestrator-worktree.mjs';
import { Orchestrator } from './orchestrator.mjs';
import { assertMemoryIsolationCapability } from '../shared/memory-isolation.mjs';
import { toPublicHandoffPackage, maskHandoffPaths, requiresHandoffV1, validateHandoffOperation } from '../shared/handoff-contract.mjs';
import { requiresVerificationV1, normalizeVerifyCommands, validateVerificationOperation } from '../shared/verification-contract.mjs';
import { serviceLabel } from '../shared/service-client.mjs';
import { watchIdle, canStop } from './service-life.mjs';
import { OwnerLock } from './owner-lock.mjs';
import { externalRunParams, hostResult, scopeMcpRequest, checkQueueScope, isQueueRpc } from './host-scope.mjs';
import { WakeupManager } from './wakeup.mjs';

const MCP_ALLOWED_METHODS = new Set([
  'panel.read', 'panel.write',
  'subagent_list',
  'subagent_run',
  'subagent_wait',
  'cancel_wait',
  'subagent_fork',
  'subagent_read',
  'subagent_abort'
]);

const PROXY_ALLOWED_METHODS = new Set([
  'host.register', 'host.heartbeat', 'wake.ack', 'ui.subscribe', 'ui.snapshot', 'ui.rpc', 'daemon.drain',
  'daemon_status',
  'macAgentHost.verify',
  'get_settings',
  'update_settings',
  'probe_backends',
  'get_session_detail',
  'get_run_events',
  'get_run_prompt',
  'runs.enqueue',
  'runs.steer',
  'runs.queue.get',
  'runs.queue.cancel',
  'runs.queue.retry',
  'runs.queue.update',
  'backend.clearCooldown',
  'daemon.restartIfIdle',
  'subscribe_events',
  'inspect_worktree',
  'apply_worktree',
  'cleanup_worktree',
  'archive_session',
  'subagent_list',
  'subagent_run',
  'subagent_fork',
  'subagent_read',
  'subagent_abort'
]);

const TEST_ALLOWED_METHODS = new Set([
  ...MCP_ALLOWED_METHODS,
  ...PROXY_ALLOWED_METHODS
]);

function safeCompare(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

function forceProbe(url) {
  const force = url.searchParams.get('force');
  return force === '1' || force === 'true';
}

function runIdSet(value) {
  const values = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
  const ids = new Set();
  for (const value of values) {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id) continue;
    ids.add(id);
    if (id.length > 128 || ids.size > 256) {
      throw Object.assign(new Error('runIds accepts up to 256 distinct IDs of at most 128 characters each.'), {
        code: 'invalid-run-ids'
      });
    }
  }
  return ids.size ? ids : null;
}

function matchesRunFilter(msg, runId, runIds) {
  if (isCompactBoundary(msg?.event)) return false;
  if (msg.kind !== 'event' && msg.kind !== 'run_status') return true;
  const id = msg.kind === 'event' ? msg.event?.runId : msg.runId;
  return (!runId || id === runId) && (!runIds || runIds.has(id));
}

const WIRE_BATCH_MAX_ITEMS = 24;

/**
 * One subscriber's outbound 50ms batch. Event messages are coalesced by `${runId}::${itemId}` (the
 * newest version moves to the end, like the CDP bridge), non-event messages act as ordering barriers,
 * and drain() applies the per-channel Wire Delta Contract encoder in final send order.
 */
export function createWireBatch(encoder = createWireDeltaEncoder()) {
  let items = [];
  let index = new Map();
  let live = 0;
  return {
    encoder,
    push(msg) {
      if (msg?.kind === 'event' && msg.event) {
        const key = `${msg.event.runId}::${msg.event.itemId}`;
        const at = index.get(key);
        if (at !== undefined) {
          items[at] = null;
          live -= 1;
        }
        index.set(key, items.length);
      } else {
        index = new Map();
      }
      items.push(msg);
      live += 1;
      return live;
    },
    drain() {
      const out = [];
      for (const msg of items) if (msg) out.push(encoder.encode(msg));
      items = [];
      index = new Map();
      live = 0;
      return out;
    },
    get size() { return live; }
  };
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
}

function readSidecarPreload() {
  const p = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
  if (existsSync(p)) {
    try { return readFileSync(p, 'utf8'); } catch {}
  }
  return '// sidecar_sdk preload not present in standalone mode\n';
}

const SERVICE_CAPABILITIES = Object.freeze({ templatesV1: true });

class OwnerUiRouter extends UiRpcRouter {
  async invoke(request, context) {
    if (request.method === 'macAgentHost.verify') {
      return this.macAgentController?.verifyBridgeConnectivity() ?? { ok: false, error: 'mac-agent-host unavailable' };
    }
    const reply = await super.invoke(request, context);
    if (request.method === 'settings.save' && reply.settings) {
      await this.macAgentController?.onSettingsUpdated(reply.settings);
      return { ...reply, macAgentHost: this.macAgentController?.snapshot() ?? null };
    }
    if (request.method === 'panel.preferences' && !reply.error) {
      return { ...reply, macAgentHost: this.macAgentController?.snapshot() ?? null };
    }
    return reply;
  }
}

// A legacy owner can also receive settings changes directly from its CDP panel.
class OwnerCdpBridge extends CdpHostBridge {
  constructor({ ownerRouter, ...options }) {
    super(options);
    this.ownerRouter = ownerRouter;
    this.serviceCapabilities = ownerRouter.serviceCapabilities;
  }

  async _handleRpc(session, request, contextId) {
    if (this.stopped || !request?.id) return;
    if (!['settings.save', 'panel.preferences', 'macAgentHost.verify'].includes(request.method)) {
      return super._handleRpc(session, request, contextId);
    }
    const reply = await this.ownerRouter.invoke(request, { hostKind: session.hostKind });
    await session.sendRpcReply(request.id, reply, contextId);
  }
}

export class SubagentsDaemon {
  constructor(options = {}) {
    this.paths = getDataPaths(options.dataDir);
    this.standalone = options.standalone === true;
    this.idleMs = options.idleMs ?? 300_000;
    this.managedSidecar = !this.standalone && !!serviceLabel(this.paths);
    this.draining = false;
    this.webPort = options.webPort ?? (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ? Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) : 0);
    // Fail-closed HTTP auth: NEVER run unauthenticated /api/* when host did not inject a token!
    const envToken = (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
    this.uiToken = (options.uiToken !== undefined ? String(options.uiToken) : envToken) || randomBytes(32).toString('hex');
    // An inherited test switch alone must never change production peer policy.
    const defaultDataDir = getDefaultPluginDataDir();
    const legacyDataDir = getLegacyPluginDataDir();
    const isolated = this.paths.root !== defaultDataDir && this.paths.root !== legacyDataDir;
    const allowTestEnv = process.env.TENSA_ALLOW_TEST_PEERS || process.env.AGY_SUBAGENTS_ALLOW_TEST_PEERS;
    const universalEnv = process.env.TENSA_UNIVERSAL || process.env.AGY_SUBAGENTS_UNIVERSAL;
    const disableCdpEnv = process.env.TENSA_DISABLE_CDP || process.env.AGY_SUBAGENTS_DISABLE_CDP;
    const macHostModeEnv = process.env.TENSA_MAC_HOST_MODE || process.env.AGY_SUBAGENTS_MAC_HOST_MODE;
    this.allowTestPeers = isolated && (options.allowTestPeers ?? (allowTestEnv === '1'));
    this.homeDir = options.homeDir ?? (this.allowTestPeers ? this.paths.root : homedir());
    this.findClaudeConversation = createClaudeConversationLookup({ homeDir: this.homeDir });
    this.universal = this.standalone || (options.universal ?? (universalEnv === '1'));
    this.enableCdpBridge = options.enableCdpBridge ?? (!this.allowTestPeers && disableCdpEnv !== '1');
    this.customBackends = options.backends || null;
    const testing = this.allowTestPeers || !!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test';
    this.enableMacAgentHost = (!this.customBackends || !!this.customBackends['gemini-desktop']) &&
      (options.enableMacAgentHost ?? (!testing || macHostModeEnv === 'builtin'));
    this.macAgentHost = null;
    this.macAgentController = null;
    this.cdpBridge = null;
    this.uiNavSeq = 0;
    this.pendingUiNav = null;

    this.ownerLock = new OwnerLock(this.paths.ownerLockDb);
    this.isOwner = false;
    this.takeoverInFlight = false;
    this.ownerEpoch = 0;
    this.startTime = '';
    this.startedAtMs = Date.now();
    this.stopping = false;
    this.autoUpgradeOnIdle = options.autoUpgradeOnIdle ?? (this.standalone && !this.allowTestPeers);
    this.upgradeTimer = null;
    this.upgradeInFlight = false;
    this.logger = createDaemonLogger({
      logPath: join(this.paths.runtimeDir, 'daemon.log'),
      buildId: BUILD_ID,
      getEpoch: () => this.ownerEpoch
    });

    this.httpServer = null;
    this.udsServer = null;
    this.udsSockets = new Set();
    this.sseClients = new Set();
    this.inFlightRpcs = new Set();
    this.webRequests = new Set();
    this.consoleTickets = new Map();
    this.consoleSessions = new Map();
    this.db = null;
    this.eventBus = null;
    this.settingsStore = null;
    this.wakeupManager = null;
    this.orchestrator = null;
    this.takeoverTimer = null;
    this.maintenanceTimer = null;
    this.firstMaintenanceTimer = null;
    this.maintenanceHealth = {
      lastRunAt: null, lastOkAt: null, consecutiveFailures: 0, lastError: null, recentErrors: []
    };
    this.lastBackupDay = '';
    this.backupInFlight = false;
    this.boundPort = 0;
  }

  async start() {
    await assertIndependentDaemon(this.paths.daemonJson);
    const { runtimeDir, stateDir, runsRuntimeDir, backupsDir, blobsDir, worktreesDir, geminiDir } = this.paths;
    for (const dir of [runtimeDir, stateDir, runsRuntimeDir, backupsDir, blobsDir, worktreesDir, geminiDir]) {
      ensurePrivateDir(dir);
    }
    this.startTime = await readProcessStartTime(process.pid);

    // Step 1: Bind AUX_PANE HTTP port FIRST so host health checks always succeed immediately.
    await this._startHttpServer();
    if (this.managedSidecar) {
      this.link = new SidecarLink(this);
      this.link.start();
    }

    // Step 2: Asynchronously compete for the single-owner SQLite BEGIN EXCLUSIVE master lock.
    if (!this.managedSidecar) await this._tryBecomeOwner();
    if (this.standalone && !this.isOwner) {
      await this.stop();
      throw new Error('Another owner already holds the database lock.');
    }
    if (this.standalone) {
      this.idleTimer = watchIdle(this, this.idleMs);
      if (this.autoUpgradeOnIdle) this._startAutoUpgradeTimer();
    } else this.modeTimer = setInterval(() => {
      void this.syncServiceMode().catch(e=>process.stderr.write('[tensa] mode switch deferred: '+e.message+'\n'));
    },3000).unref();
    if (!this.isOwner && !this.managedSidecar) {
      this._scheduleTakeoverPoll();
    }
    return {
      isOwner: this.isOwner,
      ownerEpoch: this.ownerEpoch,
      webPort: this.boundPort,
      socketPath: this.paths.daemonSock
    };
  }

  _beginDrain() {
    this.draining = true;
    this.eventBus?.cancelObserverWaits?.();
    this.claudeNotifications?.lookAgain?.();
  }

  async _canDrain(opts) {
    if (this.orchestrator?.quotaGuard?.isProbing?.()) return false;
    return canStop(this, opts);
  }

  // Observe a managed install or removal even while Antigravity stays open.
  // Do not release an owner with work, isolated slots or uncertain notifications.
  async syncServiceMode() {
    if (this.standalone || this.stopping || this.switching || this.takeoverInFlight) return;
    const managed=!!serviceLabel(this.paths);
    if (managed===this.managedSidecar) return;
    this.switching=true;
    try {
      if (managed) {
        if (this.isOwner && !await this._canDrain({admin:true})) return;
        if (this.stopping || this.takeoverInFlight || !serviceLabel(this.paths)) return;
        clearInterval(this.takeoverTimer);
        this.takeoverTimer=null;
        this._beginDrain();
        if (this.isOwner) {
          this.orchestrator.stopping=true;
          await this._releaseOwnerResources();
        }
        if (this.stopping) return;
        this.managedSidecar=true;
        this.link=new SidecarLink(this);
        this.link.start();
      } else {
        await this.link?.stop();
        this.link=null;
        if (this.stopping) return;
        this.managedSidecar=false;
        this._scheduleTakeoverPoll();
      }
    } finally {this.draining=false;this.switching=false;}
  }

  _buildCspHeader({ standalone = false } = {}) {
    return [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      standalone
        ? "frame-ancestors 'none'"
        : "frame-ancestors 'self' https://127.0.0.1:* http://127.0.0.1:* https://localhost:* http://localhost:* vscode-file: vscode-webview: file:"
    ].join('; ');
  }

  _checkHostAndOrigin(req, { strictSameOrigin = false } = {}) {
    const host = String(req.headers.host || '').toLowerCase();
    const origin = req.headers.origin;
    if (strictSameOrigin) {
      const validStrictHosts = new Set([`127.0.0.1:${this.boundPort}`, `localhost:${this.boundPort}`]);
      if (!host || !validStrictHosts.has(host)) {
        return { ok: false, status: 403, error: 'Forbidden Host header.' };
      }
      if (!origin || String(origin).toLowerCase() !== `http://${host}`) {
        return { ok: false, status: 403, error: 'Forbidden or missing Origin header for console exchange.' };
      }
      return { ok: true };
    }
    // Allow any loopback Host (Antigravity's per-sidecar gateway forwards AUX_PANE requests with its own loopback Host port)
    // while strictly blocking all external / DNS-rebinding Host headers (e.g. evil.com).
    if (!host || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) {
      return { ok: false, status: 403, error: 'Forbidden Host header.' };
    }
    if (origin && !/^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|vscode-webview:\/\/[^/\s]+|null)$/i.test(origin)) {
      return { ok: false, status: 403, error: 'Forbidden Origin header.' };
    }
    return { ok: true };
  }

  _isConsoleTokenValid(token) {
    if (!token) return false;
    const now = Date.now();
    for (const [tok, meta] of this.consoleSessions.entries()) {
      if (meta.expiresAt <= now) {
        this.consoleSessions.delete(tok);
        continue;
      }
      if (safeCompare(token, tok)) {
        return true;
      }
    }
    return false;
  }

  _checkHttpAuth(req) {
    const hostCheck = this._checkHostAndOrigin(req);
    if (!hostCheck.ok) return hostCheck;
    const provided = String(req.headers['x-sidecar-token'] || '');
    if (safeCompare(provided, this.uiToken)) {
      return { ok: true, isConsoleSession: false, token: provided };
    }
    const now = Date.now();
    for (const [tok, meta] of this.consoleSessions.entries()) {
      if (meta.expiresAt <= now) {
        this.consoleSessions.delete(tok);
        continue;
      }
      if (safeCompare(provided, tok)) {
        meta.expiresAt = now + 12 * 3600_000;
        return { ok: true, isConsoleSession: true, embedded: meta.embedded === true, token: tok };
      }
    }
    return { ok: false, status: 401, error: 'Missing or invalid x-sidecar-token.' };
  }

  _issueConsoleTicket({ path = '/console', tab = '', sessionId = '', conversationId = '' } = {}) {
    const now = Date.now();
    for (const [k, v] of this.consoleTickets.entries()) {
      if (v.expiresAt <= now) this.consoleTickets.delete(k);
    }
    while (this.consoleTickets.size >= 16) {
      const oldest = this.consoleTickets.keys().next().value;
      if (oldest) this.consoleTickets.delete(oldest);
      else break;
    }
    const ticket = randomBytes(32).toString('hex');
    const ttlMs = 60_000;
    this.consoleTickets.set(ticket, { expiresAt: now + ttlMs, embedded: path === '/embed' });
    const qs = new URLSearchParams();
    if (tab) qs.set('tab', tab);
    if (sessionId) qs.set('session', sessionId);
    if (conversationId) qs.set('conversationId', conversationId);
    const queryStr = qs.toString();
    const safePath = path === '/embed' ? '/embed' : '/console';
    return {
      url: `http://127.0.0.1:${this.boundPort}${safePath}${queryStr ? `?${queryStr}` : ''}#ticket=${ticket}`,
      expiresInMs: ttlMs
    };
  }

  _exchangeConsoleTicket(ticket) {
    const now = Date.now();
    if (typeof ticket !== 'string' || ticket.length < 32) {
      return { ok: false, error: 'Invalid or expired console ticket.' };
    }
    let matchedKey = null;
    for (const [k, v] of this.consoleTickets.entries()) {
      if (v.expiresAt <= now) {
        this.consoleTickets.delete(k);
        continue;
      }
      if (safeCompare(ticket, k)) {
        matchedKey = k;
      }
    }
    if (!matchedKey) {
      return { ok: false, error: 'Invalid or expired console ticket.' };
    }
    const { embedded } = this.consoleTickets.get(matchedKey);
    // Strict single-use consumption
    this.consoleTickets.delete(matchedKey);

    for (const [k, v] of this.consoleSessions.entries()) {
      if (v.expiresAt <= now) this.consoleSessions.delete(k);
    }
    while (this.consoleSessions.size >= 32) {
      const oldest = this.consoleSessions.keys().next().value;
      if (oldest) this.consoleSessions.delete(oldest);
      else break;
    }
    const token = randomBytes(32).toString('hex');
    const expiresAt = now + 12 * 3600_000;
    this.consoleSessions.set(token, { expiresAt, embedded });
    return { ok: true, token, expiresAt };
  }

  _mapApiErrorStatus(err, fallback = 400) {
    const code = err?.code || '';
    if (code === 'host-native-read-only') return 403;
    if ([
      'settings-version-conflict',
      'snapshot-hash-mismatch',
      'target-head-drifted',
      'dirty-target-overlap',
      'dirty-target-requires-confirm',
      'dirty-target-for-merge',
      'source-git-op-in-progress',
      'worktree-reappeared',
      'worktree-still-registered',
      'concurrent-source-writer',
      'session-busy',
      'worktree-op-in-progress',
      'worktree-active',
      'worktree-unmerged-changes',
      'worktree-ignored-files',
      'session-active',
      'cwd-write-conflict',
      'quota-retry-conflict'
    ].includes(code)) {
      return 409;
    }
    if (code === 'body-too-large') return 413;
    if (['session-not-found', 'run-not-found', 'worktree-not-found', 'worktree-missing'].includes(code)) {
      return 404;
    }
    return fallback;
  }

  navigateNativeUi({ tab = 'sessions', sessionId = '', conversationId = '' } = {}) {
    this.uiNavSeq += 1;
    const nav = { seq: this.uiNavSeq, tab, sessionId, conversationId, ts: Date.now() };
    this.pendingUiNav = nav;
    this.eventBus?.notifyUiNavigate(nav);
    return nav;
  }

  _readDiskBuildInfo() {
    const manifestPath = join(getPluginRoot(), 'dist', 'build-manifest.json');
    try {
      const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const diskBuildId = typeof raw?.buildId === 'string' ? raw.buildId.trim() : '';
      const diskVersion = typeof raw?.version === 'string' ? raw.version.trim() : '';
      return {
        diskBuildId,
        diskVersion,
        buildDrift: Boolean(diskBuildId && BUILD_ID && diskBuildId !== BUILD_ID)
      };
    } catch {
      return { diskBuildId: '', diskVersion: '', buildDrift: false };
    }
  }

  _startAutoUpgradeTimer() {
    if (this.upgradeTimer) return;
    this.upgradeTimer = setInterval(() => {
      void this._maybeAutoUpgradeOnIdle().catch(err => {
        this.logger?.warn('idle_auto_upgrade_error', { error: err?.message || String(err) });
      });
    }, 30_000);
    if (typeof this.upgradeTimer.unref === 'function') this.upgradeTimer.unref();
  }

  _canRestartService() {
    if (!this.standalone) return '';
    try {
      return serviceLabel(this.paths) || '';
    } catch {
      return '';
    }
  }

  _launchdKeepsAlive(label) {
    try {
      const service = JSON.parse(readFileSync(join(this.paths.stateDir, 'service.json'), 'utf8'));
      if (service.label !== label) return false;
      if (typeof service.keepAlive === 'boolean') return service.keepAlive;
      const plist = readFileSync(join(this.homeDir, 'Library/LaunchAgents', label + '.plist'), 'utf8');
      return /<key>KeepAlive<\/key>\s*<true\s*\/>/.test(plist);
    } catch { return false; }
  }

  async _spawnHandoff(label) {
    const spawnFn = typeof this._spawnUpgradeHelper === 'function' ? this._spawnUpgradeHelper : spawn;
    const helper = spawnFn('/bin/sh', [
      '-c',
      'sleep 0.2; i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 150 ]; do sleep 0.1; i=$((i+1)); done; if kill -0 "$1" 2>/dev/null; then exit 0; fi; /bin/launchctl kickstart "gui/$2/$3" >/dev/null 2>&1 || true',
      '_',
      String(process.pid),
      String(process.getuid()),
      label
    ], { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      const onSpawn = () => {
        helper.off?.('error', onError);
        resolve();
      };
      const onError = err => {
        helper.off?.('spawn', onSpawn);
        reject(err);
      };
      helper.once('spawn', onSpawn);
      helper.once('error', onError);
    });
    // Keep an error listener attached even after spawn so late transport errors never crash uncaught.
    helper.on?.('error', () => {});
    helper.unref?.();
  }

  async _maybeAutoUpgradeOnIdle({ manual = false, excludeRpc = null, excludeWeb = null } = {}) {
    if (!this.isOwner || this.stopping || this.draining || this.upgradeInFlight) {
      return { ok: false, restarting: false, reason: 'not-ready' };
    }
    const label = this._canRestartService();
    if (!label) {
      return { ok: false, restarting: false, reason: 'no-service-label' };
    }
    const disk = this._readDiskBuildInfo();
    if (!manual && !disk.buildDrift) return { ok: true, restarting: false, reason: 'up-to-date' };
    if (!manual && Date.now() - this.startedAtMs < 15_000) {
      return { ok: false, restarting: false, reason: 'warmup' };
    }
    const attemptFile = join(this.paths.runtimeDir, 'last-upgrade-attempt.json');
    if (!manual && disk.diskBuildId) {
      try {
        const prev = JSON.parse(readFileSync(attemptFile, 'utf8'));
        if (prev?.fromBuildId === BUILD_ID && prev?.toBuildId === disk.diskBuildId && Date.now() - Number(prev.ts || 0) < 10 * 60_000) {
          return { ok: false, restarting: false, reason: 'upgrade-loop-guard' };
        }
      } catch {}
    }
    this.upgradeInFlight = true;
    try {
      // Auto-upgrade defers while any standalone Web Console SSE client is viewing; manual upgrade excludes its own request only.
      const idle = await this._canDrain({
        admin: true,
        excludeRpc,
        excludeWeb,
        checkSse: !manual
      });
      if (!idle) return { ok: false, restarting: false, reason: 'busy' };
      this._beginDrain();
      if (this.orchestrator) this.orchestrator.stopping = true;
      // Only a launchd job actually configured for KeepAlive owns its restart.
      try {
        if (!this._launchdKeepsAlive(label)) await this._spawnHandoff(label);
      } catch (err) {
        this.draining = false;
        if (this.orchestrator) this.orchestrator.stopping = false;
        this.logger?.warn('idle_auto_upgrade_helper_failed', {
          manual,
          label,
          error: err?.message || String(err)
        });
        return { ok: false, restarting: false, reason: 'helper-spawn-failed' };
      }
      if (disk.diskBuildId) {
        try {
          writeJsonAtomic(attemptFile, { fromBuildId: BUILD_ID, toBuildId: disk.diskBuildId, ts: Date.now() });
        } catch {}
      }
      this.logger?.info('idle_auto_upgrade', {
        manual,
        fromBuildId: BUILD_ID,
        toBuildId: disk.diskBuildId || '',
        label
      });
      const exitTimer = setTimeout(async () => {
        try { await this.stop(); } catch {}
        if (isEntry) process.exit(0);
      }, 150);
      if (typeof exitTimer.unref === 'function') exitTimer.unref();
      return {
        ok: true,
        restarting: true,
        fromBuildId: BUILD_ID,
        toBuildId: disk.diskBuildId || '',
        webConsoleMayDisconnect: (this.sseClients?.size || 0) > 0
      };
    } finally {
      this.upgradeInFlight = false;
    }
  }

  getStatus() {
    return this._buildStatusPayload();
  }

  async _buildStatusPayload() {
    const freshNav = this.pendingUiNav && (Date.now() - this.pendingUiNav.ts) < 10_000
      ? this.pendingUiNav
      : null;
    const failedWakeups = this.wakeupManager?.getFailedWakeups?.() || [];
    const nativePushAvailable = Boolean(this.wakeupManager?.isPushCapable?.());
    const diskBuild = this._readDiskBuildInfo();
    let armedBatchesCount = 0;
    for (const batch of this.wakeupManager?.batches?.values() || []) {
      if (batch.state === 'armed') armedBatchesCount += 1;
    }
    const fileSize = path => {
      try { return statSync(path).size; } catch { return 0; }
    };
    // Full recursive scans only run on demand via the trusted UI router.
    const cached = this.orchestrator?.storage?.cachedTotals;
    const storage = {
      worktreesBytes: cached?.worktreesBytes ?? null,
      worktreesCount: cached?.worktreesCount ?? null,
      reclaimableBackupsBytes: cached?.reclaimableBackupsBytes ?? null,
      dbBytes: fileSize(this.paths.stateDb),
      walBytes: fileSize(`${this.paths.stateDb}-wal`),
      backupBytes: 0,
      backupCount: 0,
      dailyBackupBytes: 0,
      dailyBackupCount: 0,
      migrationBackupBytes: 0,
      migrationBackupCount: 0
    };
    if (cached && this.orchestrator.storage.hasFreshSnapshot) {
      storage.dailyBackupBytes = cached.dailyBackupBytes;
      storage.dailyBackupCount = cached.dailyBackupCount;
      storage.migrationBackupBytes = cached.migrationBackupsBytes;
      storage.migrationBackupCount = cached.migrationBackupsCount;
      storage.backupBytes = cached.dailyBackupBytes + cached.reclaimableBackupsBytes;
      storage.backupCount = cached.dailyBackupCount + cached.reclaimableBackupsCount;
    } else {
      try {
        for (const entry of readdirSync(this.paths.backupsDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const isMigration = isMigrationBackupName(entry.name);
          const isDaily = Boolean(parseDailyBackupDay(entry.name));
          if (!isMigration && !isDaily) continue;
          const size = fileSize(join(this.paths.backupsDir, entry.name));
          storage.backupBytes += size;
          storage.backupCount += 1;
          if (isMigration) {
            storage.migrationBackupBytes += size;
            storage.migrationBackupCount += 1;
          } else {
            storage.dailyBackupBytes += size;
            storage.dailyBackupCount += 1;
          }
        }
      } catch {}
    }
    return {
      ok: true,
      installDir: getPluginRoot(),
      pid: process.pid,
      ownerEpoch: this.ownerEpoch,
      version: PLUGIN_VERSION,
      buildId: BUILD_ID,
      diskBuildId: diskBuild.diskBuildId,
      diskVersion: diskBuild.diskVersion,
      buildDrift: diskBuild.buildDrift,
      macAgentHost: this.macAgentController?.snapshot() ?? null,
      capabilities: SERVICE_CAPABILITIES,
      supportedMethods: [...SUPPORTED_UI_RPC_METHODS, 'macAgentHost.verify']
        .filter(m => m !== 'daemon.restartIfIdle' || this._canRestartService()),
      backendHealth: this.orchestrator?.getBackendHealth?.() || {},
      quotaDisplayMode: this.settingsStore?.get()?.global?.quotaDisplayMode === 'used' ? 'used' : 'remaining',
      maintenance: this.getMaintenanceHealth(),
      logPath: this.logger?.logPath || '',
      standalone:this.standalone,
      activeRuns: this.orchestrator?.activeRuns?.size ?? 0,
      settingsVersion: this.settingsStore?.get()?.version ?? 0,
      nativeWakeCapable: nativePushAvailable,
      wakeupCapability: { nativePushAvailable },
      failedWakeupsCount: failedWakeups.length,
      wakeup: { nativePushAvailable, failedWakeupsCount: failedWakeups.length, armedBatchesCount },
      storage,
      cdp: this.cdpBridge ? this.cdpBridge.getStatusSummary() : this.hosts?.leader?.cdp || { attachedTargets: 0, bundleHash: '', nativeUiVersion: null },
      modelCatalog: await this.orchestrator?.getModelCatalog?.() || MODEL_CATALOG,
      slots: typeof this.orchestrator?.getSlotSummary === 'function' ? this.orchestrator.getSlotSummary() : null,
      ...(freshNav ? { pendingUiNav: freshNav } : {})
    };
  }

  _serveStaticUiAsset(pathname, res, { headOnly = false } = {}) {
    const uiDir = join(getPluginRoot(), 'dist', 'ui');
    const isStandalonePage = pathname === '/console';
    const isEmbedPage = pathname === '/embed';
    const stripPreload = isStandalonePage || isEmbedPage;
    const files = {
      '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/console': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/embed': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/assets/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
      '/assets/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' }
    };
    const spec = files[pathname];
    if (!spec) return false;
    const fullPath = join(uiDir, spec.file);
    const csp = this._buildCspHeader({ standalone: isStandalonePage });
    if (!existsSync(fullPath)) {
      if (pathname === '/' || pathname === '/console' || pathname === '/embed') {
        const modeVal = isEmbedPage ? 'embed' : 'standalone';
        const preloadTag = stripPreload ? `<meta name="agy-console-mode" content="${modeVal}">` : '<script src="/preload.js"></script>';
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Tensa</title>${preloadTag}</head><body style="font-family:system-ui;padding:16px;"><h3>Tensa (${PLUGIN_VERSION})</h3><p>UI assets not built yet. Run <code>npm run build</code>.</p></body></html>`;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': csp
        });
        res.end(headOnly ? undefined : html);
        return true;
      }
      return false;
    }
    let content = readFileSync(fullPath);
    if (stripPreload) {
      // Strip sidecar_sdk preload.js so standalone/embed console NEVER gets shadowed by hostless window.sidecar.fetch!
      const modeVal = isEmbedPage ? 'embed' : 'standalone';
      const html = content
        .toString('utf8')
        .replace(/<script\b[^>]*\bsrc="\/preload\.js"[^>]*><\/script>/i, `<meta name="agy-console-mode" content="${modeVal}">`);
      content = Buffer.from(html, 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': spec.type,
      'Content-Length': String(content.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp
    });
    res.end(headOnly ? undefined : content);
    return true;
  }

  _handleOwnerSse(req, res, url, auth = null, filterRunSet = runIdSet(url.searchParams.getAll('runIds').join(','))) {
    const filterRunId = url.searchParams.get('runId') || '';
    const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;
    let cleaned = false;
    const batch = createWireBatch();
    let flushTimer = null;
    let unsub = () => {};
    let pingTimer = null;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.sseClients.delete(cleanup);
      try { unsub(); } catch {}
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    };

    const safeWrite = chunk => {
      if (cleaned || res.destroyed || res.writableEnded) {
        cleanup();
        return false;
      }
      if (auth?.isConsoleSession && !this._isConsoleTokenValid(auth.token)) {
        cleanup();
        return false;
      }
      if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        cleanup();
        try { res.destroy(); } catch {}
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': this._buildCspHeader()
    });
    safeWrite(`event: ready\ndata: ${JSON.stringify({ ownerEpoch: this.ownerEpoch, activeRuns: this.orchestrator?.activeRuns?.size ?? 0 })}\n\n`);

    const flush = () => {
      flushTimer = null;
      if (!batch.size || cleaned) return;
      safeWrite(`event: batch\ndata: ${JSON.stringify(batch.drain())}\n\n`);
    };

    unsub = this.eventBus.subscribe(msg => {
      if (cleaned || !matchesRunFilter(msg, filterRunId, filterRunSet)) return;
      if (batch.push(msg) >= WIRE_BATCH_MAX_ITEMS) {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        flush();
      } else if (!flushTimer) {
        flushTimer = setTimeout(flush, 50);
        if (typeof flushTimer.unref === 'function') flushTimer.unref();
      }
    });

    pingTimer = setInterval(() => {
      safeWrite(': ping\n\n');
    }, 15_000);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();

    this.sseClients.add(cleanup);
    req.once('close', cleanup);
    res.once('close', cleanup);
  }

  _proxySseToOwner(req, res, url, auth = null, filterRunSet = runIdSet(url.searchParams.getAll('runIds').join(','))) {
    const params = {
      runId: url.searchParams.get('runId') || '',
      runIds: filterRunSet ? [...filterRunSet].join(',') : ''
    };
    const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;
    const sock = net.createConnection(this.paths.daemonSock);
    const decoder = new StringDecoder('utf8');
    let buf = '';
    let headersSent = false;
    let cleaned = false;
    let pingTimer = null;

    const cleanup = (failStatus = 503, failMsg = 'Owner event stream unavailable') => {
      if (cleaned) return;
      cleaned = true;
      this.sseClients.delete(cleanup);
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      try { sock.destroy(); } catch {}
      if (!headersSent && !res.writableEnded) {
        try {
          res.writeHead(failStatus, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: failMsg }));
        } catch {}
      } else if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    };

    let handshakeTimer = setTimeout(() => {
      if (!headersSent) cleanup(503, 'Owner SSE handshake timed out');
    }, 10_000);
    if (typeof handshakeTimer.unref === 'function') handshakeTimer.unref();

    const safeWrite = chunk => {
      if (cleaned || res.destroyed || res.writableEnded) {
        cleanup();
        return false;
      }
      if (auth?.isConsoleSession && !this._isConsoleTokenValid(auth.token)) {
        cleanup();
        return false;
      }
      if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        cleanup();
        try { res.destroy(); } catch {}
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    let ownerEpoch = 0;
    this.sseClients.add(cleanup);
    req.once('close', () => cleanup());
    res.once('close', () => cleanup());

    sock.on('error', () => cleanup(503, 'Owner event stream unavailable'));
    sock.on('close', () => cleanup(503, 'Owner closed event stream before handshake'));
    sock.on('connect', () => {
      sock.write(JSON.stringify({ type: 'hello' }) + '\n');
    });
    sock.on('data', chunk => {
      buf += decoder.write(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'hello_ack') {
          if (!msg.ok) { cleanup(503, msg.error || 'Owner peer auth failed'); return; }
          ownerEpoch = msg.ownerEpoch || 0;
          sock.write(JSON.stringify({ id: 1, method: 'subscribe_events', params }) + '\n');
          continue;
        }
        if (msg.id === 1 && !headersSent) {
          if (!msg.ok) {
            cleanup(503, msg.error?.message || 'Owner rejected subscribe_events');
            return;
          }
          if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
          headersSent = true;
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            'Connection': 'keep-alive',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': this._buildCspHeader()
          });
          safeWrite(`event: ready\ndata: ${JSON.stringify({ ownerEpoch, proxied: true })}\n\n`);
          pingTimer = setInterval(() => safeWrite(': ping\n\n'), 15_000);
          if (typeof pingTimer.unref === 'function') pingTimer.unref();
          continue;
        }
        if (headersSent && msg.type === 'stream_batch' && Array.isArray(msg.items)) {
          safeWrite(`event: batch\ndata: ${JSON.stringify(msg.items)}\n\n`);
        }
      }
    });
  }

  async _startHttpServer() {
    this.httpServer = http.createServer(async (req, res) => {
      const tracked = req.method === 'POST';
      if (tracked) this.webRequests.add(res);
      try { return await this._handleHttp(req,res); }
      finally {
        if (tracked) {this.webRequests.delete(res);this.lastActivity=Date.now();}
      }
    });

    await new Promise((resolveListen, rejectListen) => {
      this.httpServer.once('error', rejectListen);
      this.httpServer.listen(this.webPort, '127.0.0.1', () => {
        const addr = this.httpServer.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.webPort;
        resolveListen();
      });
    });
  }

  async _pickDirectoryExclusive(signal) {
    if (this.pickingDirectory) {
      throw Object.assign(new Error('已有一个文件夹选择窗口打开。'), { code: 'picker-busy' });
    }
    this.pickingDirectory = true;
    try {
      return { path: await this._pickDirectory(signal) || '' };
    } catch (err) {
      if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return { path: '' };
      throw Object.assign(new Error('未能打开目录选择窗口，请重试或粘贴路径。'), { code: 'picker-failed' });
    } finally {
      this.pickingDirectory = false;
    }
  }

  _pickDirectory(signal) {
    const tensaLauncher = join(getPluginRoot(), 'dist', 'tensa-launcher');
    const launcherBin = existsSync(tensaLauncher)
      ? tensaLauncher
      : join(getPluginRoot(), 'dist', 'subagents-launcher');
    return new Promise((resolve, reject) => {
      execFile(launcherBin, ['--pick-directory'],
        {signal, timeout:300000, maxBuffer:16384, encoding:'utf8'}, (err, path) => {
          if (err) reject(err);
          else resolve(path);
        });
    });
  }

  async _handleHttp(req,res) {
      const url = new URL(req.url || '/', `http://127.0.0.1:${this.boundPort || 1}`);
      const sendJson = (status, obj) => {
        const body = Buffer.from(JSON.stringify(obj), 'utf8');
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(body.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': this._buildCspHeader()
        });
        res.end(body);
      };

      const sendApiError = (err, { allowConflictDetails = false } = {}) => {
        const isConflictCode = err?.code === 'cwd-write-conflict' || err?.code === 'quota-retry-conflict';
        const isCrossOwner = Boolean(err?.crossOwner || err?.conflict?.crossOwner);
        const safeConflict = isConflictCode && (allowConflictDetails || !isCrossOwner)
          ? sanitizeConflict(err?.conflict)
          : null;
        const message = isConflictCode && isCrossOwner && !allowConflictDetails
          ? (err?.code === 'cwd-write-conflict'
            ? '目标目录存在进行中的写入任务，请稍后重试或使用 worktree 隔离。'
            : '该源任务已存在冲突的额度重试记录，请检查后重试。')
          : (err?.message || err?.error || String(err));
        return sendJson(this._mapApiErrorStatus(err, 400), {
          error: message,
          code: err?.code || 'api-error',
          ...(safeConflict ? { conflict: safeConflict } : {}),
          ...(Array.isArray(err?.overlappingDirtyFiles) ? { overlappingDirtyFiles: err.overlappingDirtyFiles } : {}),
          ...(Array.isArray(err?.ignoredFiles) ? { ignoredFiles: err.ignoredFiles } : {}),
          ...(Number.isFinite(err?.ignoredFileCount) ? { ignoredFileCount: err.ignoredFileCount } : {}),
          ...(typeof err?.ignoredFilesTruncated === 'boolean' ? { ignoredFilesTruncated: err.ignoredFilesTruncated } : {}),
          ...(Number.isFinite(err?.targetDirtyCount) ? { targetDirtyCount: err.targetDirtyCount } : {}),
          ...(Number.isFinite(err?.retryAfterMs) ? { retryAfterMs: err.retryAfterMs } : {})
        });
      };
      const hostCheck = this._checkHostAndOrigin(req);
      if (!hostCheck.ok) {
        return sendJson(hostCheck.status, { error: hostCheck.error });
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(200, {
          status: 'ok',
          plugin: PLUGIN_ID,
          version: PLUGIN_VERSION,
          buildId: BUILD_ID,
          pid: process.pid,
          isOwner: this.isOwner,
          ownerEpoch: this.ownerEpoch,
          // Expose capability flags only. Keep session data and host identifiers on the authenticated link.
          ...(this.standalone && this.isOwner ? { readiness: this.hosts.readiness() } : {})
        });
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/preload.js') {
        const js = readSidecarPreload();
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(req.method === 'HEAD' ? undefined : js);
        return;
      }

      if (this.stopping || this.draining) {
        return sendJson(503, { error: 'Daemon is shutting down.', code: 'daemon-stopping' });
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && (
        url.pathname === '/'
        || url.pathname === '/console'
        || url.pathname === '/embed'
        || url.pathname === '/assets/app.js'
        || url.pathname === '/assets/app.css'
      )) {
        if (this._serveStaticUiAsset(url.pathname, res, { headOnly: req.method === 'HEAD' })) return;
        return sendJson(404, { error: 'Not found' });
      }

      // Tier 3 standalone console one-time URL fragment ticket exchange (strict exact same-port Origin only)
      if (req.method === 'POST' && url.pathname === '/api/console-exchange') {
        const strictCheck = this._checkHostAndOrigin(req, { strictSameOrigin: true });
        if (!strictCheck.ok) {
          return sendJson(strictCheck.status, { error: strictCheck.error, code: 'forbidden-origin' });
        }
        try {
          const body = await this._readJsonBody(req, 4096);
          const exchanged = this._exchangeConsoleTicket(body.ticket);
          if (!exchanged.ok) {
            return sendJson(401, { error: exchanged.error, code: 'invalid-console-ticket' });
          }
          return sendJson(200, exchanged);
        } catch (err) {
          const status = this._mapApiErrorStatus(err, 400);
          return sendJson(status, { error: err?.message || 'Invalid request', code: err?.code || 'bad-request' });
        }
      }

      const auth = this._checkHttpAuth(req);
      if (!auth.ok) {
        return sendJson(auth.status, { error: auth.error });
      }

      // Use the same owner-side lock as native UI RPC, including on proxy hosts.
      if (req.method === 'POST' && url.pathname === '/api/pick-directory') {
        const strict = this._checkHostAndOrigin(req, {strictSameOrigin:true});
        if (!strict.ok || !auth.isConsoleSession) return sendJson(403,{error:'请在本机工作台选择目录。'});
        const controller = new AbortController();
        const close = () => controller.abort();
        res.once('close', close);
        try {
          const result = this.isOwner ? await this._pickDirectoryExclusive(controller.signal)
            : await this._callOwnerUds('ui.rpc', { method: 'workspaces.pickDirectory' }, 305000);
          if (result.error) throw result;
          if (!res.destroyed) return sendJson(200, result);
        } catch (err) {
          if (!res.destroyed) return sendJson(err.code === 'picker-busy' ? 409 : 503, { error: err.error || err.message });
        } finally {
          res.off('close', close);
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/console-ticket') {
        if (auth.isConsoleSession) {
          return sendJson(403, { error: 'Standalone console sessions cannot mint new console tickets.', code: 'forbidden-nested-ticket' });
        }
        let body = {};
        try { body = await this._readJsonBody(req, 4096); } catch {}
        return sendJson(200, this._issueConsoleTicket({
          path: '/console',
          tab: typeof body.tab === 'string' ? body.tab : '',
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : (typeof body.session === 'string' ? body.session : ''),
          conversationId: typeof body.conversationId === 'string' ? body.conversationId : ''
        }));
      }

      if (req.method === 'POST' && url.pathname === '/api/runs') {
        try {
          const body = externalRunParams(await this._readJsonBody(req));
          const hostKind = auth.isConsoleSession ? 'workbench' : 'antigravity';
          const request = { method: 'runs.start', hostKind,
            params: { ...body, hostKind, waitMs: 0, notifyOnComplete: false } };
          const result = this.isOwner ? await this.uiRouter.invoke(request, { hostKind })
            : await this._callOwnerUds('ui.rpc', request, 60000);
          return result?.error ? sendApiError(result) : sendJson(200, result);
        } catch (err) {
          return sendApiError(err);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/rpc') {
        try {
          const body = await this._readJsonBody(req);
          const picker = body?.method === 'workspaces.pickDirectory';
          const connector = CONNECTOR_SETUP_METHODS.includes(body?.method);
          const switchAccount = body?.method === 'quota.awaitSwitch' || body?.method === 'quota.cancelAwaitSwitch';
          if ((picker || connector || switchAccount || ['attention.activateTarget', 'gemini.authorizeFolder', 'codex.history.inspect', 'codex.history.organize',
              'gemini.space.status', 'gemini.space.isolate', 'gemini.space.recall', 'claude.wake.status', 'claude.wake.set', 'codex.remind.status', 'codex.remind.set'].includes(body?.method)) &&
              (!auth.isConsoleSession || ((connector || switchAccount) && auth.embedded) || !this._checkHostAndOrigin(req, { strictSameOrigin: true }).ok)) {
            return sendJson(403, { error: '请在本机工作台执行此操作。', ...(connector && { code: 'forbidden-method' }) });
          }
          const hostKind = auth.isConsoleSession ? 'workbench' : 'antigravity';
          // Forward authenticated scope separately from any new-session preferences.
          const request = { ...body, hostKind };
          const result = this.isOwner ? await this.uiRouter.invoke(request, { hostKind, excludeWeb: res, isConsoleSession: auth.isConsoleSession })
            : await this._callOwnerUds('ui.rpc', request, spaceRpcTimeout(body) ??
              (picker ? 305000 : body?.method?.startsWith?.('storage.') ? 180000 : 60000));
          if (body?.method === 'macAgentHost.verify') return sendJson(200, result);
          return result?.error ? sendApiError(result, { allowConflictDetails: true }) : sendJson(200, result);
        } catch (err) {
          return sendApiError(err, { allowConflictDetails: true });
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/stream') {
        let runIds;
        try {
          runIds = runIdSet(url.searchParams.getAll('runIds').join(','));
        } catch (err) {
          return sendJson(400, { error: err.message, code: err.code });
        }
        return this.isOwner ? this._handleOwnerSse(req, res, url, auth, runIds)
          : this._proxySseToOwner(req, res, url, auth, runIds);
      }

      if (!this.isOwner) {
        return await this._proxyApiToOwner(req, res, url);
      }

      try {
        if (req.method === 'GET' && url.pathname === '/api/status') {
          return sendJson(200, await this._buildStatusPayload());
        }
        if (req.method === 'GET' && url.pathname === '/api/probes') {
          return sendJson(200, { probes: await this.orchestrator.probeBackends({ force: forceProbe(url) }) });
        }
        if (req.method === 'GET' && url.pathname === '/api/settings') {
          return sendJson(200, { settings: this.settingsStore.get(), tamperedAlert: this.settingsStore.tamperedAlert });
        }
        if (req.method === 'POST' && url.pathname === '/api/settings') {
          const body = await this._readJsonBody(req);
          const updated = this.settingsStore.update(body.patch || {}, body.expectedVersion);
          this.orchestrator.onSettingsUpdated(updated);
          await this.macAgentController?.onSettingsUpdated(updated);
          return sendJson(200, { settings: updated });
        }
        if (req.method === 'GET' && url.pathname === '/api/sessions') {
          const data = await this.orchestrator.list({
            conversationId: url.searchParams.get('conversationId') || '',
            status: url.searchParams.get('status') || '',
            backend: url.searchParams.get('backend') || '',
            query: url.searchParams.get('query') || '',
            limit: url.searchParams.get('limit') ?? 30,
            cursor: url.searchParams.get('cursor') || ''
          });
          return sendJson(200, data);
        }
        const sessMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
        if (req.method === 'GET' && sessMatch) {
          return sendJson(200, await this.orchestrator.getSessionDetail({ sessionId: sessMatch[1] }));
        }
        const forkMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/fork$/.exec(url.pathname);
        if (req.method === 'POST' && forkMatch) {
          const body = await this._readJsonBody(req);
          return sendJson(200, await this.orchestrator.fork({ ...externalRunParams(body), sessionId: forkMatch[1], notifyOnComplete: false }));
        }
        const archiveMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/archive$/.exec(url.pathname);
        if (req.method === 'POST' && archiveMatch) {
          const body = await this._readJsonBody(req);
          return sendJson(200, await this.orchestrator.archiveSession({
            sessionId: archiveMatch[1],
            archived: body.archived
          }));
        }
        const wtInspectMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/worktree$/.exec(url.pathname);
        if (req.method === 'GET' && wtInspectMatch) {
          return sendJson(200, await this.orchestrator.inspectWorktree({
            sessionId: wtInspectMatch[1],
            offset: Number(url.searchParams.get('offset') || 0),
            limit: Number(url.searchParams.get('limit') || 32_768),
            expectedSnapshotHash: url.searchParams.get('expectedSnapshotHash') || ''
          }));
        }
        const wtApplyMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/worktree\/apply$/.exec(url.pathname);
        if (req.method === 'POST' && wtApplyMatch) {
          const body = await this._readJsonBody(req);
          return sendJson(200, await this.orchestrator.applyWorktree({ ...body, sessionId: wtApplyMatch[1] }));
        }
        const wtCleanMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/worktree\/cleanup$/.exec(url.pathname);
        if (req.method === 'POST' && wtCleanMatch) {
          const body = await this._readJsonBody(req);
          return sendJson(200, await this.orchestrator.cleanupWorktree({ ...body, sessionId: wtCleanMatch[1] }));
        }
        const evMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/events$/.exec(url.pathname);
        if (req.method === 'GET' && evMatch) {
          const events = await this.orchestrator.getRunEvents({
            runId: evMatch[1],
            sinceSeq: Number(url.searchParams.get('sinceSeq') || 0)
          });
          return sendJson(200, { runId: evMatch[1], events });
        }
        const outMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/output$/.exec(url.pathname);
        if (req.method === 'GET' && outMatch) {
          const data = await this.orchestrator.read({
            runId: outMatch[1],
            section: 'output',
            offset: Number(url.searchParams.get('offset') || 0),
            limit: Number(url.searchParams.get('limit') || 16_384)
          });
          return sendJson(200, data);
        }
        const diffMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/diff$/.exec(url.pathname);
        if (req.method === 'GET' && diffMatch) {
          const data = await this.orchestrator.read({
            runId: diffMatch[1],
            section: 'diff',
            offset: Number(url.searchParams.get('offset') || 0),
            limit: Number(url.searchParams.get('limit') || 32_768)
          });
          return sendJson(200, data);
        }
        const abortMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/abort$/.exec(url.pathname);
        if (req.method === 'POST' && abortMatch) {
          return sendJson(200, await this.orchestrator.abort({ runId: abortMatch[1], pauseQueue: true }));
        }
        return sendJson(404, { error: 'Not found' });
      } catch (err) {
        return sendApiError(err);
      }
  }

  _readJsonBody(req, maxBytes = 1024 * 1024) {
    return new Promise((resolveBody, rejectBody) => {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      req.on('data', chunk => {
        if (tooLarge) return;
        total += chunk.length;
        if (total > maxBytes) {
          tooLarge = true;
          chunks.length = 0;
          const e = new Error('Request body too large.');
          e.code = 'body-too-large';
          e.isBadRequest = true;
          rejectBody(e);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) return;
        try {
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          resolveBody(raw ? JSON.parse(raw) : {});
        } catch (err) {
          const e = new Error(`Invalid JSON body: ${err.message}`);
          e.code = 'invalid-json-body';
          e.isBadRequest = true;
          rejectBody(e);
        }
      });
      req.on('error', err => {
        if (!tooLarge) rejectBody(err);
      });
    });
  }

  async _proxyApiToOwner(req, res, url) {
    const sendJson = (status, obj) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': this._buildCspHeader()
      });
      res.end(body);
    };
    if (!existsSync(this.paths.daemonSock)) {
      return sendJson(503, { error: 'Owner daemon is unavailable; retry shortly.' });
    }
    try {
      let method = '';
      let params = {};
      const sessMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
      const forkMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/fork$/.exec(url.pathname);
      const wtInspectMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/worktree$/.exec(url.pathname);
      const wtApplyMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/worktree\/apply$/.exec(url.pathname);
      const wtCleanMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/worktree\/cleanup$/.exec(url.pathname);
      const archiveMatch = /^\/api\/sessions\/([A-Za-z0-9_.-]+)\/archive$/.exec(url.pathname);
      const evMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/events$/.exec(url.pathname);
      const outMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/output$/.exec(url.pathname);
      const diffMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/diff$/.exec(url.pathname);
      const abortMatch = /^\/api\/runs\/([A-Za-z0-9_.-]+)\/abort$/.exec(url.pathname);

      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        method = 'subagent_list';
        params = {
          conversationId: url.searchParams.get('conversationId') || '',
          status: url.searchParams.get('status') || '',
          backend: url.searchParams.get('backend') || '',
          query: url.searchParams.get('query') || '',
          limit: url.searchParams.get('limit') ?? 30,
          cursor: url.searchParams.get('cursor') || ''
        };
      } else if (req.method === 'GET' && sessMatch) {
        method = 'get_session_detail';
        params = { sessionId: sessMatch[1] };
      } else if (req.method === 'POST' && forkMatch) {
        method = 'subagent_fork';
        params = { ...(await this._readJsonBody(req)), sessionId: forkMatch[1], notifyOnComplete: false };
      } else if (req.method === 'POST' && archiveMatch) {
        method = 'archive_session';
        const body = await this._readJsonBody(req);
        params = { sessionId: archiveMatch[1], archived: body.archived };
      } else if (req.method === 'GET' && wtInspectMatch) {
        method = 'inspect_worktree';
        params = {
          sessionId: wtInspectMatch[1],
          offset: Number(url.searchParams.get('offset') || 0),
          limit: Number(url.searchParams.get('limit') || 32_768),
          expectedSnapshotHash: url.searchParams.get('expectedSnapshotHash') || ''
        };
      } else if (req.method === 'POST' && wtApplyMatch) {
        method = 'apply_worktree';
        params = { ...(await this._readJsonBody(req)), sessionId: wtApplyMatch[1] };
      } else if (req.method === 'POST' && wtCleanMatch) {
        method = 'cleanup_worktree';
        params = { ...(await this._readJsonBody(req)), sessionId: wtCleanMatch[1] };
      } else if (req.method === 'GET' && evMatch) {
        method = 'get_run_events';
        params = { runId: evMatch[1], sinceSeq: Number(url.searchParams.get('sinceSeq') || 0) };
      } else if (req.method === 'GET' && outMatch) {
        method = 'subagent_read';
        params = { runId: outMatch[1], section: 'output', offset: Number(url.searchParams.get('offset') || 0), limit: Number(url.searchParams.get('limit') || 16_384) };
      } else if (req.method === 'GET' && diffMatch) {
        method = 'subagent_read';
        params = { runId: diffMatch[1], section: 'diff', offset: Number(url.searchParams.get('offset') || 0), limit: Number(url.searchParams.get('limit') || 32_768) };
      } else if (req.method === 'POST' && abortMatch) {
        method = 'subagent_abort';
        params = { runId: abortMatch[1], pauseQueue: true };
      } else if (req.method === 'GET' && url.pathname === '/api/probes') {
        method = 'probe_backends';
        params = { force: forceProbe(url) };
      } else if (req.method === 'GET' && url.pathname === '/api/settings') {
        method = 'get_settings';
      } else if (req.method === 'POST' && url.pathname === '/api/settings') {
        method = 'update_settings';
        params = await this._readJsonBody(req);
      } else if (req.method === 'GET' && url.pathname === '/api/status') {
        method = 'daemon_status';
      } else {
        return sendJson(404, { error: 'Not found' });
      }
      const longMethods = new Set([
        'inspect_worktree',
        'apply_worktree',
        'cleanup_worktree',
        'probe_backends',
        'subagent_run',
        'subagent_fork'
      ]);
      const result = await this._callOwnerUds(method, params, longMethods.has(method) ? 60_000 : 15_000);
      return sendJson(200, result);
    } catch (err) {
      const fallbackStatus = (err?.isRpcError || err?.isBadRequest) ? 400 : 503;
      const status = this._mapApiErrorStatus(err, fallbackStatus);
      const isConflictCode = err?.code === 'cwd-write-conflict' || err?.code === 'quota-retry-conflict';
      const isCrossOwner = Boolean(err?.crossOwner || err?.conflict?.crossOwner);
      const safeConflict = isConflictCode && !isCrossOwner ? sanitizeConflict(err?.conflict) : null;
      const message = isConflictCode && isCrossOwner
        ? (err?.code === 'cwd-write-conflict'
          ? '目标目录存在进行中的写入任务，请稍后重试或使用 worktree 隔离。'
          : '该源任务已存在冲突的额度重试记录，请检查后重试。')
        : (err?.message || 'Proxy to Owner failed');
      return sendJson(status, {
        error: message,
        code: err?.code || 'proxy-error',
        ...(safeConflict ? { conflict: safeConflict } : {}),
        ...(Number.isFinite(err?.retryAfterMs) ? { retryAfterMs: err.retryAfterMs } : {}),
        ...(Array.isArray(err?.overlappingDirtyFiles) ? { overlappingDirtyFiles: err.overlappingDirtyFiles } : {}),
        ...(Array.isArray(err?.ignoredFiles) ? { ignoredFiles: err.ignoredFiles } : {}),
        ...(Number.isFinite(err?.ignoredFileCount) ? { ignoredFileCount: err.ignoredFileCount } : {}),
        ...(typeof err?.ignoredFilesTruncated === 'boolean' ? { ignoredFilesTruncated: err.ignoredFilesTruncated } : {}),
        ...(Number.isFinite(err?.targetDirtyCount) ? { targetDirtyCount: err.targetDirtyCount } : {})
      });
    }
  }

  _callOwnerUds(method, params = {}, timeoutMs = 15_000) {
    return new Promise((resolveRpc, rejectRpc) => {
      const sock = net.createConnection(this.paths.daemonSock);
      const decoder = new StringDecoder('utf8');
      let buf = '';
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        try { sock.end(); } catch {}
        if (err) rejectRpc(err);
        else resolveRpc(val);
      };
      sock.setTimeout(timeoutMs, () => {
        const te = new Error(`UDS proxy timeout after ${timeoutMs}ms`);
        te.code = 'proxy-timeout';
        done(te);
      });
      sock.on('error', err => done(err));
      sock.once('end', () => done(new Error('Owner closed UDS connection before replying')));
      sock.once('close', () => done(new Error('Owner closed UDS connection before replying')));
      sock.on('connect', () => {
        // No client-declared PID or proxy flags needed — server verifies kernel LOCAL_PEERPID directly.
        sock.write(JSON.stringify({ type: 'hello' }) + '\n');
      });
      sock.on('data', chunk => {
        buf += decoder.write(chunk);
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.type === 'hello_ack') {
              if (!msg.ok) return done(new Error(msg.error || 'Peer auth failed'));
              try {
                assertTemplateCapability(msg.capabilities, method, params);
                assertMemoryIsolationCapability(msg.capabilities, method, params);
              } catch (err) { return done(err); }
              if (msg.capabilities?.handoffV1 !== true && requiresHandoffV1(method, params)) {
                return done(Object.assign(new Error('当前服务版本不支持交接，请更新并重启服务。'),
                  { code: 'handoff-backend-incompatible' }));
              }
              if (msg.capabilities?.verificationV1 !== true && requiresVerificationV1(method, params)) {
                return done(Object.assign(new Error('当前服务版本不支持验证，请更新并重启服务。'),
                  { code: 'verify-backend-incompatible' }));
              }
              sock.write(JSON.stringify({ id: 1, method, params }) + '\n');
              continue;
            }
            if (msg.id === 1) {
              if (msg.ok) return done(null, msg.result);
              const e = new Error(msg.error?.message || 'RPC error');
              e.code = msg.error?.code || 'rpc-error';
              e.isRpcError = true;
              if (Number.isFinite(msg.error?.retryAfterMs)) e.retryAfterMs = msg.error.retryAfterMs;
              if (Array.isArray(msg.error?.overlappingDirtyFiles)) {
                e.overlappingDirtyFiles = msg.error.overlappingDirtyFiles;
              }
              if (Array.isArray(msg.error?.ignoredFiles)) {
                e.ignoredFiles = msg.error.ignoredFiles;
              }
              if (Number.isFinite(msg.error?.ignoredFileCount)) {
                e.ignoredFileCount = msg.error.ignoredFileCount;
              }
              if (typeof msg.error?.ignoredFilesTruncated === 'boolean') {
                e.ignoredFilesTruncated = msg.error.ignoredFilesTruncated;
              }
              if (Number.isFinite(msg.error?.targetDirtyCount)) {
                e.targetDirtyCount = msg.error.targetDirtyCount;
              }
              if (msg.error?.conflict && typeof msg.error.conflict === 'object') {
                e.conflict = sanitizeConflict(msg.error.conflict) || undefined;
              }
              return done(e);
            }
          } catch {}
        }
      });
    });
  }

  _scheduleTakeoverPoll() {
    if (this.takeoverTimer || this.stopping) return;
    this.takeoverTimer = setInterval(() => {
      if (this.stopping || this.switching || this.managedSidecar || this.isOwner || this.takeoverInFlight) return;
      this._tryBecomeOwner().then(acquired => {
        if (acquired && this.takeoverTimer) {
          clearInterval(this.takeoverTimer);
          this.takeoverTimer = null;
        }
      }).catch(err => {
        process.stderr.write(`[tensad] takeover attempt failed: ${err?.message || err}\n`);
        if (err?.code === 'schema-version-too-new') {
          clearInterval(this.takeoverTimer);
          this.takeoverTimer = null;
        }
      });
    }, 1000);
    if (typeof this.takeoverTimer.unref === 'function') this.takeoverTimer.unref();
  }

  async _tryBecomeOwner() {
    if (this.isOwner || this.takeoverInFlight || this.stopping) return this.isOwner;
    this.takeoverInFlight = true;
    try {
      const lockRes = this.ownerLock.tryAcquire();
      if (!lockRes.acquired) return false;

      this.ownerEpoch = lockRes.ownerEpoch;
      try {
        if (existsSync(this.paths.daemonSock)) {
          unlinkSync(this.paths.daemonSock);
        }

        this.db = new DbClient({
          dbPath: this.paths.stateDb,
          backupsDir: this.paths.backupsDir
        });
        await this.db.start();

        this.claudeNotifications = createClaudeNotifications({ db: this.db, paths: this.paths,
          isAwaitingSwitch: id => this.orchestrator?.quotaSwitch?.intents.has(id) === true, settingsPath: join(this.homeDir, '.claude/settings.json') });
        this.codexNotifications = createCodexNotifications({ db: this.db, paths: this.paths });
        const notifications = [this.claudeNotifications, this.codexNotifications];
        for (const store of notifications) {
          try {
            store.gc();
            await store.rebuildHints();
          } catch {}
        }
        const refreshNotification = id => {
          for (const store of notifications) void store.onTerminal(id).catch(() => {});
        };
        this.eventBus = new EventBus(this.db, { onHoldReleased: refreshNotification });
        this.eventBus.subscribe(msg => {
          if (msg.kind === 'quota_switch_changed') this.claudeNotifications.lookAgain();
          if (msg.kind === 'run_status' && TERMINAL_RUN_STATUSES.has(msg.status))
            refreshNotification(msg.runId);
        });
        this.settingsStore = new SettingsStore(this.paths.settingsJson);
        this.wakeupManager = new WakeupManager({ paths: this.paths });
        if (this.standalone) {
          this.hosts = new HostRegistry(this);
          this.wakeupManager.courier = this.hosts;
        }

        const initialSettings = this.settingsStore.get();
        const macHostModeEnv = process.env.TENSA_MAC_HOST_MODE || process.env.AGY_SUBAGENTS_MAC_HOST_MODE;
        this.macAgentHost = createBuiltinMacAgentHost({
          dataPaths: this.paths, homeDir: this.homeDir, ownerLock: this.ownerLock, ownerEpoch: this.ownerEpoch,
          useLegacyBridgeDir: Boolean(initialSettings?.platforms?.['gemini-desktop']?.useLegacyBridgeDir),
          legacyBridgeDir: this.paths.legacyBridgeDir,
          persistent: this.standalone, isDraining: () => this.draining || this.stopping
        });
        this.macAgentController = new MacAgentHostController({
          builtinHost: this.macAgentHost, homeDir: this.homeDir, enabled: this.enableMacAgentHost,
          env: macHostModeEnv ? { ...process.env, AGY_SUBAGENTS_MAC_HOST_MODE: macHostModeEnv } : process.env
        });
        await this.macAgentController.onSettingsUpdated(initialSettings);
        const backends = this.customBackends || {
          claude: createClaudeBackend({ paths: this.paths }),
          codex: createCodexBackend({ paths: this.paths }),
          'gemini-desktop': createGeminiDesktopBackend({
            paths: this.paths, logger: this.logger, adminClient: this.macAgentController, hostController: this.macAgentController
          }),
          agy: createAgyBackend({ paths: this.paths }),
          'direct-api': createDirectApiBackend()
        };

        this.orchestrator = new Orchestrator({
          persistQuotaState: true,
          onQuotaStateChange: () => this.uiRouter?.scheduleSnapshotPush?.(),
          desktopNotifier: createDesktopNotifier({ settingsStore: this.settingsStore }),
          db: this.db,
          eventBus: this.eventBus,
          settingsStore: this.settingsStore,
          wakeupManager: this.wakeupManager,
          backends,
          paths: this.paths,
          logger: this.logger
        });

        this.hostNativeSubagents = createHostNativeSubagents({
          paths: this.paths, homeDir: this.homeDir, onScanComplete: () => this.uiRouter?.scheduleSnapshotPush()
        });
        this.uiRouter = new OwnerUiRouter({
          serviceCapabilities: SERVICE_CAPABILITIES,
          macAgentController: this.macAgentController,
          homeDir: this.homeDir,
          hostNativeSubagents: this.hostNativeSubagents,
          orchestrator:this.orchestrator, settingsStore:this.settingsStore,
          buildStatusPayload: () => this.getStatus(),
          pickDirectory: signal => this._pickDirectoryExclusive(signal),
          requestIdleRestart: opts => this._maybeAutoUpgradeOnIdle({ manual: true, ...opts }),
          onChange:() => {
            this.hosts?.leader?.send({type:'host_push',method:'ui.refresh',epoch:this.ownerEpoch});
            this.cdpBridge?.scheduleSnapshotPush();
          }
        });
        const recover = await this.orchestrator.reconcileOrphans({ deferSlowRecovery: true });
        await this._startUdsServer();

        writeJsonAtomic(this.paths.daemonJson, {
          pid: process.pid,
          startTime: this.startTime,
          startUs: kernelProcessInfo(process.pid)?.startUs,
          ownerEpoch: this.ownerEpoch,
          socketPath: this.paths.daemonSock,
          webPort: this.boundPort, standalone: this.standalone,
          version: PLUGIN_VERSION,
          buildId: BUILD_ID
        });
        this.logger?.info('owner_acquired', { pid: process.pid, standalone: this.standalone, webPort: this.boundPort });

        this.isOwner = true;
        this.orchestrator?.quotaGuard?.refreshStaleQuotaOnStartup?.();
        this.orphanRecoveryPromise = recover().catch(err => {
          process.stderr.write(`[tensad] orphan recovery failed: ${err?.code || 'recovery-error'}\n`);
        });
        this._startMaintenanceTimer();
        if (!this.standalone && this.enableCdpBridge && !this.cdpBridge) {
          this.cdpBridge = new OwnerCdpBridge({
            ownerRouter: this.uiRouter,
            homeDir: this.homeDir,
            hostNativeSubagents: this.hostNativeSubagents,
            orchestrator: this.orchestrator,
            eventBus: this.eventBus,
            settingsStore: this.settingsStore,
            dataDir: this.paths.root,
            excludePort: this.boundPort,
            buildStatusPayload: () => this.getStatus(),
            pickDirectory: signal => this._pickDirectoryExclusive(signal),
            requestIdleRestart: opts => this._maybeAutoUpgradeOnIdle({ manual: true, ...opts }),
            issueEmbedTicket: opts => this._issueConsoleTicket({ path: '/embed', ...opts }),
            navigateNativeUi: nav => this.navigateNativeUi(nav)
          });
          this.cdpBridge.start();
        }
        return true;
      } catch (err) {
        await this._releaseOwnerResources();
        throw err;
      }
    } finally {
      this.takeoverInFlight = false;
    }
  }

  /** Notes how fast each panel was ready, and once per start what its host lets it do. Without tool calls, stopping and follow-ups are off there. */
  _notePanel(hostKind, { write, fullscreen, act, readyMs, ...marks }) {
    if (readyMs !== undefined) this.logger?.info?.('panel_ready', { hostKind, ms: readyMs, ...marks });
    const key = `${hostKind}:${write}:${fullscreen}:${act}`;
    if ((this._panelsNoted ??= new Set()).has(key)) return;
    this._panelsNoted.add(key);
    this.logger?.info?.('panel_connected', { hostKind, canCallTools: write, fullscreen, panelAction: act });
  }

  getMaintenanceHealth() {
    return structuredClone(this.maintenanceHealth);
  }

  async runMaintenanceCycle() {
    const steps = [
      ['settingsIntegrity', () => this.settingsStore?.checkDiskIntegrity()],
      ['macBridgeIntegrity', () => this.macAgentHost?.running ? this.macAgentHost.ensureBridgeArtifacts({ repair: true }) : { ok: true }],
      ['shardedGc', () => this.db?.call('runShardedGc', { batchSize: 500 })],
      ['geminiGc', () => this._runGeminiGc()],
      ['worktreeSweep', () => this._runWorktreeSweep()],
      ['checkpoint', () => this.db?.call('checkpoint', {
        mode: this.orchestrator?.activeRuns?.size === 0 ? 'TRUNCATE' : 'PASSIVE'
      })],
      ['dailyBackup', () => this._runDailyBackup()]
    ];
    const health = this.maintenanceHealth;
    health.lastRunAt = Date.now();
    let failed = false;
    for (const [step, run] of steps) {
      try {
        const result = await run();
        if (result === false || result?.ok === false) {
          throw new Error(result?.error || result?.reason || `${step} failed`);
        }
      } catch (err) {
        failed = true;
        const error = {
          step, code: redactText(String(err?.code || 'maintenance-error')).slice(0, 80),
          message: redactText(String(err?.message || err)).slice(0, 300).toWellFormed(), at: Date.now()
        };
        health.lastError = error;
        health.recentErrors.push(error);
        if (health.recentErrors.length > 5) health.recentErrors.shift();
        this.logger?.warn?.('maintenance_step_failed', error);
      }
    }
    if (failed) health.consecutiveFailures++;
    else {
      health.lastOkAt = Date.now();
      health.consecutiveFailures = 0;
      health.lastError = null;
    }
    return this.getMaintenanceHealth();
  }

  _startMaintenanceTimer() {
    if (this.maintenanceTimer) return;
    const tick = async () => {
      if (!this.isOwner || this.stopping || this.maintenanceRunning) return;
      this.maintenanceRunning = true;
      try { await this.runMaintenanceCycle(); }
      finally { this.maintenanceRunning = false; }
    };
    this.firstMaintenanceTimer = setTimeout(tick, 120_000).unref();
    this.maintenanceTimer = setInterval(tick, 15 * 60_000);
    this.maintenanceTimer.unref?.();
  }

  async _runWorktreeSweep() {
    const orch = this.orchestrator;
    if (!orch?.cleanupWorktree || !this.isOwner || this.stopping) return;
    const cutoff = Date.now() - 24 * 60 * 60_000;
    let failure;
    for (const row of await this.db.call('listActiveWorktrees')) {
      if (this.stopping || !this.isOwner || orch !== this.orchestrator) break;
      const sessionId = row.session_id;
      if (row.status === 'cleaned' || orch.activeSessionRuns.has(sessionId) || orch.startingSessionRuns.has(sessionId)
          || orch.worktreeOpsInFlight.has(sessionId)) continue;
      try {
        const session = await this.db.call('getSession', { sessionId });
        const wt = session?.worktree;
        if (!wt || wt.status === 'cleaned') continue;
        const applied = ['applied', 'merged'].includes(wt.status);
        const idleSince = Math.max(wt.updated_at, session.updatedAt);
        if (!applied && !(session.worktreeReview?.files === 0 && idleSince < cutoff)) continue;
        if (this.stopping || !this.isOwner || orch !== this.orchestrator) break;
        // Eligibility is a hint. Cleanup reseals under the repository lock.
        await orch.cleanupWorktree({ sessionId, force: false });
      } catch (err) {
        if (!['worktree-unmerged-changes', 'worktree-ignored-files', 'session-busy'].includes(err.code)) failure ??= err;
      }
    }
    if (failure) throw failure;
  }

  async _runGeminiGc() {
    const gemini = this.orchestrator?.backends?.['gemini-desktop'];
    if (!gemini?.gcExpiredArtifacts) return;
    const protection = await this.db.call('getGeminiGcProtection');
    if (this.stopping || !this.isOwner) return;
    const sessions = new Set([...protection.protectedSessionIds, ...this.orchestrator.startingSessionRuns]);
    const runs = new Set(protection.protectedRunIds);
    for (const [runId, run] of this.orchestrator.activeRuns) {
      if (run.backend !== 'gemini-desktop') continue;
      sessions.add(run.sessionId);
      if (run.status === 'cancel_unconfirmed') runs.add(runId);
    }
    for (const [runId, run] of this.orchestrator.unconfirmedRunsMeta) {
      if (run.backend !== 'gemini-desktop') continue;
      sessions.add(run.sessionId);
      runs.add(runId);
    }
    return gemini.gcExpiredArtifacts({
      retentionDays: 7,
      protectedSessionIds: [...sessions],
      protectedRunIds: [...runs]
    });
  }

  async _runDailyBackup() {
    const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    if (this.lastBackupDay === today || this.backupInFlight || !this.db) return;

    ensurePrivateDir(this.paths.backupsDir);
    const hasBackup = readdirSync(this.paths.backupsDir, { withFileTypes: true }).some(entry =>
      entry.isFile() && parseDailyBackupDay(entry.name) === today);
    if (hasBackup) {
      this.lastBackupDay = today;
      return;
    }

    this.backupInFlight = true;
    try {
      const result = await this.db.call('runBackup', { keep: LIMITS.BACKUP_RETENTION_DAYS });
      if (result?.ok) this.lastBackupDay = today;
      return result;
    } finally {
      this.backupInFlight = false;
    }
  }

  async _startUdsServer() {
    this.udsServer = net.createServer(socket => {
      this.lastActivity = Date.now();
      this.udsSockets.add(socket);
      socket.once('close', () => { this.udsSockets.delete(socket); this.lastActivity = Date.now(); });
      this._handleUdsConnection(socket);
    });
    await new Promise((resolveSock, rejectSock) => {
      this.udsServer.once('error', rejectSock);
      this.udsServer.listen(this.paths.daemonSock, () => {
        try { chmodSync(this.paths.daemonSock, 0o600); }
        catch (err) {
          this.udsServer.close();
          return rejectSock(err);
        }
        resolveSock();
      });
    });
  }

  _handleUdsConnection(socket) {
    let authenticated = false;
    const deadline = setTimeout(() => socket.destroy(), 10000).unref();
    socket.once('close', () => clearTimeout(deadline));
    let peer;
    const connectionId = randomBytes(12).toString('hex');
    let authQueue = Promise.resolve();
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let bufferBytes = 0;
    const activeWaitIds = new Set();
    const cancelledWaitIds = new Set();

    const sendLine = obj => {
      if (socket.destroyed || !socket.writable) return;
      const writeLimit = LIMITS.MAX_UDS_WRITE_BUFFER_BYTES || 16 * 1024 * 1024;
      if (socket.writableLength > writeLimit) {
        this.logger?.warn?.('uds_backpressure_drop', {
          writableLength: socket.writableLength,
          limit: writeLimit,
          peerPid: peer?.pid || 0,
          role: peer?.role || ''
        });
        try { socket.destroy(); } catch {}
        return;
      }
      try { socket.write(JSON.stringify(obj) + '\n'); } catch {}
    };

    const cleanupWaits = () => {
      for (const wid of activeWaitIds) {
        cancelledWaitIds.add(wid);
        this.orchestrator?.cancelWait(wid);
      }
      activeWaitIds.clear();
      this.claudeNotifications?.lookAgain?.();
    };

    socket.on('close', cleanupWaits);
    socket.on('error', cleanupWaits);

    socket.on('data', chunk => {
      bufferBytes += chunk.length;
      if (bufferBytes > LIMITS.MAX_MCP_FRAME_BYTES) {
        sendLine({ type: 'error', error: 'Frame exceeds byte limit.' });
        socket.destroy();
        return;
      }
      buffer += decoder.write(chunk);
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const rawLine = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        bufferBytes = Buffer.byteLength(buffer, 'utf8');
        if (!rawLine) continue;
        let msg;
        try {
          msg = JSON.parse(rawLine);
        } catch {
          sendLine({ id: null, ok: false, error: { code: 'invalid-json', message: 'Invalid JSON frame.' } });
          continue;
        }
        const dispatch = () => this._processUdsMessage(msg, {
          socket,
          isAuthenticated: () => authenticated,
          connectionId,
          getRole: () => peer?.role,
          getPeer: () => peer,
          setAuthenticated: verified => { clearTimeout(deadline); authenticated = true; peer = verified; },
          activeWaitIds,
          cancelledWaitIds,
          sendLine
        }).catch(err => {
          sendLine({
            id: msg?.id ?? null,
            ok: false,
            error: { code: err?.code || 'internal-error', message: err?.message || String(err) }
          });
        });

        if (!authenticated) {
          authQueue = authQueue.then(dispatch);
        } else {
          dispatch();
        }
      }
    });
  }

  _isMethodAllowedForRole(role, method) {
    if (role === 'cli-wait') return method === 'runs.watch' || method === 'runs.watchCancel';
    if (role === 'codex-hook') return method === 'notifications.claim' || method === 'notifications.ack';
    if (role === 'claude-hook') return ['notifications.claim', 'notifications.wait', 'notifications.ack'].includes(method);
    if (role === 'mcp') return MCP_ALLOWED_METHODS.has(method);
    if (role === 'sidecar-proxy') return PROXY_ALLOWED_METHODS.has(method);
    if (role === 'test') return TEST_ALLOWED_METHODS.has(method);
    return false;
  }

  async _processUdsMessage(msg, ctx) {
    if (!ctx.isAuthenticated()) {
      if (msg?.type !== 'hello') {
        ctx.sendLine({ type: 'hello_ack', ok: false, error: 'First UDS message must be hello.' });
        ctx.socket.destroy();
        return;
      }
      const blockedGroups = new Set(this.macAgentHost?.activeProcessGroups());
      for (const runs of [this.orchestrator.activeRuns, this.orchestrator.unconfirmedRunsMeta]) {
        for (const run of runs.values()) if (run.pgid > 1) blockedGroups.add(run.pgid);
      }
      const verify = await verifyUdsSocketPeer(ctx.socket, {
        allowTestPeers: this.allowTestPeers, universal: this.universal, blockedGroups
      });
      const restricted = isRestrictedRole(verify.role);
      if (!verify.ok || ((restricted || msg.role !== undefined) && msg.role !== verify.role)) {
        ctx.sendLine({ type: 'hello_ack', ok: false, error: verify.reason || 'Role mismatch.' });
        ctx.socket.destroy();
        return;
      }
      ctx.setAuthenticated(verify);
      ctx.sendLine({ type: 'hello_ack', ok: true, role: verify.role, capabilities: { ...SERVICE_CAPABILITIES, memoryIsolationV1: true, verificationV1: true, handoffV1: true, watchV1: true, claudeNotificationsV1: true, codexNotificationsV1: true, claudeRewakeV1: true }, ownerEpoch: this.ownerEpoch, buildId: BUILD_ID, version: PLUGIN_VERSION });
      return;
    }

    if (this.stopping || this.draining) {
      ctx.sendLine({ id: msg?.id ?? null, ok: false, error: { code: 'daemon-stopping', message: 'Daemon is shutting down.' } });
      return;
    }

    const { id, method } = msg;
    let params = msg.params ?? {};
    if (!this._isMethodAllowedForRole(ctx.getRole(), method)) {
      ctx.sendLine({
        id,
        ok: false,
        error: { code: 'forbidden-method', message: `Role "${ctx.getRole()}" is not permitted to invoke "${method}".` }
      });
      return;
    }

    let rpcResolve;
    const rpcDone = new Promise(r => { rpcResolve = r; });
    // An infinite read-only watch must not prevent a service restart.
    if (method !== 'runs.watch' && method !== 'notifications.wait') this.inFlightRpcs.add(rpcDone);
    try {
      let terminalRead = false;
      const peer = ctx.getRole() === 'mcp' ? ctx.getPeer() : null;
      // Only the authenticated role or MCP host selects a store. Ignore any ownerKey in the request.
      const notifications = ctx.getRole() === 'codex-hook' || peer?.ownerKey === 'codex' ? this.codexNotifications
        : ctx.getRole() === 'claude-hook' || peer?.ownerKey === 'claude' ? this.claudeNotifications : null;
      const hostContext = params._hostContext;
      if (isQueueRpc(method)) await checkQueueScope(this.db, ctx.getPeer?.()?.hostKind, params);
      if (ctx.getRole() === 'mcp') {
        params = await scopeMcpRequest(this.db, peer, method, params, ctx.connectionId,
          { findClaudeConversation: this.findClaudeConversation });
        if (ctx.socket.destroyed || this.stopping) return;
      } else if (method === 'subagent_run' || method === 'subagent_fork') {
        params = externalRunParams(params);
      }
      let result;
      switch (method) {
        case 'panel.write':
          if (!peer) throw new Error('Authenticated MCP host required.');
          result = await panelAction(this.orchestrator, params);
          break;
        case 'panel.read':
          if (!peer) throw new Error('Authenticated MCP host required.');
          if (params.method === 'panel.settings') {
            const { storage, modelCatalog, version, buildId, standalone, buildDrift } = await this.getStatus();
            const settings = panelSettings(this.settingsStore.get(), peer.hostKind);
            const known = await this.orchestrator.probeBackends().catch(() => ({}));
            const probes = Object.fromEntries(Object.keys(settings.platforms).map(id => {
              const probe = known[id];
              return [id, { available: probe?.available === true, installed: probe?.installed,
                version: /^[a-zA-Z0-9 .()_-]{1,96}$/.test(probe?.version || '') ? probe.version : '' }];
            }));
            result = { settings, probes, modelCatalog: summarizeModels(modelCatalog),
              status: { storage, version, buildId, standalone, buildDrift, consolePort: this.boundPort } };
            break;
          }
          if (params.method === 'claude.wake.status' || params.method === 'codex.remind.status') {
            const hook = params.method === 'claude.wake.status' ? claudeWake : codexReminder;
            const { ok, enabled } = await hook('status');
            result = { ok, enabled };
            break;
          }
          if (params.method === 'workspaces.recent') {
            const { sessions } = await this.db.call('listSessions', { ownerKey: peer.ownerKey, excludeArchived: true, limit: 80 });
            result = await collectRecentWorkspaces(sessions, { limit: params.params.limit, pluginWorktreeRoot: this.orchestrator.paths?.worktreesDir });
            break;
          }
          if (params.method === 'sessions.previewArchive') {
            result = await this.orchestrator.clearFinishedSessions(params.params);
            break;
          }
          if (params.method === 'panel.status') {
            result = await panelStatus(this.orchestrator, peer.ownerKey);
            break;
          }
          if(params.method==='panel.preferences'){
            // Checking the backends can take seconds, and a panel that opens must not wait for that.
            const probes=params.quick?this.orchestrator.knownProbes():await this.orchestrator.probeBackends().catch(()=>({}));
            result={...panelPreferences(this.settingsStore.get(),peer.hostKind,probes),
              consolePort:this.boundPort,version:PLUGIN_VERSION,buildId:BUILD_ID};
            if(params.panelHost)this._notePanel(peer.hostKind,params.panelHost);
            const own=params._verifiedAttribution;
            if(params.start){
              // Every read passes through the host, so the first list comes along with the answer.
              // Claude does not say which conversation asks: then it is the newest sessions of all, and the panel picks its own.
              const conversationId=own?.verified?own.conversationId:'';
              const list=await scopePanel(this.db,peer,{method:'sessions.list',params:{conversationId}});
              result.firstList={...await this.uiRouter.listSessions(list.params),hostKind:peer.hostKind,conversationId};
            }
            break;
          }
          if(params.method==='sessions.list'){
            const at=Date.now();
            result={...await this.uiRouter.listSessions(params.params),hostKind:peer.hostKind};
            result.served={at,ms:Date.now()-at};
          }else result=await this.uiRouter.invoke(params, { hostKind: peer.hostKind });
          break;
        case 'host.register':
        case 'host.heartbeat':
          if (!this.hosts) throw new Error('Standalone owner required.');
          result = this.hosts.register(ctx,params);
          break;
        case 'wake.ack':
          result = this.hosts.ack(ctx,params);
          break;
        case 'ui.snapshot': {
          const { conversationId, limit, currentOnly, ...filters } = params;
          const page = currentOnly ? await this.uiRouter._overviewPage({ conversationId, limit, excludeArchived: true })
            : await this.uiRouter._listOverview(conversationId, limit, filters);
          const backendHealth = this.orchestrator?.getBackendHealth?.();
          result = {...page,
            showHostNativeSubagents: this.settingsStore?.get?.()?.global?.showHostNativeSubagents !== false,
            ...(backendHealth ? { backendHealth } : {}),
            activeRuns:this.orchestrator.activeRuns.size};
          break;
        }
        case 'ui.rpc':
          result = await this.uiRouter.invoke(params, { excludeRpc: rpcDone,
            hostKind: params.hostKind });
          break;
        case 'daemon.drain':
          if (!await this._canDrain()) throw Object.assign(new Error('Tasks are still active.'), {code:'daemon-busy'});
          this._beginDrain();
          this.orchestrator.stopping = true;
          result = {draining:true, ownerEpoch:this.ownerEpoch};
          setImmediate(() => void this.stop());
          break;
        case 'macAgentHost.verify':
          result = await (this.macAgentController?.verifyBridgeConnectivity() ?? Promise.resolve({ ok: false, error: 'mac-agent-host unavailable' }));
          break;
        case 'daemon_status':
          result = await this._buildStatusPayload();
          break;
        case 'probe_backends':
          result = { probes: await this.orchestrator.probeBackends({ force: params?.force === true }) };
          break;
        case 'get_session_detail':
          result = await this.orchestrator.getSessionDetail(params);
          break;
        case 'get_run_events':
          result = { runId: params.runId, events: await this.orchestrator.getRunEvents(params) };
          break;
        case 'get_run_prompt':
          result = await this.orchestrator.getRunPrompt({ runId: params.runId });
          break;
        case 'runs.enqueue':
          result = await this.orchestrator.enqueue(params);
          break;
        case 'runs.steer':
          result = await this.orchestrator.steer(params);
          break;
        case 'runs.queue.get':
          result = await this.orchestrator.getQueuedFollowUp(params);
          break;
        case 'runs.queue.cancel':
          result = await this.orchestrator.cancelQueuedFollowUp(params);
          break;
        case 'runs.queue.update':
          result = await this.orchestrator.updateQueuedFollowUp(params);
          break;
        case 'runs.queue.retry':
          result = await this.orchestrator.retryQueuedFollowUp(params);
          break;
        case 'backend.clearCooldown':
          result = this.orchestrator.clearBackendCooldown(typeof params?.backend === 'string' ? params.backend.trim() : '');
          break;
        case 'daemon.restartIfIdle':
          result = await this._maybeAutoUpgradeOnIdle({ manual: true, excludeRpc: rpcDone });
          break;
        case 'inspect_worktree':
          result = await this.orchestrator.inspectWorktree({ ...params, maxLimit: LIMITS.MAX_READ_CHARS });
          break;
        case 'apply_worktree':
          result = await this.orchestrator.applyWorktree(params);
          break;
        case 'cleanup_worktree':
          result = await this.orchestrator.cleanupWorktree(params);
          break;
        case 'ui.subscribe':
          if (this.hosts?.leader?.socket !== ctx.socket) throw new Error('UI lease required.');
          // falls through
        case 'subscribe_events': {
          const filterRunId = String(params?.runId || '');
          const filterRunSet = runIdSet(params?.runIds);
          // Each subscription is its own wire channel: coalesced batches + Wire Delta Contract.
          const batch = createWireBatch();
          let timer = null;
          const pushBatch = () => {
            timer = null;
            if (!batch.size || ctx.socket.destroyed) return;
            const items = batch.drain();
            ctx.sendLine(method === 'ui.subscribe'
              ? { type:'host_push', method:'ui.events', epoch:this.ownerEpoch, items }
              : { type:'stream_batch', items });
          };
          const unsub = this.eventBus.subscribe(evMsg => {
            if (!matchesRunFilter(evMsg, filterRunId, filterRunSet)) return;
            if (batch.push(evMsg) >= WIRE_BATCH_MAX_ITEMS) {
              if (timer) { clearTimeout(timer); timer = null; }
              pushBatch();
            } else if (!timer) {
              timer = setTimeout(pushBatch, 50);
              if (typeof timer.unref === 'function') timer.unref();
            }
          });
          ctx.socket.once('close', () => {
            unsub();
            if (timer) clearTimeout(timer);
          });
          result = { subscribed: true };
          break;
        }
        case 'get_settings':
          result = { settings: this.settingsStore.get(), tamperedAlert: this.settingsStore.tamperedAlert };
          break;
        case 'update_settings': {
          const updated = this.settingsStore.update(params.patch || {}, params.expectedVersion);
          this.orchestrator.onSettingsUpdated(updated);
          await this.macAgentController?.onSettingsUpdated(updated);
          result = { settings: updated };
          break;
        }
        case 'subagent_list':
          result = await this.orchestrator.list(params);
          if (this.orchestrator.templates) {
            result.capabilities = { ...result.capabilities, ...SERVICE_CAPABILITIES };
            result.templates = this.orchestrator.templates.list().map(({ id, name, whenToUse, backend, permission }) =>
              ({ id, name, whenToUse, backend, permission }));
          }
          break;
        case 'subagent_run': {
          assertTemplateOperation(params);
          if (peer && params.template !== undefined) params.hostKind = peer.hostKind;
          const handoff = validateHandoffOperation(params);
          if (!handoff.ok) throw Object.assign(new Error('请检查交接选项。'), { code: handoff.errorCode });
          const operation = validateVerificationOperation(params);
          const validation = operation.ok ? normalizeVerifyCommands(params.verifyCommands) : operation;
          if (!validation.ok) throw Object.assign(new Error('请检查任务类型和验证命令。'), { code: validation.errorCode });
          if (params.operation === 'worktree_apply' || params.operation === 'worktree_cleanup') {
            result = await dispatchWorktreeOperation(this.orchestrator, params);
            break;
          }
          if (params.operation === 'enqueue_cancel') {
            result = await cancelOwnFollowUp(this.orchestrator, params);
            break;
          }
          if (params.operation === 'enqueue_resume') {
            result = await resumeOwnFollowUp(this.orchestrator, params);
            break;
          }
          if (params.operation !== undefined && params.operation !== 'run') {
            result = await dispatchFollowUp(this.orchestrator, params);
            break;
          }
          const waitId = params.waitId || `rw_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
          ctx.activeWaitIds.add(waitId);
          try {
            result = await this.orchestrator.run({
              ...params,
              waitId,
              onProgress: params.reportProgress === true
                ? progress => ctx.sendLine({ id, type: 'wait_progress', ...progress })
                : null,
              isCancelled: () => ctx.cancelledWaitIds.has(waitId) || ctx.socket.destroyed
            });
          } finally {
            ctx.activeWaitIds.delete(waitId);
            ctx.cancelledWaitIds.delete(waitId);
          }
          break;
        }
        case 'notifications.claim':
          result = await notifications.claim(params);
          break;
        case 'notifications.wait':
          result = await this.claudeNotifications.waitClaim(params, () => this.draining || this.stopping || ctx.socket.destroyed);
          // The hook connects again and goes on waiting with the next owner.
          if (!result && (this.draining || this.stopping))
            throw Object.assign(new Error('Daemon is shutting down.'), { code: 'daemon-stopping' });
          break;
        case 'notifications.ack':
          result = await notifications.ack(params);
          break;
        case 'runs.watchCancel':
        case 'runs.watch': {
          if (typeof params.waitId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(params.waitId))
            throw Object.assign(Error('Invalid waitId.'), { code: 'invalid-arguments' });
          const waitId = ctx.connectionId + ':' + params.waitId;
          if (method === 'runs.watchCancel') {
            const cancelled = ctx.activeWaitIds.has(waitId);
            if (cancelled) {
              ctx.cancelledWaitIds.add(waitId);
              this.eventBus.cancelWait(waitId);
            }
            result = { cancelled };
            break;
          }
          if (ctx.activeWaitIds.has(waitId))
            throw Object.assign(Error('Duplicate waitId.'), { code: 'invalid-arguments' });
          ctx.activeWaitIds.add(waitId);
          try {
            result = await watchRuns(this.orchestrator, params, {
              ...ctx.getPeer(), waitId,
              isCancelled: () => this.draining || this.stopping || ctx.cancelledWaitIds.has(waitId) || ctx.socket.destroyed,
              onObserved: () => ctx.sendLine({ id, type: 'wait_progress', observed: true }),
              onProgress: params.reportProgress ? progress => ctx.sendLine({ id, type: 'wait_progress', ...progress }) : null
            });
          } catch (err) {
            if (this.draining || this.stopping)
              throw Object.assign(new Error('Daemon is shutting down.'), { code: 'daemon-stopping' });
            throw err;
          } finally {
            ctx.activeWaitIds.delete(waitId);
            ctx.cancelledWaitIds.delete(waitId);
          }
          break;
        }
        case 'subagent_wait': {
          const waitId = params.waitId || `w_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
          ctx.activeWaitIds.add(waitId);
          try {
            result = await this.orchestrator.wait({
              ...params,
              waitId,
              onProgress: params.reportProgress === true
                ? progress => ctx.sendLine({ id, type: 'wait_progress', ...progress })
                : null,
              isCancelled: () => ctx.cancelledWaitIds.has(waitId) || ctx.socket.destroyed
            });
          } finally {
            ctx.activeWaitIds.delete(waitId);
            ctx.cancelledWaitIds.delete(waitId);
          }
          break;
        }
        case 'cancel_wait':
          if (params.waitId) ctx.cancelledWaitIds.add(params.waitId);
          result = this.orchestrator.cancelWait(params.waitId);
          ctx.activeWaitIds.delete(params.waitId);
          break;
        case 'subagent_fork':
          result = await this.orchestrator.fork(params);
          break;
        case 'archive_session':
          result = await this.orchestrator.archiveSession(params);
          break;
        case 'subagent_read':
          // Sample before reading so completion during a partial read cannot consume a notice.
          if (notifications &&
              ['output', 'verify', 'handoff'].includes(params.section ?? 'output')) {
            const [row] = await this.db.call('getWatchRows', { runIds: [params.runId] });
            terminalRead = TERMINAL_RUN_STATUSES.has(row?.status);
          }
          if (params.section === 'handoff') {
            const { runId, offset, limit } = params;
            result = await this.orchestrator.read({ runId, section: 'handoff', offset, limit });
          } else result = await this.orchestrator.read(params);
          break;
        case 'subagent_abort':
          result = notifications
            ? await notifications.abort(params.runId, () => this.orchestrator.abort(params))
            : await this.orchestrator.abort(params);
          break;
        default: {
          const err = new Error(`Unknown daemon RPC method: ${method}`);
          err.code = 'method-not-found';
          throw err;
        }
      }
      if (peer && notifications && result && !result.error) {
        const waited = method === 'subagent_wait' ? result : ['subagent_run', 'subagent_fork'].includes(method) ? result.waitResult : null;
        const ids = waited
          ? (waited.results ?? []).filter(row => TERMINAL_RUN_STATUSES.has(row.status)).map(row => row.runId)
          : terminalRead && result.found !== false ? [params.runId] : [];
        if (ids.length) await notifications.markRetrieved(ids).catch(() => {});
      }
      if (peer && !result?.error && ((method === 'subagent_read' && params.section === 'handoff') ||
          (method === 'panel.read' && params.method === 'runs.handoff'))) {
        result = toPublicHandoffPackage(result);
      }
      if (method === 'panel.read' && params.method === 'sessions.handoffSummary' && !result?.error) {
        result = { ...toPublicHandoffPackage(result), summaryPrompt: maskHandoffPaths(redactText(result?.summaryPrompt || '')) };
      }
      let canWake = false;
      if (peer?.ownerKey === 'claude' && hostContext && this.claudeNotifications) {
        const waited = method === 'subagent_wait' ? result : result?.waitResult;
        const runIds = waited ? waited.stillRunning ?? [] : result?.runId ? [result.runId] : [];
        // A queued follow-up has no run yet.
        const sessionId = method === 'subagent_run' && !runIds.length ? params.sessionId : '';
        canWake = await this.claudeNotifications.canWake(hostContext, { runIds, sessionId }).catch(() => false);
      }
      ctx.sendLine({ id, ok: true, result: hostResult(peer, method, result, params, canWake) });
    } catch (err) {
      const isConflictCode = err?.code === 'cwd-write-conflict' || err?.code === 'quota-retry-conflict';
      const isExternalMcp = ctx.getRole() === 'mcp';
      const isCrossOwner = Boolean(err?.crossOwner || err?.conflict?.crossOwner);
      const hideConflictDetails = isConflictCode && isExternalMcp && (isCrossOwner || Boolean(err?.conflict));
      const safeConflict = isConflictCode && !hideConflictDetails ? sanitizeConflict(err?.conflict) : null;
      const safeMessage = hideConflictDetails
        ? (err?.code === 'cwd-write-conflict'
          ? '目标目录存在进行中的写入任务，请稍后重试或使用 worktree 隔离。'
          : '该源任务已存在冲突的额度重试记录，请检查后重试。')
        : (err?.message || String(err));
      ctx.sendLine({
        id,
        ok: false,
        error: {
          ...(Number.isFinite(err?.retryAfterMs) ? {retryAfterMs:err.retryAfterMs} : {}),
          code: err?.code || 'rpc-error',
          message: method === 'panel.write' ? maskHandoffPaths(redactText(safeMessage)) : safeMessage,
          ...(safeConflict ? { conflict: safeConflict } : {}),
          ...(method !== 'panel.write' && Array.isArray(err?.overlappingDirtyFiles) ? { overlappingDirtyFiles: err.overlappingDirtyFiles } : {}),
          ...(method !== 'panel.write' && Array.isArray(err?.ignoredFiles) ? { ignoredFiles: err.ignoredFiles } : {}),
          ...(Number.isFinite(err?.ignoredFileCount) ? { ignoredFileCount: err.ignoredFileCount } : {}),
          ...(typeof err?.ignoredFilesTruncated === 'boolean' ? { ignoredFilesTruncated: err.ignoredFilesTruncated } : {}),
          ...(Number.isFinite(err?.targetDirtyCount) ? { targetDirtyCount: err.targetDirtyCount } : {})
        }
      });
    } finally {
      this.inFlightRpcs.delete(rpcDone);
      rpcResolve();
    }
  }

  async _releaseOwnerResources() {
    if (this.cdpBridge) {
      await this.cdpBridge.stop().catch(() => {});
      this.cdpBridge = null;
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.firstMaintenanceTimer) {
      clearTimeout(this.firstMaintenanceTimer);
      this.firstMaintenanceTimer = null;
    }
    this.wakeupManager?.suppressAllForShutdown();

    // 0. Close any live SSE streams immediately so HTTP shutdown never hangs
    for (const closeSse of [...this.sseClients]) {
      try { closeSse(); } catch {}
    }
    this.sseClients.clear();

    // Fixed non-hanging handover order:
    // 1. Stop accepting new UDS connections AND actively destroy idle/open client sockets first!
    if (this.udsServer) {
      for (const sock of [...this.udsSockets]) {
        try { sock.destroy(); } catch {}
      }
      this.udsSockets.clear();
      await new Promise(r => this.udsServer.close(() => r()));
      this.udsServer = null;
    }
    // 1.5. Wait briefly for any already-admitted RPC calls to finish before draining orchestrator & DB
    if (this.inFlightRpcs.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightRpcs]),
        new Promise(r => setTimeout(r, 3000))
      ]);
    }
    this.hostNativeSubagents?.close();
    // 2. Drain orchestrator active runs & flush EventBus
    if (this.orchestrator) {
      this.orchestrator.stopping = true;
      await this.orphanRecoveryPromise;
      this.orphanRecoveryPromise = null;
      await this.orchestrator.shutdown().catch(() => {});
      this.orchestrator = null;
    }
    // Keep the registry available to orchestrator cancellation, then drain the
    // listener and remove only this epoch's endpoint before closing SQLite.
    try {
      if (this.macAgentController) await this.macAgentController.close();
      else await this.macAgentHost?.stop();
    } catch (error) {
      this.logger?.warn('mac_agent_host_stop_failed', { error: error.message });
    }
    this.macAgentController = this.macAgentHost = null;
    // 3. Flush & checkpoint SQLite Worker cleanly
    if (this.db) {
      await this.db.close().catch(() => {});
      this.db = null;
    }
    // 4. Unlink socket & discovery file while still holding master lock
    if (this.isOwner) {
      try { unlinkSync(this.paths.daemonSock); } catch {}
      try { unlinkSync(this.paths.daemonJson); } catch {}
    }
    this.isOwner = false;
    // 5. Finally release master lock so standby Proxy can take over with epoch + 1
    this.ownerLock.release();
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.eventBus?.cancelObserverWaits?.();
    this.claudeNotifications?.lookAgain?.();
    this.stopPromise = (async () => {
      clearInterval(this.idleTimer);
      clearInterval(this.modeTimer);
      if (this.upgradeTimer) {
        clearInterval(this.upgradeTimer);
        this.upgradeTimer = null;
      }
      await this.link?.stop();
      if (this.takeoverTimer) {
        clearInterval(this.takeoverTimer);
        this.takeoverTimer = null;
      }
      await this._releaseOwnerResources();
      if (this.httpServer) {
        try { this.httpServer.closeAllConnections?.(); } catch {}
        await new Promise(r => this.httpServer.close(() => r()));
        this.httpServer = null;
      }
    })();
    return this.stopPromise;
  }
}

const isEntry = process.argv[1] && (
  process.argv[1].endsWith('sidecars/core/main.mjs')
  || process.argv[1].endsWith('src/core/daemon.mjs')
);

if (isEntry) {
  const standalone = process.argv.includes('--standalone');
  if (standalone) {
    for (const name of Object.keys(process.env)) {
      if (/^(ANTIGRAVITY_|AGY_SIDECAR_|MAC_AGENT_MCP_|CLAUDECODE|CODEX_THREAD_ID|TENSA_ALLOW_TEST_PEERS|AGY_SUBAGENTS_ALLOW_TEST_PEERS)/.test(name)) delete process.env[name];
    }
  }
  const daemon = new SubagentsDaemon({standalone});
  const handleSignal = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);

  if (standalone) {
    process.on('SIGINFO', () => {
      void daemon._canDrain({admin:true}).then(ready=>{
        if (!ready || daemon.inFlightRpcs.size) return;
        daemon._beginDrain();
        if (daemon.orchestrator) daemon.orchestrator.stopping = true;
        return handleSignal();
      }).catch(()=>{});
    });
    // The user opens a one-time console link locally. No URL is returned to MCP.
    const openConsole = tab => {
      if (!daemon.isOwner || daemon.stopping) return;
      let sessionId = '';
      if (!tab) {
        const targetFile = join(daemon.paths.runtimeDir, 'open-target.json');
        try {
          const parsed = JSON.parse(readFileSync(targetFile, 'utf8'));
          try { unlinkSync(targetFile); } catch {}
          if (typeof parsed?.sessionId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(parsed.sessionId)
              && Number.isFinite(parsed.ts) && Date.now() - parsed.ts <= 15_000) {
            sessionId = parsed.sessionId;
          }
        } catch {}
      }
      execFile('/usr/bin/open',[daemon._issueConsoleTicket({tab, sessionId}).url],{timeout:10000},()=>{});
    };
    process.on('SIGUSR2', () => openConsole(''));
    process.on('SIGURG', () => openConsole('settings'));
  }
  daemon.start().then(info => {
    process.stderr.write(`[tensad] started pid=${process.pid} owner=${info.isOwner} epoch=${info.ownerEpoch} port=${info.webPort}\n`);
  }).catch(err => {
    process.stderr.write(`[tensad] fatal startup error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
