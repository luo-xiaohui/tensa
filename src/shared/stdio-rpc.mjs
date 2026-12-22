import { readNdjsonLines } from './ndjson.mjs';

export function rpcError(code, message, data) {
  return Object.assign(new Error(message), { code, data });
}

// Stdio has two independent request ID spaces. Route server requests before
// looking at the client pending map, even when both sides choose the same ID.
export function createStdioRpc(proc, {
  jsonrpc = false, timeoutMs = 15000, maxBufferedBytes = 2 * 1024 * 1024, controlReserveBytes = 64 * 1024,
  onNotification, onRequest, onActivity
} = {}) {
  const pending = new Map();
  let next = 0, failure;
  const closed = Promise.withResolvers();
  const prefix = jsonrpc ? { jsonrpc: '2.0' } : {};
  function fail(error) {
    if (failure) return;
    failure = error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
    closed.resolve(error);
  }
  function send(message, { priority = 'normal' } = {}) {
    if (failure) throw failure;
    if (!proc.stdin.writable) throw rpcError('rpc-closed', 'RPC input closed');
    // One ordered stream. Keep capacity for replies and cancellation even when normal writes stall.
    const frame = JSON.stringify({ ...prefix, ...message }) + '\n';
    const limit = maxBufferedBytes + (priority === 'control' ? controlReserveBytes : 0);
    if (Number(proc.stdin.writableLength || 0) + Buffer.byteLength(frame) > limit) {
      throw rpcError('rpc-backpressure', 'RPC stdin write buffer limit exceeded');
    }
    proc.stdin.write(frame);
  }
  function request(method, params, ms = timeoutMs, { priority = 'normal' } = {}) {
    if (failure) return Promise.reject(failure);
    const id = ++next;
    const p = Promise.withResolvers();
    const timer = ms > 0 ? setTimeout(() => {
      pending.delete(id);
      p.reject(rpcError('rpc-timeout', method + ' timed out'));
    }, ms) : null;
    timer?.unref?.();
    pending.set(id, p);
    try {
      send({ id, method, params }, { priority });
    } catch (err) {
      if (err.code === 'rpc-backpressure') {
        pending.delete(id);
        clearTimeout(timer);
        p.reject(err);
      } else fail(err);
    }
    return p.promise.finally(() => clearTimeout(timer));
  }
  function receive(line) {
    if (failure || !line.trim()) return;
    try {
      const msg = JSON.parse(line);
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw rpcError('rpc-invalid', 'Malformed RPC frame');
      onActivity?.();
      if (typeof msg.method === 'string') {
        if (!Object.hasOwn(msg, 'id')) {
          onNotification?.(msg.method, msg.params);
          return;
        }
        const { id, method, params } = msg;
        const reply = body => send({ id, ...body }, { priority: 'control' });
        Promise.resolve().then(() => onRequest?.(method, params, id)).then(result => {
          if (result === undefined) reply({ error: { code: -32601, message: 'Unsupported server request' } });
          else reply({ result });
        }, () => reply({ error: { code: -32603, message: 'Request denied' } })).catch(fail);
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(rpcError(msg.error.code, msg.error.message, msg.error.data));
      else if (Object.hasOwn(msg, 'result')) p.resolve(msg.result);
      else p.reject(rpcError('rpc-invalid', 'Missing RPC result'));
    } catch (err) { fail(err instanceof SyntaxError ? rpcError('rpc-invalid', 'Malformed RPC JSON') : err); }
  }
  const finish = readNdjsonLines(proc.stdout, receive, fail);
  const eof = () => { finish(); fail(rpcError('rpc-eof', 'RPC output closed')); };
  proc.once('error', fail);
  proc.stdin.on('error', fail);
  proc.stdout.on('error', fail);
  proc.stdout.once('end', eof);
  proc.once('close', eof);
  return {
    request,
    notify(method, params = {}, opts) {
      try { send({ method, params }, opts); }
      catch (err) {
        if (err.code !== 'rpc-backpressure') fail(err);
        throw err;
      }
    },
    closed: closed.promise, fail,
    end() { if (!proc.stdin.destroyed) proc.stdin.end(); }
  };
}
