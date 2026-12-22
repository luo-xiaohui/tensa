import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { computeServerProof } from './discovery.mjs';
import { Sessions } from './sessions.mjs';
import {
  handleMessage, HTTP_VERSIONS, initializeResult, isRequest, MARCH, MAX_REQUEST, rpcError
} from './protocol.mjs';

const host = '127.0.0.1';

function reply(res, status, value, extraHeaders = {}) {
  if (value === undefined) return res.writeHead(status, extraHeaders).end();
  const data = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
    ...extraHeaders
  });
  res.end(data);
}

function authorized(value, expected) {
  const bytes = Buffer.from(value ?? '');
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

async function readJson(req, length) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > length || bytes > MAX_REQUEST) throw Error('Invalid body length');
    chunks.push(chunk);
  }
  if (bytes !== length) throw Error('Incomplete body');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export function createHttpTransport({
  hostPort = 0, token = randomBytes(32).toString('base64url'),
  instanceId = randomUUID(), ownerEpoch, buildId, sessions = new Sessions({ instanceId }),
  serverInfo, capabilities, dispatch
} = {}) {
  if (!Number.isInteger(hostPort) || hostPort < 0 || hostPort > 65535) throw Error('Invalid hostPort');
  const expected = Buffer.from('Bearer ' + token);
  let draining = false;
  let closed;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    serve(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else reply(res, 500);
    });
  });
  server.maxConnections = 128;
  server.on('checkContinue', (_req, res) => reply(res, 417));
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });

  async function serve(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (draining) {
      return reply(
        res,
        503,
        { reason: 'draining', dispatched: false, retryable: true },
        { 'X-Bridge-Retry-Reason': 'draining', Connection: 'close' }
      );
    }
    const h = req.headersDistinct;
    const authority = host + ':' + server.address().port;
    if (h.host?.length !== 1 || h.host[0] !== authority) return reply(res, 400);
    if (h.origin && (h.origin.length !== 1 || h.origin[0] !== 'http://' + authority)) return reply(res, 403);
    if (h['transfer-encoding'] || h['content-length']?.length > 1 || req.url.includes('?')) {
      res.setHeader('Connection', 'close');
      return reply(res, 400);
    }
    const length = h['content-length']?.[0];
    if (req.method === 'POST' && !/^\d+$/.test(length)) return reply(res, 400);
    if (Number(length) > MAX_REQUEST) {
      res.setHeader('Connection', 'close');
      return reply(res, 413);
    }
    if (req.method !== 'POST' && Number(length) > 0) return reply(res, 400);
    if (req.url === '/mcp/identify' && req.method === 'GET') {
      const nonce = h['x-bridge-nonce'];
      if (nonce?.length !== 1 || !/^[a-f\d]{16,64}$/i.test(nonce[0])) return reply(res, 400);
      return reply(res, 200, {
        instanceId, ownerEpoch, bridgeProtocol: 1,
        proof: computeServerProof(token, instanceId, ownerEpoch, nonce[0])
      });
    }
    if (req.url !== '/mcp') return reply(res, 404);
    if (h.authorization?.length !== 1 || !authorized(h.authorization[0], expected)) return reply(res, 401);
    const version = h['mcp-protocol-version']?.[0];
    if ((version !== undefined && !HTTP_VERSIONS.includes(version)) ||
        ['mcp-protocol-version', 'mcp-session-id', 'x-bridge-instance-id', 'content-type']
          .some(key => h[key]?.length > 1)) return reply(res, 400);
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      res.setHeader('Allow', 'POST, DELETE');
      return reply(res, 405);
    }
    const key = h['mcp-session-id']?.[0];
    const session = key === undefined ? null : sessions.get(key);
    if (key !== undefined && !session) return reply(res, 404);
    if (session && version && version !== session.protocolVersion) return reply(res, 400);
    if (req.method === 'DELETE') {
      if (!session) return reply(res, 404);
      sessions.delete(key);
      return reply(res, 204);
    }
    if (!/^application\/json(?:\s*;|$)/i.test(h['content-type']?.[0])) return reply(res, 415);
    let body;
    try {
      body = await readJson(req, Number(length));
    } catch {
      return reply(res, 400, rpcError(null, -32700, 'Parse error'));
    }
    if (body?.method === 'initialize') {
      const protocolVersion = body.params?.protocolVersion;
      if (session || !isRequest(body) || body.id === undefined ||
          !HTTP_VERSIONS.includes(protocolVersion) || (version && version !== protocolVersion)) {
        return reply(res, 400, rpcError(body.id, -32602, 'Invalid initialize'));
      }
      const bridgeId = h['x-bridge-instance-id']?.[0];
      if (bridgeId !== undefined && bridgeId !== instanceId) {
        return reply(
          res,
          409,
          { reason: 'instance-mismatch', dispatched: false, retryable: true },
          { 'X-Bridge-Retry-Reason': 'instance-mismatch' }
        );
      }
      const clientName = body.params?.clientInfo?.name;
      const arm = clientName !== 'tensa-doctor' && clientName !== 'agy-doctor';
      const created = sessions.create({ protocolVersion, instanceId: bridgeId, arm });
      if (!created) {
        return reply(
          res,
          503,
          { reason: 'session-limit', dispatched: false, retryable: false },
          { 'X-Bridge-Retry-Reason': 'session-limit' }
        );
      }
      res.setHeader('Mcp-Session-Id', created.sessionKey);
      return reply(res, 200, {
        jsonrpc: '2.0', id: body.id, result: initializeResult(protocolVersion, serverInfo, capabilities)
      });
    }
    if (!session || sessions.get(key) !== session) return reply(res, 404);
    const batch = Array.isArray(body);
    if (batch && (session.protocolVersion !== MARCH || !body.length || body.length > 32)) {
      return reply(res, 400, rpcError(null, -32600, 'Invalid batch'));
    }
    if (!batch && !isRequest(body)) return reply(res, 400, rpcError(null, -32600, 'Invalid Request'));
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableFinished) controller.abort(); });
    const ctx = { session, sessionKey: key, signal: controller.signal };
    const messages = batch ? body : [body];
    const wantsSse = batch || (session.protocolVersion === MARCH &&
      h.accept?.some(v => v.includes('text/event-stream') && !v.includes('application/json')));
    if (wantsSse && messages.some(m => !isRequest(m) || m.id !== undefined)) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      await Promise.all(messages.map(async message => {
        const result = await handleMessage(message, dispatch, ctx);
        if (result && !res.destroyed) res.write('event: message\ndata: ' + JSON.stringify(result) + '\n\n');
      }));
      return res.end();
    }
    const results = await Promise.all(messages.map(message => handleMessage(message, dispatch, ctx)));
    return results[0] ? reply(res, 200, results[0]) : reply(res, 202);
  }

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host, port: hostPort, exclusive: true }, () => {
        server.off('error', reject);
        resolve({ host, port: server.address().port, path: '/mcp', ownerEpoch, instanceId, buildId, token, bridgeProtocol: 1 });
      });
    });
  }

  function drainAndClose(timeoutMs = 5000) {
    draining = true;
    return closed ??= new Promise(resolve => {
      const timer = setTimeout(() => server.closeAllConnections(), timeoutMs);
      timer.unref();
      server.close(() => { clearTimeout(timer); resolve(); });
      server.closeIdleConnections();
    });
  }

  return { server, sessions, listen, drainAndClose, get armed() { return sessions.armed; } };
}
