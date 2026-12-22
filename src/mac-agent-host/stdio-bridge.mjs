#!/usr/bin/env node
import http from 'node:http';
import { createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { getDefaultPluginDataDir, getLegacyPluginDataDir } from '../shared/constants.mjs';
import { readSubagentRecursionEnv } from '../shared/env.mjs';
import { readEndpoint, verifyServerProof } from './discovery.mjs';
import { HTTP_VERSIONS, LEGACY, MARCH, MAX_REQUEST, MAX_RESPONSE, rpcError, isRequest } from './protocol.mjs';

const TOOL_TIMEOUT = 318_000;
const RECONNECT_MS = 15_000;
const errorWith = code => Object.assign(Error(code), { code });

function collect(res, limit, done, fail) {
  let bytes = 0;
  const parts = [];
  res.on('error', fail);
  res.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > limit) {
      fail(errorWith('ETOOBIG'));
      res.destroy();
    } else parts.push(chunk);
  });
  res.on('end', () => {
    try {
      done(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
    } catch (error) {
      fail(error);
    }
  });
}

const MAX_BRIDGE_CONNECTIONS = 4;
const MAX_TRANSIENT_RETRIES = 5;

// Agent.createConnection hands a socket to Node's authenticated request only after
// the unauthenticated parser has detached from that exact socket (the free event).
export class VerifiedAgent extends http.Agent {
  constructor(endpoint) {
    super({ keepAlive: true, maxSockets: MAX_BRIDGE_CONNECTIONS, maxTotalSockets: MAX_BRIDGE_CONNECTIONS, maxFreeSockets: 2 });
    this.endpoint = endpoint;
    this.probes = new Set();
    this.activeSockets = new Set();
    this.waiters = [];
    this.maxConnections = MAX_BRIDGE_CONNECTIONS;
    this.destroyed = false;
  }

  #pump() {
    while (!this.destroyed && this.waiters.length > 0 &&
        this.probes.size + this.activeSockets.size < this.maxConnections) {
      const next = this.waiters.shift();
      this.#openConnection(next.options, next.callback);
    }
  }

  destroy() {
    this.destroyed = true;
    const queued = this.waiters.splice(0);
    for (const waiter of queued) waiter.callback(errorWith('ECONNRESET'));
    for (const socket of this.probes) socket.destroy();
    for (const socket of this.activeSockets) socket.destroy();
    this.probes.clear();
    this.activeSockets.clear();
    super.destroy();
  }

  createConnection(options, callback) {
    if (this.destroyed) {
      callback(errorWith('ECONNRESET'));
      return;
    }
    if (this.probes.size + this.activeSockets.size >= this.maxConnections) {
      this.waiters.push({ options, callback });
      return;
    }
    this.#openConnection(options, callback);
  }

  #openConnection(_options, callback) {
    const { host, port, token, instanceId, ownerEpoch } = this.endpoint;
    const nonce = randomBytes(16).toString('hex');
    const socket = createConnection({ host, port });
    this.probes.add(socket);
    let accepted = false;
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      this.probes.delete(socket);
      clearTimeout(timer);
      socket.off('close', closed);
      socket.off('error', finish);
      socket.off('free', free);
      if (error || this.destroyed) {
        socket.destroy();
        this.#pump();
        callback(error || errorWith('ECONNRESET'));
        return;
      }
      this.activeSockets.add(socket);
      socket.once('close', () => {
        this.activeSockets.delete(socket);
        this.#pump();
      });
      callback(null, socket);
    };
    const closed = () => finish(errorWith('ECONNRESET'));
    const free = () => finish(accepted && socket.writable && !socket.destroyed ? null : errorWith('EPROOF'));
    const timer = setTimeout(() => finish(errorWith('ETIMEDOUT')), 1500);
    socket.once('error', finish);
    socket.once('close', closed);
    socket.once('free', free);
    const probe = http.request({
      host, port, method: 'GET', path: '/mcp/identify',
      headers: { 'X-Bridge-Nonce': nonce },
      agent: { keepAlive: true, addRequest(req) { req.onSocket(socket); } }
    }, res => {
      collect(res, 4096, text => {
        let value;
        try { value = JSON.parse(text); } catch {}
        accepted = res.statusCode === 200 && value?.bridgeProtocol === 1 &&
          value.instanceId === instanceId && value.ownerEpoch === ownerEpoch &&
          verifyServerProof(token, instanceId, ownerEpoch, nonce, value.proof);
        if (!accepted) finish(errorWith('EPROOF'));
      }, finish);
    });
    probe.on('error', finish);
    probe.end();
  }
}

