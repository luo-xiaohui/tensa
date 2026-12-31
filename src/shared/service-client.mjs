import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { assertTemplateCapability } from './template-contract.mjs';
import { assertMemoryIsolationCapability } from './memory-isolation.mjs';
import { requiresHandoffV1 } from './handoff-contract.mjs';
import { requiresVerificationV1, VERIFICATION_STATUSES, VERIFICATION_LIMITS, toVerificationSummary } from './verification-contract.mjs';
import { getDataPaths, LIMITS } from './constants.mjs';

const exec = promisify(execFile);
export const DEFAULT_SERVICE_LABEL = 'io.tensa.daemon';
export const SERVICE_LABEL_RE = /^(?:io\.tensa\.daemon|local\.agy-subagents)(?:\.test-[a-z0-9-]+)?$/;

export function serviceLabel(paths) {
  const path = join(paths.stateDir, 'service.json');
  if (!existsSync(path)) return '';
  const { label } = JSON.parse(readFileSync(path, 'utf8'));
  if (!SERVICE_LABEL_RE.test(label)) throw new Error('Invalid service label.');
  return label;
}

export async function activate(paths, { platform = process.platform, execFile: runExec = exec, getuid = process.getuid } = {}) {
  if (platform !== 'darwin') {
    throw Object.assign(
      new Error('On-demand service activation via launchctl requires macOS.'),
      { code: 'unsupported-platform' }
    );
  }
  const label = serviceLabel(paths);
  if (!label) return false;
  await runExec('/bin/launchctl', ['kickstart', 'gui/' + getuid() + '/' + label], {timeout: 18000});
  return true;
}

const disconnected = message => Object.assign(new Error(message), {code:'connection-lost'});
const queries = new Set(['panel.read','subagent_list','subagent_read','daemon_status','get_settings','get_session_detail','get_run_events','ui.snapshot']);

function publicSignal(signal) {
  return typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(signal) ? signal : null;
}

// Both ends of the public read protocol use this allowlist. Only text may contain command content.
export function publicVerificationPage(page) {
  if (!page?.found) return { found: false, section: 'verify' };
  const { configured, agentStatus, verification, snapshot, text, nextOffset, totalChars } = page;
  const commands = (page.commands ?? []).slice(0, VERIFICATION_LIMITS.maxCommands).map((row, index) => ({
    index: Number.isInteger(row.index) && row.index >= 0 && row.index < VERIFICATION_LIMITS.maxCommands ? row.index : index,
    status: VERIFICATION_STATUSES.includes(row.status) ? row.status : 'failed',
    exitCode: Number.isSafeInteger(row.exitCode) ? row.exitCode : null,
    signal: publicSignal(row.signal ?? row.exitSignal ?? null),
    timedOut: row.timedOut === true || row.status === 'timed_out',
    durationMs: Number.isSafeInteger(row.durationMs) ? row.durationMs : 0,
    truncated: row.truncated === true, incomplete: row.incomplete === true
  }));
  return { found: true, configured, section: 'verify', agentStatus,
    verification: toVerificationSummary(verification), snapshot, commands, text, nextOffset, totalChars };
}

export class DaemonUdsClient {
  constructor(paths = getDataPaths(), { onPush, onClose, autoActivate = true, handshakeTimeoutMs = 10_000, role } = {}) {
    this.paths = paths;
    this.autoActivate = autoActivate;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.role = role;
    this.socketPath = paths.daemonSock;
    this.onPush = onPush;
    this.onClose = onClose;
    this.closed = false;
    this.conn = null; // { gen, sock, pending, decoder, buffer }
    this.connecting = null;
    this.connGen = 0;
    this.nextId = 1;
    this.ownerEpoch = 0;
  }

  connect() { return this._ensureConnected(); }

  async _ensureConnected() {
    if (this.closed) throw disconnected('Connection closed.');
    if (this.conn && !this.conn.sock.destroyed) return this.conn;
    if (!this.activating) this.activating = this._connectOrStart().finally(() => { this.activating = null; });
    return this.activating;
  }

