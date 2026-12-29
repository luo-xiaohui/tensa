import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { getDataPaths, getDefaultPluginDataDir, getLegacyPluginDataDir, getPluginRoot } from '../shared/constants.mjs';
import { BUILD_ID, PLUGIN_VERSION } from '../shared/release.mjs';
import { DEFAULT_HOST_CONNECTOR_ID, HOST_META_AUDIT_KEY } from '../shared/host-contract.mjs';
import { AuditLog } from './audit-log.mjs';
import { resolveConfig as createHostConfig } from './config.mjs';
import { assertSafeExistingBridgeDir, cleanupEndpointIfOwned, publishEndpoint, readEndpoint } from './discovery.mjs';
import { HostTools } from './host-tools.mjs';
import { loadHostsys } from './hostsys.mjs';
import { createHttpTransport } from './http-transport.mjs';
import { inspectSession, sessionOptions } from './process-group.mjs';
import { RunRegistry, isToolError } from './run-registry.mjs';
import { TOOLS, TOOL_SCHEMAS, validateArguments } from './schemas.mjs';
import { Sessions } from './sessions.mjs';

function deployBridge(dir, source) {
  let bytes;
  try { bytes = readFileSync(source); } catch (error) {
    if (error.code === 'ENOENT') {
      throw Object.assign(new Error(`Bridge source not found: ${source}`), { code: 'bridge-source-missing' });
    }
    throw error;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (fstatSync(fd).uid !== process.getuid()) throw Error('Invalid bridge directory owner');
    fchmodSync(fd, 0o700);
  } finally { closeSync(fd); }
  const temp = join(dir, '.bridge-' + randomUUID());
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o700, flush: true });
    renameSync(temp, join(dir, 'bridge.mjs'));
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

function readOwnedFile(path, limit, mode) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.size > limit ||
        (mode != null && (st.mode & 0o7777) !== mode)) throw Error('Unsafe bridge file');
    const bytes = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== st.size) throw Error('Bridge file changed while reading');
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}

function readArmedRecord(stateDir) {
  try {
    const dir = lstatSync(stateDir);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022)) return null;
    const data = JSON.parse(readOwnedFile(join(stateDir, 'bridge-armed.json'), 16384, 0o600));
    if (data?.v === 1 && typeof data.connectorId === 'string' && typeof data.bridgeDir === 'string' &&
        (data.ownerEpoch === undefined || (Number.isSafeInteger(data.ownerEpoch) && data.ownerEpoch >= 0))) return data;
  } catch {}
  return null;
}

// Reject redirected ancestors within the home directory, including plugin_data itself.
function checkHomePath(home, path) {
  const rel = relative(home, path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ||
      realpathSync(path) !== join(realpathSync(home), rel)) throw Error('Redirected bridge path');
}