function waitWithTimeout(promise, ms) {
  if (ms <= 0) return Promise.reject(errorWith('ETIMEDOUT'));
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(errorWith('ETIMEDOUT')), ms);
      timer.unref?.();
    })
  ]).finally(() => clearTimeout(timer));
}

function request(agent, message, sessionId, version, timeoutMs) {
  const { host, port, token, instanceId, path } = agent.endpoint;
  const data = message ? Buffer.from(JSON.stringify(message)) : Buffer.alloc(0);
  const headers = {
    Authorization: 'Bearer ' + token, 'X-Bridge-Instance-Id': instanceId,
    'Content-Length': data.length, 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', 'Mcp-Protocol-Version': version
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  return new Promise((resolve, reject) => {
    let written = false;
    const fail = error => {
      clearTimeout(timer);
      reject(Object.assign(error, { written }));
    };
    const req = http.request({ host, port, path, method: message ? 'POST' : 'DELETE', agent, headers }, res => {
      collect(res, MAX_RESPONSE, text => {
        clearTimeout(timer);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (res.statusCode === 503 && res.headers['x-bridge-retry-reason'] === 'draining') {
            let parsed = null;
            try { parsed = text ? JSON.parse(text) : null; } catch {}
            if (parsed?.reason === 'draining' && parsed?.dispatched === false) {
              return fail(Object.assign(errorWith('HTTP_503_DRAINING'), { dispatched: false }));
            }
          }
          if (res.statusCode === 409) {
            let parsed = null;
            try { parsed = text ? JSON.parse(text) : null; } catch {}
            if (parsed?.dispatched === false) {
              return fail(Object.assign(errorWith('HTTP_409'), {
                dispatched: false,
                reason: parsed.reason || 'instance-mismatch',
                retryable: parsed.retryable === true
              }));
            }
          }
          return fail(errorWith('HTTP_' + res.statusCode));
        }
        const session = res.headers['mcp-session-id'];
        let value = null;
        if (res.headers['content-type']?.startsWith('text/event-stream')) {
          const events = text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/)
            .filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n'))
            .filter(Boolean).map(line => JSON.parse(line));
          value = Array.isArray(message) ? events : events.find(v => v.id === message?.id);
        } else if (text) value = JSON.parse(text);
        if (message?.id !== undefined && (value?.id !== message.id || value.jsonrpc !== '2.0')) {
          return fail(errorWith('EBADRESPONSE'));
        }
        resolve({ value, session });
      }, fail);
    });
    const timer = setTimeout(() => {
      const error = errorWith('ETIMEDOUT');
      req.destroy(error);
      fail(error);
    }, timeoutMs);
    req.on('error', fail);
    // No authenticated bytes are queued until the verified socket is assigned.
    req.once('socket', () => {
      if (req.destroyed) return;
      written = true;
      req.end(data);
    });
  });
}

