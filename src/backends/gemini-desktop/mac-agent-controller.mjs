import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readEndpoint, verifyServerProof } from '../../mac-agent-host/discovery.mjs';
import { MARCH } from '../../mac-agent-host/protocol.mjs';
import { DEFAULT_HOST_CONNECTOR_ID, shSingleQuote, validateConnectorId } from '../../shared/host-contract.mjs';
import { PLUGIN_VERSION } from '../../shared/release.mjs';
import { getMacAgentPaths, MacAgentAdminClient, MacAgentEventsTailer } from './mac-agent-client.mjs';
import { stillAliveCount } from './cancellation-proof.mjs';

function legacyInstalled(home) {
  try {
    if (lstatSync(join(home, '.mac-agent-mcp'), { throwIfNoEntry: false })) return true;
  } catch {
    return true; // An inaccessible installation cannot safely be ruled out.
  }
  try {
    const agentsDir = join(home, 'Library', 'LaunchAgents');
    if (lstatSync(agentsDir, { throwIfNoEntry: false })?.isDirectory()) {
      return readdirSync(agentsDir).some(name => /\.mac-agent-mcp\.plist$/i.test(name));
    }
  } catch {
    return true;
  }
  return false;
}

// A one-socket agent cannot reconnect between the proof and the bearer request.
async function probeEndpoint(endpoint, host) {
  const { instanceId, ownerEpoch, port, token, bridgeProtocol } = endpoint;
  if (instanceId !== host.instanceId || ownerEpoch !== host.ownerEpoch || port !== host.port) {
    throw Error('Endpoint does not belong to the current host.');
  }
  const socket = createConnection({ host: endpoint.host, port });
  socket.on('error', () => {}); // Each request reports its own transport errors.
  const agent = { keepAlive: true, addRequest(req) { req.onSocket(socket); } };
  const timer = setTimeout(() => socket.destroy(Error('Bridge verification timed out.')), 2500);
  const request = (method, path, headers, body = '') => new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(Error('Bridge connection closed.'));
    const req = http.request({ host: endpoint.host, port, path, method, agent,
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        if ((size += chunk.length) > 8192) res.destroy(Error('Oversized bridge response.'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== (method === 'DELETE' ? 204 : 200)) throw Error('Bridge HTTP ' + res.statusCode);
          resolve({ value: size ? JSON.parse(Buffer.concat(chunks).toString()) : null,
            session: res.headers['mcp-session-id'] });
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    const nonce = randomBytes(16).toString('hex');
    const { value } = await request('GET', '/mcp/identify', { 'X-Bridge-Nonce': nonce });
    if (value?.instanceId !== instanceId || value.ownerEpoch !== ownerEpoch ||
        value.bridgeProtocol !== bridgeProtocol || !verifyServerProof(token, instanceId, ownerEpoch, nonce, value.proof)) {
      throw Error('Bridge identity verification failed.');
    }
    // Deliberately omit X-Bridge-Instance-Id. A diagnostic must never arm a host.
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const init = await request('POST', endpoint.path, headers, JSON.stringify({
      jsonrpc: '2.0', method: 'initialize', id: 1, params: { protocolVersion: MARCH }
    }));
    if (!init.session) throw Error('Missing health session.');
    await request('DELETE', endpoint.path, { ...headers, 'Mcp-Session-Id': init.session });
    if (init.value?.id !== 1 || init.value.result?.protocolVersion !== MARCH ||
        init.value.result.serverInfo?.name !== host.connectorId) throw Error('Invalid host health response.');
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

export class MacAgentHostController {
  #runModeMap = new Map();
  #drainProofs = new Map();
  #latestDrainProofByRunId = new Map();
  #queue = Promise.resolve();
  #externalHealth;
  #checkedAt = 0;
  #configured = false;
  #deferred = false;
  #retry;
  #closed = false;
  #error = null;

  constructor({ builtinHost, builtin = builtinHost, home, homeDir = home ?? homedir(),
    adminClient, externalClient = adminClient ?? new MacAgentAdminClient(getMacAgentPaths(join(homeDir, '.mac-agent-mcp'))),
    settings = {}, env = process.env, enabled = true } = {}) {
    this.builtin = builtin;
    this.external = externalClient;
    this.paths = externalClient.paths;
    this.homeDir = homeDir;
    this.env = env;
    this.enabled = enabled;
    this.settings = settings;
    this.configuredMode = 'auto';
    this.resolvedMode = 'unavailable';
    this.hostConnectorId = DEFAULT_HOST_CONNECTOR_ID;
    this.hostPort = 0;
  }

  #serialize(fn) {
    const result = this.#queue.then(fn);
    this.#queue = result.catch(() => {});
    return result;
  }

  onSettingsUpdated(settings) {
    return this.#serialize(() => this.#apply(settings));
  }

  async #apply(settings) {
    if (this.#closed) return;
    clearTimeout(this.#retry);
    this.settings = settings;
    const cfg = settings?.platforms?.['gemini-desktop'] ?? {};
    const mode = this.env.TENSA_MAC_HOST_MODE || this.env.AGY_SUBAGENTS_MAC_HOST_MODE || cfg.hostMode || 'auto';
    const port = cfg.hostPort ?? 0;
    const connectorId = cfg.hostConnectorId || DEFAULT_HOST_CONNECTOR_ID;
    const strict = cfg.hostStrictSession === true;
    const useLegacyBridgeDir = cfg.useLegacyBridgeDir === true;
    // Resolve auto once per explicit mode selection, including across failed probes.
    if (!this.#configured || mode !== this.configuredMode) {
      this.targetMode = mode === 'auto' ? (legacyInstalled(this.homeDir) ? 'external' : 'builtin') : mode;
    }
    this.#configured = true;
    this.configuredMode = mode;
    const host = this.builtin;
    this.#deferred = false;
    if (this.#runModeMap.size || host?.hasBlockingWork()) {
      this.#deferred = this.targetMode !== this.resolvedMode || port !== this.hostPort ||
        connectorId !== this.hostConnectorId || strict !== this.hostStrictSession ||
        useLegacyBridgeDir !== this.useLegacyBridgeDir;
      // Interactive shell calls and jobs can outlive the last run. Recheck
      // without depending on a subsequent settings save or UI probe.
      if (this.#deferred && !this.#runModeMap.size) {
        this.#retry = setTimeout(() => this.#serialize(() => this.#ready()), 500).unref();
      }
      return;
    }
    this.#error = null;
    try {
      if (!['builtin', 'external'].includes(this.targetMode)) throw Error('Invalid hostMode.');
      validateConnectorId(connectorId);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid hostPort.');
      this.hostPort = port;
      this.hostConnectorId = connectorId;
      this.hostStrictSession = strict;
      this.useLegacyBridgeDir = useLegacyBridgeDir;
      if (host?.running && (this.targetMode !== 'builtin' || host.hostPort !== port ||
          host.connectorId !== connectorId || Boolean(host.useLegacyBridgeDir) !== useLegacyBridgeDir)) await host.stop();
      this.resolvedMode = this.targetMode;
      if (this.resolvedMode === 'builtin') {
        if (!this.enabled || !host) throw Error('Built-in Mac host disabled.');
        Object.assign(host, { hostPort: port, connectorId, hostStrictSession: strict, useLegacyBridgeDir });
        if (host.runs) host.runs.hostStrictSession = strict;
        if (!host.running) await host.start();
      }
    } catch (error) {
      if (host?.running) await host.stop().catch(() => {});
      this.resolvedMode = 'unavailable';
      this.#error = error.message;
    }
  }

  async #ready() {
    if (!this.#configured || (this.#deferred && !this.#runModeMap.size)) await this.#apply(this.settings);
  }

  #proofKey(runId, generation = null) {
    return `${runId}\0${generation ?? ''}`;
  }

  #recordDrainProof({ runId, generation = null, hostMode, result, legacyUnversioned = false }) {
    const alive = stillAliveCount(result?.still_alive);
    const inFlight = Number.isSafeInteger(result?.in_flight_calls) && result.in_flight_calls >= 0
      ? result.in_flight_calls
      : null;
    const isLegacy = Boolean(legacyUnversioned && hostMode === 'external' && !generation);
    const runMismatch = Boolean(result?.run_id && result.run_id !== runId);
    const hasUnexpectedGen = isLegacy && Boolean(result?.generation);
    const genMismatch = Boolean(generation && result?.generation && result.generation !== generation);
    const missingVersionedExternalGen = Boolean(hostMode === 'external' && generation && !result?.generation);

    let state = 'unconfirmed';
    if (!runMismatch && !hasUnexpectedGen && !genMismatch && !missingVersionedExternalGen && alive !== null && inFlight !== null) {
      if (result?.state != null) {
        if (result.state === 'drained') {
          state = alive === 0 && inFlight === 0 ? 'drained' : 'unconfirmed';
        } else if (['draining', 'escaped', 'unconfirmed'].includes(result.state)) {
          state = result.state;
        }
      } else if (result?.status === 'revoked') {
        state = alive > 0 ? 'escaped' : inFlight > 0 ? 'draining' : 'drained';
      }
    }

    const resolvedGeneration = isLegacy ? null : (generation ?? result?.generation ?? null);
    const confirmedAt = state === 'drained' && alive === 0 && inFlight === 0
      ? new Date().toISOString()
      : null;
    const proof = {
      runId,
      generation: resolvedGeneration,
      hostMode,
      state,
      still_alive: alive,
      in_flight_calls: inFlight,
      ...(isLegacy ? { legacyUnversioned: true } : {}),
      confirmedAt
    };
    this.#drainProofs.set(this.#proofKey(runId, resolvedGeneration), proof);
    this.#latestDrainProofByRunId.set(runId, proof);
    return { ...proof };
  }

  #inspectBridgeMigration() {
    const host = this.builtin;
    if (!host) {
      return {
        legacyScriptPresent: false,
        fallbackAvailable: false,
        activeDir: null,
        recommendedCommand: null,
        warningCode: null
      };
    }
    const defaultDir = host.defaultBridgeDir ?? host.bridgeDir ?? null;
    const legacyDir = host.legacyBridgeDir ?? null;
    const activeDir = host.bridgeDir ?? null;
    let legacyScriptPresent = false;
    if (legacyDir && legacyDir !== defaultDir) {
      try {
        legacyScriptPresent = Boolean(lstatSync(join(legacyDir, 'bridge.mjs'), { throwIfNoEntry: false })?.isFile());
      } catch {
        legacyScriptPresent = false;
      }
    }
    let defaultEndpointPresent = false;
    if (defaultDir) {
      try {
        defaultEndpointPresent = Boolean(lstatSync(join(defaultDir, 'endpoint.json'), { throwIfNoEntry: false })?.isFile());
      } catch {
        defaultEndpointPresent = false;
      }
    }
    const useLegacy = Boolean(host.useLegacyBridgeDir);
    const fallbackAvailable = Boolean(legacyScriptPresent && !useLegacy && defaultEndpointPresent);
    const recommendedCommand = defaultDir
      ? [process.execPath, join(defaultDir, 'bridge.mjs')].map(shSingleQuote).join(' ')
      : null;
    const warningCode = useLegacy
      ? 'legacy-bridge-dir-active'
      : legacyScriptPresent
        ? 'legacy-bridge-script-present'
        : null;
    return {
      legacyScriptPresent,
      fallbackAvailable,
      activeDir,
      recommendedCommand,
      warningCode
    };
  }

  snapshot({ connectorSetup = false } = {}) {
    const mode = this.resolvedMode;
    const external = mode === 'external';
    const host = this.builtin;
    const activity = external ? null : host?.activitySnapshot();
    const health = external ? this.#externalHealth : null;
    const bridgeArtifactsOk = external ? true : activity?.bridgeArtifactsOk !== false;
    const ok = external ? !!health?.ok : mode === 'builtin' && !!host?.running && bridgeArtifactsOk;
    return {
      ok, mode, configuredMode: this.configuredMode,
      port: external ? health?.port ?? null : host?.port || null,
      portMode: external ? 'external' : this.hostPort ? 'fixed' : 'dynamic',
      pid: external ? health?.pid ?? null : ok ? process.pid : null,
      version: external ? health?.version ?? null : PLUGIN_VERSION,
      armed: external ? !!health?.ok : !!activity?.armed,
      // Only the owner-side coordinator needs session identity. Keep it out of UI/diagnostic snapshots.
      ...(connectorSetup && !external && {
        bridgeInitializations: host?.sessions?.bridgeInitializations ?? 0,
        bridgeEpoch: host?.instanceId ?? null
      }),
      armedSource: activity?.armedSource ?? 'none',
      legacyContinuityEligible: activity?.legacyContinuityEligible === true,
      bridgeArtifactsMissing: !external && mode === 'builtin' && !!host?.running && !bridgeArtifactsOk,
      useLegacyBridgeDir: Boolean(host?.useLegacyBridgeDir),
      bridgeMigration: this.#inspectBridgeMigration(),
      activeSessions: activity?.activeSessions ?? health?.active_sessions ?? 0,
      sharedSessions: activity?.sharedSessions ?? health?.shared_sessions ?? 0,
      activeRuns: activity?.activeRuns ?? health?.active_runs ?? this.#runModeMap.size,
      connectorId: this.hostConnectorId, bridgePath: host?.bridgePath ?? null, endpointDir: host?.bridgeDir ?? null,
      bridgeCommand: host?.bridgePath
        ? [process.execPath, host.bridgePath].map(shSingleQuote).join(' ')
        : null,
      persistenceMode: host?.requiresResidency ? 'conditional-keepalive' : 'on-demand',
      upgradeReady: !this.#runModeMap.size && !host?.hasBlockingWork() && !health?.active_runs,
      fallbackReason: this.#deferred ? 'active-work' :
        this.configuredMode === 'auto' && external ? 'legacy-installation' : null,
      error: this.#error ?? activity?.bridgeError ?? health?.error ?? null
    };
  }

  async resolveStatus({ force = false } = {}) {
    await this.#serialize(() => this.#ready());
    if (this.resolvedMode === 'external' && (force || Date.now() - this.#checkedAt > 5000)) {
      try { this.#externalHealth = await this.external.health(); }
      catch (error) { this.#externalHealth = { ok: false, error: error.message }; }
      this.#checkedAt = Date.now();
    }
    return this.snapshot();
  }

  health() { return this.resolveStatus({ force: true }); }

  async issueRun(spec) {
    return this.#serialize(async () => {
      await this.#ready();
      const mode = this.resolvedMode;
      if (this.#closed || mode === 'unavailable') throw Error(this.#error || 'Mac host unavailable.');
      if (this.#deferred) throw Error('Mac host settings change pending.');
      if (this.#runModeMap.has(spec.runId)) throw Error('Run already issued.');
      const host = this.builtin;
      if (mode === 'builtin') {
        const bridgeCheck = host?.ensureBridgeArtifacts?.({ repair: true });
        if (bridgeCheck && !bridgeCheck.ok) {
          throw Object.assign(Error(bridgeCheck.error || 'Mac bridge artifacts missing.'), { code: 'host-not-connected' });
        }
        if (!host?.armed) throw Object.assign(Error('Mac bridge has not initialized this host.'), { code: 'host-not-connected' });
        host.ownerLock?.assertHeld(host.ownerEpoch);
        if (host.isDraining()) throw Error('Mac host stopping.');
      }
      if (spec.memoryIsolated === true && mode !== 'builtin') {
        throw Error('Memory isolation requires the built-in PathGuard host.');
      }
      const issued = mode === 'builtin' ? host.runs.issue(spec) : await this.external.issueRun(spec);
      const generation = issued?.generation ?? null;
      const legacyUnversioned = mode === 'external' && !generation;
      this.#runModeMap.set(spec.runId, { mode, generation, legacyUnversioned });
      const { run_id, run_token, run_secret, receipt_bound, status, expires_at } = issued;
      return { run_id, run_token, run_secret, receipt_bound: !!receipt_bound, hostMode: mode, status, expires_at, generation };
    });
  }

  #mode(runId) {
    if (this.#closed) throw Error('Unknown Mac host run.');
    const lease = this.#runModeMap.get(runId);
    if (lease) return lease.mode;
    if (this.builtin?.runs?.runs?.has(runId)) return 'builtin';
    throw Error('Unknown Mac host run.');
  }

  async renewRun(runId, ttlSec = 1800, delivery) {
    return this.#mode(runId) === 'builtin' ? this.builtin.runs.renew(runId, { ttlSec, delivery })
      : this.external.renewRun(runId, ttlSec, delivery);
  }

  rotateDelivery(runId, { taskId, turn, nonce, round, archive = true, reversible = false }) {
    if (this.#mode(runId) === 'external') return { rotated: false, external: true };
    const rollback = this.builtin.runs.rotateDelivery(runId, { taskId, turn, nonce, round, archive, reversible });
    return { rotated: true, ...(reversible && { rollback }) };
  }

  async getRunStatus(runId) {
    return this.#mode(runId) === 'builtin' ? this.builtin.runs.status(runId) : this.external.getRunStatus(runId);
  }

  getActiveLeaseGeneration(runId) {
    const lease = this.#runModeMap.get(runId);
    if (lease) return lease.generation ?? null;
    if (this.builtin?.runs?.runs?.has(runId)) {
      return this.builtin.runs.runs.get(runId)?.generation ?? null;
    }
    return null;
  }

  async revokeRun(runId) {
    const mode = this.#mode(runId);
    const lease = this.#runModeMap.get(runId);
    const result = await (mode === 'builtin' ? this.builtin.revokeRun(runId) : this.external.revokeRun(runId));
    const legacyUnversioned = Boolean(lease?.legacyUnversioned || (mode === 'external' && !lease?.generation && !result?.generation));
    const generation = legacyUnversioned ? null : (lease?.generation ?? result?.generation ?? null);
    const proof = this.#recordDrainProof({ runId, generation, hostMode: mode, result, legacyUnversioned });
    // A late second revoke must never unpin a newer issue of the same run ID.
    if (proof.state === 'drained' && proof.still_alive === 0 && proof.in_flight_calls === 0 &&
        this.#runModeMap.get(runId) === lease) {
      this.#runModeMap.delete(runId);
      if (this.#deferred && !this.#runModeMap.size) await this.#serialize(() => this.#ready());
    }
    return { ...result, generation };
  }

  getDrainProof({ runId, generation = null, hostMode = null } = {}) {
    if (!runId) return null;
    if (generation != null) {
      const exact = this.#drainProofs.get(this.#proofKey(runId, generation));
      if (exact && (!hostMode || exact.hostMode === hostMode)) return { ...exact };
    } else {
      const latest = this.#latestDrainProofByRunId.get(runId);
      if (latest && (!hostMode || latest.hostMode === hostMode)) return { ...latest };
    }
    if ((hostMode == null || hostMode === 'builtin') && this.builtin?.runs?.runs?.has(runId)) {
      const st = this.builtin.runs.status(runId);
      if (generation != null && st.generation && st.generation !== generation) return null;
      const still_alive = Number.isFinite(st.still_alive) ? st.still_alive : 0;
      const in_flight_calls = Number.isFinite(st.in_flight_calls) ? st.in_flight_calls : 0;
      const state = st.state
        ?? (st.status === 'revoked'
          ? (still_alive > 0 ? 'escaped' : in_flight_calls > 0 ? 'draining' : 'drained')
          : 'draining');
      return {
        runId,
        generation: st.generation ?? generation ?? null,
        hostMode: 'builtin',
        state,
        still_alive,
        in_flight_calls,
        confirmedAt: state === 'drained' && still_alive === 0 && in_flight_calls === 0
          ? new Date().toISOString()
          : null
      };
    }
    return null;
  }

  async reconcileDrain({ runId, generation = null, hostMode = null } = {}) {
    const cached = this.getDrainProof({ runId, generation, hostMode });
    if (cached && cached.state === 'drained' && cached.still_alive === 0 && cached.in_flight_calls === 0) {
      return cached;
    }
    const lease = this.#runModeMap.get(runId);
    const targetMode = hostMode
      ?? lease?.mode
      ?? (this.builtin?.runs?.runs?.has(runId) ? 'builtin' : this.resolvedMode);
    // Never revoke a newer lease or mismatched hostMode when reconciling an older generation.
    if (lease && ((generation != null && lease.generation && lease.generation !== generation)
        || (hostMode && lease.mode !== hostMode))) {
      return {
        runId,
        generation,
        hostMode: targetMode || 'unavailable',
        state: 'unconfirmed',
        still_alive: null,
        in_flight_calls: null,
        confirmedAt: null
      };
    }
    try {
      if (targetMode === 'builtin' && this.builtin?.runs?.runs?.has(runId)) {
        const row = this.builtin.runs.runs.get(runId);
        if (generation != null && row?.generation && row.generation !== generation) {
          return {
            runId,
            generation,
            hostMode: 'builtin',
            state: 'unconfirmed',
            still_alive: null,
            in_flight_calls: null,
            confirmedAt: null
          };
        }
        const res = await this.builtin.revokeRun(runId);
        const proof = this.#recordDrainProof({ runId, generation: res?.generation ?? generation ?? row?.generation ?? null, hostMode: 'builtin', result: res });
        if (proof.state === 'drained' && proof.still_alive === 0 && proof.in_flight_calls === 0 &&
            this.#runModeMap.get(runId) === lease && lease) {
          this.#runModeMap.delete(runId);
        }
        return proof;
      }
      if (targetMode === 'external' && this.external) {
        const res = await this.external.revokeRun(runId);
        const legacyUnversioned = Boolean(lease?.legacyUnversioned || (!generation && !res?.generation));
        const proof = this.#recordDrainProof({ runId, generation: legacyUnversioned ? null : generation, hostMode: 'external', result: res, legacyUnversioned });
        if (proof.state === 'drained' && proof.still_alive === 0 && proof.in_flight_calls === 0 &&
            this.#runModeMap.get(runId) === lease && lease) {
          this.#runModeMap.delete(runId);
        }
        return proof;
      }
    } catch {}
    return cached ?? {
      runId,
      generation,
      hostMode: targetMode || 'unavailable',
      state: 'unconfirmed',
      still_alive: null,
      in_flight_calls: null,
      confirmedAt: null
    };
  }

  acknowledgeDrain({ runId, generation = null } = {}) {
    const proof = this.getDrainProof({ runId, generation });
    if (!runId) return proof;
    if (generation != null) {
      this.#drainProofs.delete(this.#proofKey(runId, generation));
      const latest = this.#latestDrainProofByRunId.get(runId);
      if (latest && latest.generation === generation) {
        this.#latestDrainProofByRunId.delete(runId);
      }
    } else {
      this.#latestDrainProofByRunId.delete(runId);
      const prefix = `${runId}\0`;
      for (const key of [...this.#drainProofs.keys()]) {
        if (key.startsWith(prefix)) this.#drainProofs.delete(key);
      }
    }
    return proof;
  }

  subscribeRunEvents({ runId, runSecret, onVerifiedEvent }) {
    const notify = event => {
      try { Promise.resolve(onVerifiedEvent(event)).catch(() => {}); } catch {}
    };
    if (this.#mode(runId) === 'external') {
      return new MacAgentEventsTailer({ eventsPath: this.paths?.eventsJsonl, runId, runSecret, onVerifiedEvent: notify });
    }
    let verifiedEvents = 0;
    const sub = this.builtin.runs.subscribeRunEvents({ runId, onVerifiedEvent(event) {
      verifiedEvents++;
      notify(event);
    } });
    const stats = () => ({ verifiedEvents, signatureFailures: 0, parseErrors: 0, readErrors: 0 });
    return { start() {}, poll() { return false; }, stop() { sub.stop(); return stats(); }, stats };
  }

  async verifyBridgeConnectivity() {
    const start = performance.now();
    const status = await this.health();
    const builtin = status.mode === 'builtin';
    const instance = this.builtin?.instanceId;
    let error = null, bridgeProtocol = null;
    try {
      if (!status.ok) throw Error(status.error || 'Mac host unavailable.');
      if (builtin) {
        const endpoint = readEndpoint(this.builtin.bridgeDir);
        await probeEndpoint(endpoint, this.builtin);
        bridgeProtocol = endpoint.bridgeProtocol;
      }
    } catch (err) { error = err instanceof SyntaxError ? 'Malformed bridge response or endpoint.' : err.message; }
    if (builtin) this.builtin.recheckLegacyContinuity?.();
    const latest = this.snapshot();
    if (latest.mode !== status.mode || (builtin && this.builtin.instanceId !== instance)) {
      error = 'Host changed during verification.';
    }
    const serviceOk = !error && latest.ok;
    return { ...latest, ok: serviceOk, serviceOk, error: error || latest.error,
      bridgeProtocol: serviceOk ? bridgeProtocol : null,
      hostsysAbi: builtin ? this.builtin.hostsys.hostsysAbi : null,
      rttMs: Math.round(performance.now() - start) };
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#retry);
    await this.#queue;
    await this.builtin?.stop();
    this.resolvedMode = 'unavailable';
  }
}