function writeArmedState(stateDir, { connectorId, bridgeDir, ownerEpoch }) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temp = join(stateDir, '.bridge-armed-' + randomUUID());
  const payload = JSON.stringify({
    v: 1, connectorId, bridgeDir, ownerEpoch, armedAt: new Date().toISOString()
  }) + '\n';
  try {
    writeFileSync(temp, payload, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, join(stateDir, 'bridge-armed.json'));
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

// Keep diagnostics passive. Sessions.get() would refresh the idle deadline.
class HostSessions extends Sessions {
  shared = new Set();

  observeRun(...args) {
    const session = super.observeRun(...args);
    if (session?.telemetryShared) this.shared.add(session);
    return session;
  }

  delete(key) {
    for (const session of this.shared) if (session.sessionKey === key) this.shared.delete(session);
    return super.delete(key);
  }

  sweep() {
    super.sweep();
    const cutoff = this.now() - 12 * 60 * 60 * 1000;
    for (const session of this.shared) if (session.lastSeen <= cutoff) this.shared.delete(session);
  }
}

export class BuiltinMacAgentHost {
  #pending = new Set();
  #unconfirmed = new Set();
  #starting;
  #stopping;
  #endpoint = null;
  #bridgeCheckAt = 0;
  #bridgeArtifactsOk = true;
  #bridgeError = null;
  #bridgeRepairTimer = null;
  #armedSource = 'none';
  #legacyBytes = null;
  running = false;
  port = 0;

  constructor({ dataDir, paths, dataPaths = paths ?? getDataPaths(dataDir),
    bridgeDir = join(dataPaths.runtimeDir, 'mac-agent-bridge'),
    useLegacyBridgeDir = false,
    legacyBridgeDir = dataPaths.legacyBridgeDir,
    bridgeSource = join(getPluginRoot(), 'dist', 'mac-agent-bridge.mjs'),
    home, homeDir = home, hostsys = loadHostsys(), ownerLock, ownerEpoch = ownerLock?.ownerEpoch ?? 0,
    buildId = BUILD_ID || PLUGIN_VERSION, persistent = true, hostPort = 0,
    hostStrictSession = false, connectorId = DEFAULT_HOST_CONNECTOR_ID, config = {},
    isDraining = () => false } = {}) {
    const legacyMode = Boolean(useLegacyBridgeDir);
    const effectiveBridgeDir = legacyMode ? legacyBridgeDir : bridgeDir;
    Object.assign(this, {
      dataPaths, defaultBridgeDir: bridgeDir, legacyBridgeDir, useLegacyBridgeDir: legacyMode,
      bridgeDir: effectiveBridgeDir, bridgeSource, homeDir, hostsys, ownerLock, ownerEpoch,
      buildId, persistent, hostPort, hostStrictSession, connectorId, config, isDraining
    });
    this.bridgePath = join(this.bridgeDir, 'bridge.mjs');
  }

  #resolveEffectiveBridgeDir() {
    if (!this.useLegacyBridgeDir) {
      return this.defaultBridgeDir;
    }
    if (typeof this.legacyBridgeDir !== 'string' || !this.legacyBridgeDir.trim()) {
      throw Object.assign(new Error('Legacy bridge directory is not configured.'), { code: 'unsafe-bridge-dir' });
    }
    const existing = lstatSync(this.legacyBridgeDir, { throwIfNoEntry: false });
    if (!existing) {
      const parent = dirname(this.legacyBridgeDir);
      const parentStat = lstatSync(parent, { throwIfNoEntry: false });
      if (parentStat && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
        throw Object.assign(new Error(`Unsafe legacy bridge parent directory: ${parent}`), { code: 'unsafe-bridge-dir' });
      }
      mkdirSync(this.legacyBridgeDir, { recursive: true, mode: 0o700 });
    }
    return assertSafeExistingBridgeDir(this.legacyBridgeDir, { enforceMode: true });
  }

  #cleanupResidualEndpoint(otherDir) {
    if (!otherDir || otherDir === this.bridgeDir) return;
    try {
      const safeDir = assertSafeExistingBridgeDir(otherDir, { enforceMode: false });
      if (this.homeDir) checkHomePath(this.homeDir, safeDir);
      try {
        const current = readEndpoint(safeDir);
        if (Number(current?.ownerEpoch || 0) <= Number(this.ownerEpoch || 0)) {
          cleanupEndpointIfOwned(safeDir, { ownerEpoch: current.ownerEpoch, instanceId: current.instanceId });
        }
        return;
      } catch (err) {
        if (err?.code === 'ENOENT') return;
        // If residual file is corrupt/non-endpoint JSON in our own verified safeDir, remove only regular uid-owned file.
      }
      const residual = join(safeDir, 'endpoint.json');
      const fd = openSync(residual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let st;
      try {
        st = fstatSync(fd, { bigint: true });
      } finally {
        closeSync(fd);
      }
      if (!st.isFile() || st.uid !== BigInt(process.getuid())) return;
      const cur = lstatSync(residual, { bigint: true });
      if (cur.dev === st.dev && cur.ino === st.ino) {
        unlinkSync(residual);
      }
    } catch {}
  }

  get armed() { return this.running && this.#bridgeArtifactsOk && this.sessions.armed; }
  get armedSource() { return this.armed ? this.#armedSource : 'none'; }
  get legacyContinuityEligible() { return this.armedSource === 'legacy-inherited'; }

  #syncLegacyBridge(stateDir) {
    if (this.useLegacyBridgeDir || !this.legacyBridgeDir || this.legacyBridgeDir === this.bridgeDir) return;
    try {
      const dir = assertSafeExistingBridgeDir(this.legacyBridgeDir, { enforceMode: false });
      if (this.homeDir) checkHomePath(this.homeDir, dir);
      const path = join(dir, 'bridge.mjs');
      const previous = readOwnedFile(path, 1024 * 1024);
      if (!previous.includes('/mcp/identify') || !previous.includes('X-Bridge-Instance-Id')) return;
      const source = readFileSync(this.bridgeSource);
      const known = previous.equals(source);
      if (!known) {
        // Invalidate before replacement: otherwise a second restart would trust our fresh copy.
        const file = join(stateDir, 'bridge-armed.json');
        const before = lstatSync(file, { throwIfNoEntry: false, bigint: true });
        if (before) {
          if (this.homeDir) checkHomePath(this.homeDir, stateDir);
          const record = readArmedRecord(stateDir);
          if (!record) return;
          if (record.bridgeDir === dir) {
            this.ownerLock?.assertHeld(this.ownerEpoch);
            const current = lstatSync(file, { bigint: true });
            if (current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) return;
            unlinkSync(file);
          }
        }
      }
      deployBridge(dir, this.bridgeSource);
      if (known && readOwnedFile(path, source.length, 0o700).equals(source)) {
        this.#legacyBytes = source;
      }
    } catch {} // Optional compatibility must not prevent the primary host from starting.
  }

  #canInheritLegacy(record) {
    if (!this.#legacyBytes || !this.homeDir || !this.ownerLock || this.useLegacyBridgeDir ||
        record?.connectorId !== this.connectorId || record.bridgeDir !== this.legacyBridgeDir ||
        !Number.isSafeInteger(this.ownerEpoch) || !Number.isSafeInteger(record.ownerEpoch) ||
        record.ownerEpoch <= 0 || record.ownerEpoch > this.ownerEpoch) return false;
    const root = getDefaultPluginDataDir(this.homeDir);
    if (this.dataPaths.root !== root || this.dataPaths.stateDir !== join(root, 'state') ||
        this.bridgeDir !== join(root, 'runtime', 'mac-agent-bridge') ||
        this.legacyBridgeDir !== join(getLegacyPluginDataDir(this.homeDir), 'runtime', 'mac-agent-bridge')) return false;
    try {
      this.ownerLock.assertHeld(this.ownerEpoch);
      checkHomePath(this.homeDir, join(this.dataPaths.stateDir, 'mac-agent-host'));
      for (const dir of [this.bridgeDir, this.legacyBridgeDir]) {
        checkHomePath(this.homeDir, dir);
        assertSafeExistingBridgeDir(dir, { enforceMode: false });
        if (!readOwnedFile(join(dir, 'bridge.mjs'), this.#legacyBytes.length, 0o700).equals(this.#legacyBytes)) return false;
      }
      if (lstatSync(join(this.legacyBridgeDir, 'endpoint.json'), { throwIfNoEntry: false })) return false;
      const ep = readEndpoint(this.bridgeDir);
      return ep.instanceId === this.instanceId && ep.ownerEpoch === this.ownerEpoch &&
        ep.port === this.port && ep.token === this.#endpoint.token;
    } catch { return false; }
  }

  recheckLegacyContinuity() {
    if (this.#armedSource !== 'legacy-inherited') return;
    const record = readArmedRecord(join(this.dataPaths.stateDir, 'mac-agent-host'));
    if (!this.#canInheritLegacy(record)) {
      this.sessions.armed = false;
      this.#armedSource = 'none';
    }
  }

  get requiresResidency() { return this.running && this.persistent; }

  #checkBridgeArtifactsOnDisk() {
    if (!this.running || !this.#endpoint) return false;
    try {
      const safeDir = assertSafeExistingBridgeDir(this.bridgeDir, { enforceMode: false });
      if (!existsSync(join(safeDir, 'bridge.mjs'))) return false;
      const ep = readEndpoint(safeDir);
      return ep.instanceId === this.instanceId && ep.ownerEpoch === this.ownerEpoch && ep.port === this.port;
    } catch {
      return false;
    }
  }

  ensureBridgeArtifacts({ repair = true } = {}) {
    if (!this.running || !this.#endpoint) return { ok: false, repaired: false, error: 'Host not running.' };
    // All entry points, including maintenance timers, must revoke before any repair.
    this.recheckLegacyContinuity();
    this.#bridgeCheckAt = Date.now();
    if (this.#checkBridgeArtifactsOnDisk()) {
      this.#bridgeArtifactsOk = true;
      this.#bridgeError = null;
      return { ok: true, repaired: false, error: null };
    }
    if (!repair) {
      this.#bridgeArtifactsOk = false;
      this.#bridgeError = `Bridge artifacts missing or invalid in ${this.bridgeDir}`;
      return { ok: false, repaired: false, error: this.#bridgeError };
    }
    try {
      this.ownerLock?.assertHeld(this.ownerEpoch);
      this.bridgeDir = this.#resolveEffectiveBridgeDir();
      this.bridgePath = join(this.bridgeDir, 'bridge.mjs');
      deployBridge(this.bridgeDir, this.bridgeSource);
      publishEndpoint(this.bridgeDir, this.#endpoint);
      this.#bridgeArtifactsOk = true;
      this.#bridgeError = null;
      return { ok: true, repaired: true, error: null };
    } catch (err) {
      this.#bridgeArtifactsOk = false;
      this.#bridgeError = err?.message || 'Failed to restore mac-agent-bridge artifacts.';
      return { ok: false, repaired: false, error: this.#bridgeError };
    }
  }

  async start() {
    if (this.#stopping) await this.#stopping;
    if (this.running) return;
    return this.#starting ??= this.#open().finally(() => { this.#starting = null; });
  }

  async #open() {
    if (!this.hostsys) throw Object.assign(Error('Native hostsys is unavailable.'), { code: 'hostsys-unavailable' });
    this.ownerLock?.assertHeld(this.ownerEpoch);
    this.bridgeDir = this.#resolveEffectiveBridgeDir();
    this.bridgePath = join(this.bridgeDir, 'bridge.mjs');
    this.#cleanupResidualEndpoint(this.useLegacyBridgeDir ? this.defaultBridgeDir : this.legacyBridgeDir);
    this.instanceId = randomUUID();
    const stateDir = join(this.dataPaths.stateDir, 'mac-agent-host');
    const config = createHostConfig({ ...this.config, home: this.homeDir ?? this.config.home,
      stateDir, pluginDataDir: this.dataPaths.root });
    try {
      this.#armedSource = 'none';
      this.#legacyBytes = null;
      this.sessions = new HostSessions({
        instanceId: this.instanceId,
        onArmed: () => {
          this.#armedSource = 'live';
          this.#legacyBytes = null;
          try {
            this.ownerLock?.assertHeld(this.ownerEpoch);
            writeArmedState(stateDir, {
              connectorId: this.connectorId, bridgeDir: this.bridgeDir, ownerEpoch: this.ownerEpoch
            });
          } catch {}
        }
      });
      this.hostTools = new HostTools(config, { hostsys: this.hostsys });
      this.audit = new AuditLog(join(stateDir, 'audit.log'));
      this.runs = new RunRegistry({ dataDir: this.dataPaths.root, stateDir, home: config.home,
        hostsys: this.hostsys, tools: this.hostTools, sessions: this.sessions, audit: this.audit,
        hostStrictSession: this.hostStrictSession });
      await this.runs.ready;
      this.transport = createHttpTransport({
        hostPort: this.hostPort, ownerEpoch: this.ownerEpoch, instanceId: this.instanceId,
        buildId: this.buildId, sessions: this.sessions,
        serverInfo: { name: this.connectorId, version: PLUGIN_VERSION },
        dispatch: (method, params, ctx) => this.#dispatch(method, params, ctx)
      });
      const endpoint = await this.transport.listen();
      this.ownerLock?.assertHeld(this.ownerEpoch);
      deployBridge(this.bridgeDir, this.bridgeSource);
      publishEndpoint(this.bridgeDir, endpoint);
      this.#syncLegacyBridge(stateDir);
      this.#endpoint = endpoint;
      this.#bridgeArtifactsOk = true;
      this.#bridgeError = null;
      this.#bridgeCheckAt = Date.now();
      this.port = endpoint.port;
      const record = readArmedRecord(stateDir);
      if (record?.connectorId === this.connectorId && record.bridgeDir === this.bridgeDir) {
        this.#armedSource = 'persisted';
      } else if (this.#canInheritLegacy(record)) {
        this.#armedSource = 'legacy-inherited';
      }
      if (this.#armedSource !== 'legacy-inherited') this.#legacyBytes = null;
      this.sessions.armed = this.#armedSource !== 'none';
      this.running = true;
      this.#bridgeRepairTimer = setInterval(() => {
        if (this.running) this.ensureBridgeArtifacts({ repair: true });
      }, 30_000);
      this.#bridgeRepairTimer.unref?.();
    } catch (error) {
      await this.#close();
      throw error;
    }
  }

  #dispatch(method, params, ctx) {
    if (!this.running || this.isDraining()) throw Error('Host stopping.');
    this.ownerLock?.assertHeld(this.ownerEpoch);
    if (method === 'tools/list') return { tools: TOOLS };
    if (method !== 'tools/call') return;
    const pending = this.#call(params, ctx);
    this.#pending.add(pending);
    return pending.finally(() => this.#pending.delete(pending));
  }

  async #call({ name, arguments: args = {} }, { sessionKey }) {
    const callId = randomUUID();
    const started = performance.now();
    let dispatched = false;
    try {
      if (typeof name !== 'string' || !Object.hasOwn(TOOL_SCHEMAS, name)) throw Error('Unknown tool.');
      const checked = validateArguments(TOOL_SCHEMAS[name], args);
      // dispatchTool owns authentication, receipt.receive, delivery.deliver and the audit
      // record in its finally block. Only ordinary calls reach HostTools.invoke.
      dispatched = true;
      const { data, _meta } = await this.runs.dispatchTool(name, checked, this.hostTools,
        { sessionKey, via: 'http', callId });
      const { _image, ...text } = data;
      const content = [];
      if (_image && name === 'fs_read') content.push({ type: 'image', data: _image.data, mimeType: _image.mimeType });
      content.push({ type: 'text', text: JSON.stringify(text) });
      const isError = isToolError(name, data);
      return { content, isError, _meta };
    } catch (error) {
      if (!dispatched) this.audit.append({ id: callId, tool: name, sessionKey, via: 'http',
        status: 'error', elapsed_ms: performance.now() - started });
      return { isError: true, content: [{ type: 'text', text: error.message || 'Tool call failed.' }],
        _meta: { [HOST_META_AUDIT_KEY]: callId } };
    }
  }

  async revokeRun(runId) {
    this.#unconfirmed.add(runId);
    const result = await this.runs.revoke(runId);
    if (result.state === 'drained' && result.still_alive === 0 && result.in_flight_calls === 0) {
      this.#unconfirmed.delete(runId);
    }
    return result;
  }

  activitySnapshot() {
    if (this.running && Date.now() - this.#bridgeCheckAt > 5000) {
      this.ensureBridgeArtifacts({ repair: true });
    }
    let activeRuns = 0, revocations = this.#unconfirmed.size, calls = 0, trackedProcesses = 0;
    for (const row of this.runs?.runs.values() ?? []) {
      if (row.status === 'active' && row.expiresAt > this.runs.now()) activeRuns++;
      if ((row.draining || row.sampleUnknown) && !this.#unconfirmed.has(row.runId)) revocations++;
      calls += row.inFlight + row.telemetryInFlight;
      trackedProcesses += row.processes.size;
    }
    return {
      running: this.running, armed: this.armed, port: this.port,
      armedSource: this.armedSource, legacyContinuityEligible: this.legacyContinuityEligible,
      bridgeArtifactsOk: this.#bridgeArtifactsOk,
      bridgeError: this.#bridgeError,
      activeSessions: this.sessions?.size ?? 0, sharedSessions: this.sessions?.shared.size ?? 0,
      activeRuns, inFlightCalls: this.#pending.size, pendingRunCalls: calls, revocations, trackedProcesses,
      foreground: this.hostTools?.foreground.active.size ?? 0,
      activeJobs: this.hostTools?.jobStore.processes.size ?? 0
    };
  }

  hasBlockingWork() {
    const a = this.activitySnapshot();
    return !!(this.#starting || this.#stopping || a.activeRuns || a.inFlightCalls || a.pendingRunCalls ||
      a.revocations || a.trackedProcesses || a.foreground || a.activeJobs);
  }

  activeProcessGroups() {
    const groups = new Set();
    const add = id => { if (Number.isSafeInteger(id) && id > 1) groups.add(id); };
    if (!this.hostTools) return groups;
    for (const processes of [this.hostTools.foreground.active, this.hostTools.jobStore.processes]) {
      for (const proc of processes.values()) {
        add(proc.pgid);
        const session = inspectSession(proc.pid, sessionOptions(this.hostsys, proc));
        session.pgids.forEach(add);
        for (const escaped of session.escaped) add(escaped.pgid);
      }
    }
    for (const row of this.runs.runs.values()) for (const proc of row.processes.values()) add(proc.pgid);
    return groups;
  }

  async stop() {
    if (this.#starting) await this.#starting.catch(() => {});
    if (this.#stopping) return this.#stopping;
    if (!this.running) return;
    return this.#stopping = this.#close().finally(() => { this.#stopping = null; });
  }

  async #close() {
    const published = this.running;
    if (this.#bridgeRepairTimer) {
      clearInterval(this.#bridgeRepairTimer);
      this.#bridgeRepairTimer = null;
    }
    this.running = false;
    this.#armedSource = 'none';
    this.#legacyBytes = null;
    this.port = 0;
    this.#endpoint = null;
    this.#bridgeArtifactsOk = false;
    try {
      await this.transport?.drainAndClose();
    } finally {
      try {
        if (published) {
          this.ownerLock?.assertHeld(this.ownerEpoch);
          cleanupEndpointIfOwned(this.bridgeDir, this);
        }
      } finally {
        try {
          await this.hostTools?.close();
        } finally {
          const drains = Array.from(this.runs?.runs.values() ?? [], row => row.draining).filter(Boolean);
          await Promise.allSettled([...this.#pending, ...drains]);
          this.#unconfirmed.clear();
          for (const row of this.runs?.runs.values() ?? []) clearInterval(row.timer);
          await this.runs?.close?.();
          this.transport = this.hostTools = this.runs = this.sessions = null;
        }
      }
    }
  }
}

export function createBuiltinMacAgentHost(options) {
  return new BuiltinMacAgentHost(options);
}