function client(dirOrResolver, { stderr = process.stderr } = {}) {
  const resolveDirs = typeof dirOrResolver === 'function' ? dirOrResolver : () => [dirOrResolver];
  let current, version, initialize;
  let warnedFallback = false;

  function readCandidateEndpoint() {
    const dirs = resolveDirs();
    if (!Array.isArray(dirs) || !dirs.length) throw errorWith('ENOENT');
    try {
      return readEndpoint(dirs[0]);
    } catch (firstError) {
      if (dirs.length > 1 && firstError?.code === 'ENOENT') {
        const fallback = readEndpoint(dirs[1]);
        if (!warnedFallback) {
          warnedFallback = true;
          try {
            stderr?.write?.(
              '[TENSA_BRIDGE_MIGRATION] Legacy bridge script fell back to default Tensa bridge directory; ' +
              'update your Gemini MCP command to the default bridge path.\n'
            );
          } catch {}
        }
        return fallback;
      }
      throw firstError;
    }
  }

  function refresh() {
    const next = readCandidateEndpoint();
    const old = current?.agent.endpoint;
    if (old && ['port', 'instanceId', 'ownerEpoch', 'token'].every(k => next[k] === old[k])) return false;
    if (current) {
      // Let already written calls finish on their original connection.
      current.agent.keepAlive = false;
      for (const pool of Object.values(current.agent.freeSockets)) {
        for (const socket of pool) socket.destroy();
      }
    }
    current = { agent: new VerifiedAgent(next), sessionId: undefined, binding: null, draining: false };
    return true;
  }

  // Simultaneous pre-write failures must share one replacement session. Keep it
  // attached to this endpoint even if another owner takes over during the await.
  // Normal requests always wait for the full initialize + initialized handshake.
  async function restore(target, sendInitialized, timeoutFn = null) {
    const restoreDeadline = Date.now() + RECONNECT_MS;
    const stepRemaining = () => {
      const own = Math.max(1, restoreDeadline - Date.now());
      return timeoutFn ? Math.min(own, timeoutFn()) : own;
    };
    const retry = await request(target.agent, initialize, undefined, version, stepRemaining());
    if (!retry.session || retry.value?.result?.protocolVersion !== version) throw errorWith('EBADSESSION');
    if (sendInitialized) {
      await request(
        target.agent,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        retry.session,
        version,
        stepRemaining()
      );
      target.sessionId = retry.session;
    }
    return retry.session;
  }

  async function forward(message) {
    const init = message.method === 'initialize';
    const ready = message.method === 'notifications/initialized';
    const legacy = init && message.params?.protocolVersion === LEGACY;
    if (init) {
      const requested = legacy ? MARCH : message.params?.protocolVersion;
      if (!HTTP_VERSIONS.includes(requested)) return rpcError(message.id, -32602, 'Unsupported MCP version');
      version = requested;
      message = { ...message, params: { ...message.params, protocolVersion: version } };
      initialize = undefined;
    } else if (!initialize) {
      return rpcError(message.id, -32000, 'Initialize first');
    }
    const deadline = Date.now() + RECONNECT_MS;
    const remaining = () => Math.max(1, deadline - Date.now());
    let delay = 40;
    let reload = init;
    let retriedExpired = false;
    let transientAttempts = 0;
    for (;;) {
      let target, used;
      let sending = false;
      try {
        if (reload) refresh();
        target = current;
        if (!target || target.draining) {
          throw Object.assign(errorWith('HTTP_503_DRAINING'), { dispatched: false, written: false });
        }
        if (!init && !target.sessionId) {
          if (ready) {
            used = await restore(target, false, remaining);
          } else {
            if (!target.binding) {
              const p = restore(target, true).finally(() => {
                if (target.binding === p) target.binding = null;
              });
              p.catch(() => {});
              target.binding = p;
            }
            await waitWithTimeout(target.binding, remaining());
            used = target.sessionId;
          }
        } else {
          used = init ? undefined : target.sessionId;
        }
        sending = true;
        const { value, session } = await request(target.agent, message, used,
          version, init || ready ? remaining() : TOOL_TIMEOUT);
        if (init && !value?.error) {
          if (!session || value?.result?.protocolVersion !== version) throw errorWith('EBADSESSION');
          initialize = message;
          target.sessionId = session;
          if (legacy) value.result.protocolVersion = LEGACY;
        } else if (ready && used && !target.sessionId) {
          target.sessionId = used;
        }
        return value;
      } catch (error) {
        const httpError = String(error.code).startsWith('HTTP_');
        const drainingRetry = error.code === 'HTTP_503_DRAINING' && error.dispatched === false;
        if (sending && error.written && !httpError) {
          if (message.method === 'tools/call') return rpcError(message.id, -32002, 'outcome-unknown');
          if (Array.isArray(message)) return message.filter(m => m?.id !== undefined).map(m =>
            m.method === 'tools/call' ? rpcError(m.id, -32002, 'outcome-unknown') :
              rpcError(m.id, -32001, 'Bridge unavailable'));
        }
        if (drainingRetry && target) {
          target.draining = true;
        }
        const beforeWrite = !error.written &&
          ['ECONNREFUSED', 'ENOENT', 'EPROOF', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code);
        const isInvalidEndpoint = !error.written &&
          (error instanceof SyntaxError || error?.message === 'Invalid bridge endpoint');
        const is409Retry = error.code === 'HTTP_409' && (init || !error.written) && error.dispatched === false;
        const transientRetry = (isInvalidEndpoint || is409Retry) && transientAttempts < MAX_TRANSIENT_RETRIES;
        if (transientRetry) transientAttempts++;
        // This host returns 404 only before dispatch. A late 404 must not
        // invalidate the replacement session shared by concurrent requests.
        const expired = error.code === 'HTTP_404' && !init && used && !retriedExpired;
        if (expired && target.sessionId === used) target.sessionId = undefined;
        const retry = drainingRetry || expired || transientRetry || ((init || ready) && !httpError) || beforeWrite;
        if (error.code === 'EPROOF' || is409Retry) {
          try { refresh(); } catch {}
        }
        if (!retry || Date.now() >= deadline) return rpcError(message.id, -32001, 'Bridge unavailable');
        reload = !expired;
        if (expired) {
          retriedExpired = true;
          continue;
        }
        await sleep(Math.min(remaining(), delay * (0.5 + Math.random())));
        if (Date.now() >= deadline) return rpcError(message.id, -32001, 'Bridge unavailable');
        delay = Math.min(640, delay * 2);
      }
    }
  }

  async function close() {
    if (!current) return;
    const { agent, sessionId } = current;
    if (sessionId) {
      try { await request(agent, null, sessionId, version, 1000); } catch {}
    }
    agent.destroy();
  }
  return { forward, close };
}