  async _connectOrStart() {
    try { return await this._connect(); }
    catch (err) {
      if (!this.autoActivate) {
        if (['ENOENT','ECONNREFUSED'].includes(err.code)) err.code = 'daemon-unavailable';
        throw err;
      }
      if (this.closed || !['ENOENT','ECONNREFUSED'].includes(err.code) || !await activate(this.paths)) throw err;
    }
    let last;
    for (const ms of [50,100,200,400,800,1000,1500,2000,2500,3000]) {
      await delay(ms);
      if (this.closed) throw disconnected('Connection closed.');
      try { return await this._connect(); }
      catch (err) {
        if (!['ENOENT','ECONNREFUSED'].includes(err.code)) throw err;
        last = err;
      }
    }
    throw last;
  }

  async _connect() {
    if (this.conn && this.conn.sock && !this.conn.sock.destroyed) return this.conn;
    if (this.connecting) return this.connecting;

    const gen = ++this.connGen;
    this.connecting = new Promise((resolveConn, rejectConn) => {
      const sock = this.opening = net.createConnection(this.socketPath);
      const state = {
        gen,
        sock,
        pending: new Map(),
        decoder: new StringDecoder('utf8'),
        buffer: ''
      };
      let helloSettled = false;

      const handshakeTimer = setTimeout(() => {
        if (!helloSettled) {
          sock.destroy();
          failConn(Object.assign(new Error(`Handshake timeout connecting to tensad (${this.socketPath}).`), { code: 'daemon-unavailable' }));
        }
      }, this.handshakeTimeoutMs);
      if (typeof handshakeTimer.unref === 'function') handshakeTimer.unref();

      const failConn = err => {
        clearTimeout(handshakeTimer);
        if (!helloSettled) {
          helloSettled = true;
          if (this.connGen === gen) this.connecting = null;
          rejectConn(err);
        }
        for (const req of state.pending.values()) {
          clearTimeout(req.timer);
          req.reject(disconnected(err.message));
        }
        state.pending.clear();
        if (this.conn === state) {
          this.conn = null;
          this.onClose?.(state);
        }
      };

      sock.on('error', failConn);
      sock.on('close', () => failConn(disconnected('Disconnected from tensad.')));
      sock.on('connect', () => {
        sock.write(JSON.stringify({ type: 'hello', role: this.role }) + '\n');
      });

      sock.on('data', chunk => {
        state.buffer += state.decoder.write(chunk);
        const recvLimit = Math.max(LIMITS.MAX_MCP_FRAME_BYTES * 2, LIMITS.MAX_UDS_WRITE_BUFFER_BYTES || 0);
        if (state.buffer.length > recvLimit) {
          sock.destroy();
          failConn(new Error('UDS frame exceeded maximum buffer size.'));
          return;
        }
        let idx;
        while ((idx = state.buffer.indexOf('\n')) >= 0) {
          const line = state.buffer.slice(0, idx).trim();
          state.buffer = state.buffer.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }

          if (msg.type === 'hello_ack') {
            if (!helloSettled) {
              clearTimeout(handshakeTimer);
              helloSettled = true;
              if (this.connGen === gen) this.connecting = null;
              if (msg.ok) {
                this.ownerEpoch = Number(msg.ownerEpoch || 0);
                if (this.closed) { sock.destroy(); rejectConn(disconnected('Closed.')); return; }
                this.conn = state;
                state.epoch = this.ownerEpoch;
                state.role = msg.role;
                state.capabilities = msg.capabilities ?? {};
                resolveConn(state);
              } else {
                sock.destroy();
                rejectConn(Object.assign(new Error(`tensad rejected peer authentication: ${msg.error}`), { code: 'peer-denied' }));
              }
            }
            continue;
          }

          if (this.conn !== state) continue;
          if (msg.type === 'host_push') { this.onPush?.(msg, state); continue; }
          const req = state.pending.get(msg.id);
          if (!req) continue;
          if (msg.type === 'wait_progress') {
            req.onProgress?.(msg);
            continue;
          }
          clearTimeout(req.timer);
          state.pending.delete(msg.id);
          if (msg.ok) {
            req.resolve(msg.result);
          } else {
            const err = new Error(msg.error?.message || 'Daemon RPC failed');
            err.code = msg.error?.code || 'rpc-error';
            Object.assign(err, msg.error, { remote: true });
            req.reject(err);
          }
        }
      });
    });
    return this.connecting;
  }

  async call(method, params = {}, options = {}) {
    const state = await this._ensureConnected();
    // A queue command key only deduplicates while the item exists. After dispatch,
    // a transparent retry could enqueue it again or interrupt the replacement run.
    const durable = method === 'subagent_fork' || (method === 'subagent_run' && (params.operation ?? 'run') === 'run');
    const safe = queries.has(method) || (durable && params.idempotencyKey?.trim());
    try { return await this.request(state, method, params, options); }
    catch (err) {
      if (err.remote || !['connection-lost','rpc-timeout'].includes(err.code)) throw err;
      if (safe && !this.closed && !options.signal?.aborted) {
        // A stable key is looked up by the owner before admission. Keep it
        // unchanged across the retry, including after a new owner epoch.
        const fresh=await this._ensureConnected();
        if(options.signal?.aborted)throw err;
        return this.request(fresh, method, params, options);
      }
      if (!['subagent_wait','host.register','host.heartbeat','wake.ack','ui.subscribe'].includes(method)) {
        throw Object.assign(new Error('Connection interrupted. Check existing tasks before retrying this operation.'), { code: 'outcome-unknown' });
      }
      throw err;
    }
  }

  async request(state, method, params = {}, { onProgress, timeout } = {}) {
    if (this.conn !== state || state.sock.destroyed) throw disconnected('Stale connection.');
    // Check the actual connection, including a retry after an owner change.
    assertTemplateCapability(state.capabilities, method, params);
    assertMemoryIsolationCapability(state.capabilities, method, params);
    if (state.capabilities?.handoffV1 !== true && requiresHandoffV1(method, params)) {
      throw Object.assign(new Error('当前服务版本不支持交接，请更新并重启服务。'), { code: 'handoff-backend-incompatible' });
    }
    if (state.capabilities?.verificationV1 !== true &&
        requiresVerificationV1(method, params)) {
      throw Object.assign(new Error('当前服务版本不支持验证，请更新并重启服务。'), { code: 'verify-backend-incompatible' });
    }
    const id = this.nextId++;
    const waitCap = method === 'subagent_wait' && params.waitMs == null ? 240000 : Number(params?.waitMs || 0);
    const timeoutMs = timeout || Math.max(60_000, waitCap + 30_000);
    return await new Promise((resolveCall, rejectCall) => {
      const timer = timeout === null ? null : setTimeout(() => {
        state.pending.delete(id);
        const err = new Error(`Daemon RPC "${method}" timed out after ${timeoutMs}ms.`);
        err.code = 'rpc-timeout';
        rejectCall(err);
      }, timeoutMs);
      timer?.unref?.();
      state.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer, onProgress });
      state.sock.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  sendCancelWait(waitId) {
    if (this.conn?.sock && !this.conn.sock.destroyed) {
      const id = this.nextId++;
      try { this.conn.sock.write(JSON.stringify({ id, method: 'cancel_wait', params: { waitId } }) + '\n'); } catch {}
      return;
    }
    if (this.connecting) {
      this.connecting.then(state => {
        if (state?.sock && !state.sock.destroyed) {
          const id = this.nextId++;
          try { state.sock.write(JSON.stringify({ id, method: 'cancel_wait', params: { waitId } }) + '\n'); } catch {}
        }
      }).catch(() => {});
    }
  }

  close() {
    this.closed = true;
    this.opening?.destroy();
    this.conn?.sock?.destroy();
    this.conn = null;
  }
}