async function* lines(input) {
  let parts = [], length = 0;
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      length += part.length;
      if (length <= MAX_REQUEST) parts.push(part);
      if (end === -1) break;
      if (length) yield length > MAX_REQUEST ? null : Buffer.concat(parts);
      parts = [];
      length = 0;
      start = end + 1;
    }
  }
  if (length) yield length > MAX_REQUEST ? null : Buffer.concat(parts);
}

export async function runBridge({
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  bridgeDir,
  resolveDirs,
  env = process.env,
  scriptUrl = import.meta.url,
  home
} = {}) {
  const resolver = bridgeDir
    ? bridgeDir
    : (typeof resolveDirs === 'function'
      ? resolveDirs
      : () => resolveBridgeDirs({ env, scriptUrl, home }));
  const bridge = client(resolver, { stderr });
  const pending = new Set();
  async function send(value) {
    if (value && !output.write(JSON.stringify(value) + '\n')) await once(output, 'drain');
  }
  try {
    for await (const line of lines(input)) {
      if (!line) {
        await send(rpcError(null, -32600, 'Request too large'));
        continue;
      }
      let message;
      try {
        message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
      } catch {
        await send(rpcError(null, -32700, 'Parse error'));
        continue;
      }
      if (!isRequest(message) && !Array.isArray(message)) {
        await send(rpcError(null, -32600, 'Invalid Request'));
        continue;
      }
      const respond = async () => {
        const value = await bridge.forward(message);
        if (message.id !== undefined || Array.isArray(message)) await send(value);
      };
      if (['initialize', 'notifications/initialized'].includes(message.method)) {
        await Promise.all(pending);
        await respond();
      } else {
        const task = respond().finally(() => pending.delete(task));
        pending.add(task);
        if (pending.size >= 8) await Promise.race(pending);
      }
    }
    await Promise.all(pending);
  } finally {
    await bridge.close();
  }
}

export function resolveBridgeDirs({
  env = process.env,
  scriptUrl = import.meta.url,
  home = env?.HOME || homedir(),
  platform = process.platform
} = {}) {
  const explicitBridgeDir = env?.TENSA_BRIDGE_DIR || env?.AGY_MAC_AGENT_BRIDGE_DIR || null;
  const defaultBridgeDir = join(getDefaultPluginDataDir(home, platform, env), 'runtime', 'mac-agent-bridge');
  const legacyBridgeDir = join(getLegacyPluginDataDir(home), 'runtime', 'mac-agent-bridge');
  const legacyBridgeScript = resolve(join(legacyBridgeDir, 'bridge.mjs'));

  try {
    const selfPath = fileURLToPath(scriptUrl);
    const selfDir = dirname(selfPath);
    const isStandardLegacyScript = resolve(selfPath) === legacyBridgeScript;
    const canFallback = !explicitBridgeDir && isStandardLegacyScript && resolve(selfDir) !== resolve(defaultBridgeDir);
    if (existsSync(join(selfDir, 'endpoint.json'))) {
      return canFallback ? [selfDir, defaultBridgeDir] : [selfDir];
    }
    if (!explicitBridgeDir &&
        basename(selfPath) === 'bridge.mjs' && basename(selfDir) === 'mac-agent-bridge') {
      return canFallback ? [selfDir, defaultBridgeDir] : [selfDir];
    }
  } catch {}
  if (env?.TENSA_BRIDGE_DIR) return [env.TENSA_BRIDGE_DIR];
  if (env?.AGY_MAC_AGENT_BRIDGE_DIR) return [env.AGY_MAC_AGENT_BRIDGE_DIR];
  const data = env?.TENSA_DATA_DIR || env?.AGY_SUBAGENTS_DATA_DIR || getDefaultPluginDataDir(home, platform, env);
  return [join(data, 'runtime', 'mac-agent-bridge')];
}

export function resolveBridgeDir(options = {}) {
  return resolveBridgeDirs(options)[0];
}

export function formatRecursionDeniedMessage(env = process.env) {
  const src = env && typeof env === 'object' ? env : {};
  const rec = readSubagentRecursionEnv(src);
  const keys = ['TENSA_SUBAGENT_RUN_ID', 'TENSA_SUBAGENT_DEPTH', 'AGY_SUBAGENT_RUN_ID', 'AGY_SUBAGENT_DEPTH']
    .filter(k => String(src[k] ?? '').trim() !== '');
  return `[TENSA_BRIDGE_RECURSION_DENIED] Recursive subagent bridge launch denied keys=${keys.join(',') || 'none'} depth=${rec.depth}`;
}

export function scrubBridgeProcessEnv(env = process.env) {
  if (!env || typeof env !== 'object') return;
  for (const key of Object.keys(env)) {
    if (key.startsWith('TENSA_SUBAGENT_') || key.startsWith('AGY_SUBAGENT_') ||
        key === 'NODE_OPTIONS' || key.startsWith('DYLD_')) {
      delete env[key];
    }
  }
}

if (import.meta.main) {
  const env = process.env;
  if (readSubagentRecursionEnv(env).isManagedChild) {
    process.stderr.write(formatRecursionDeniedMessage(env) + '\n');
    process.exitCode = 1;
  } else {
    try {
      scrubBridgeProcessEnv(env);
      await runBridge();
    } catch (error) {
      const code = error?.code ? ` code=${error.code}` : '';
      const msg = String(error?.message || error || 'Unknown bridge error').replace(/[\r\n]+/g, ' ');
      process.stderr.write(`[TENSA_BRIDGE_FATAL]${code} ${msg}\n`);
      process.exitCode = 1;
    }
  }
}
