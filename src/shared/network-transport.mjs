import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import { NetworkError, classifyNetworkError, isNetworkError, isTlsErrorCode } from './network-error.mjs';
import { PROXY_ENV_KEYS, resolveProxyForUrl } from './proxy-policy.mjs';

const STRIPPED_TARGET_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'host',
  'accept-encoding',
  'proxy-connection'
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function stripBrackets(hostname) {
  const s = String(hostname || '');
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

function targetPortNumber(url) {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

function formatAuthorityHost(hostname) {
  const clean = stripBrackets(hostname);
  return isIP(clean) === 6 ? `[${clean}]` : clean;
}

function buildSafeTargetHeaders(rawHeaders, url) {
  const out = {};
  const src = new Headers(rawHeaders || {});
  for (const [key, value] of src.entries()) {
    const lower = key.toLowerCase();
    if (STRIPPED_TARGET_HEADERS.has(lower)) continue;
    if (/[\r\n\x00]/.test(key) || /[\r\n\x00]/.test(value)) continue;
    http.validateHeaderName(lower);
    http.validateHeaderValue(lower, value);
    out[lower] = value;
  }
  out.host = url.host;
  out['accept-encoding'] = 'identity';
  out.connection = 'close';
  return out;
}

function createAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return Object.assign(new Error('Request aborted'), {
    name: 'AbortError',
    code: 'ABORT_ERR'
  });
}

function attachAbortCleanup(signal, cleanup) {
  if (!signal) return () => {};
  if (signal.aborted) {
    cleanup(createAbortError(signal));
    return () => {};
  }
  const onAbort = () => cleanup(createAbortError(signal));
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

function responseHeadersFromNode(nodeHeaders) {
  const headers = new Headers();
  for (const [key, val] of Object.entries(nodeHeaders || {})) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const item of val) headers.append(key, String(item));
    } else {
      headers.set(key, String(val));
    }
  }
  return headers;
}

function buildFetchResponse(res, method, signal, { targetHost, resource, route, proxySource, httpProxyOnly, onDestroy }) {
  const status = Number(res.statusCode || 0);
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new NetworkError({
      code: 'network-error',
      stage: route === 'direct' ? 'request' : 'proxy-request',
      targetHost,
      resource,
      route,
      proxySource,
      causeCode: 'HPE_INVALID_STATUS'
    });
  }
  const headers = responseHeadersFromNode(res.headers);
  const encoding = headers.get('content-encoding');
  if (encoding !== null && encoding.toLowerCase() !== 'identity') {
    // sendSingleHop destroys the response, request and agent on construction errors.
    throw new NetworkError({
      code: 'unsupported-content-encoding', stage: 'response', targetHost, resource, route, proxySource, status,
      summary: '服务器返回了不支持的 HTTP 内容编码，请检查代理或服务器设置。'
    });
  }
  let cleaned = false;
  const runCleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof onDestroy === 'function') {
      try { onDestroy(); } catch {}
    }
  };

  if (NULL_BODY_STATUSES.has(status) || method === 'HEAD') {
    // Connections always send `Connection: close`; immediately destroy & release so a stalling peer
    // (e.g. HTTP 205 without EOF) can never pin sockets open after returning the Response.
    try { res.destroy(); } catch {}
    runCleanup();
    return new Response(null, { status, headers });
  }

  let settled = false;
  let detachAbort = () => {};
  let streamController = null;

  const wrapBodyError = err => {
    if (isNetworkError(err)) return err;
    const abortedRaw = err?.message === 'aborted' && !err?.code;
    const normalized = abortedRaw ? Object.assign(new Error('Connection aborted'), { code: 'ECONNRESET' }) : err;
    return classifyNetworkError(normalized, {
      stage: 'body',
      targetHost,
      resource,
      route,
      proxySource,
      httpProxyOnly,
      fallbackCode: 'connection-reset'
    });
  };

  const failStream = err => {
    if (settled) return;
    settled = true;
    detachAbort();
    const wrapped = wrapBodyError(err);
    try { res.destroy(); } catch {}
    runCleanup();
    try { streamController?.error(wrapped); } catch {}
  };

  const finishStream = () => {
    if (settled) return;
    settled = true;
    detachAbort();
    runCleanup();
    try { streamController?.close(); } catch {}
  };

  const webBody = new ReadableStream({
    start(controller) {
      streamController = controller;
      res.on('data', chunk => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        try {
          controller.enqueue(buf);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            res.pause();
          }
        } catch (err) {
          failStream(err);
        }
      });
      res.once('end', () => finishStream());
      res.once('error', err => failStream(err));
      res.once('close', () => {
        if (!settled) {
          if (res.complete) {
            finishStream();
          } else {
            failStream(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
          }
        }
      });
      detachAbort = attachAbortCleanup(signal, err => failStream(err));
    },
    pull() {
      if (!settled) res.resume();
    },
    cancel() {
      if (settled) return;
      settled = true;
      detachAbort();
      try { res.destroy(); } catch {}
      runCleanup();
    }
  });

  return new Response(webBody, { status, headers });
}

function openConnectTunnel({ proxy, targetUrl, signal, ca, resource, proxySource, route }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(classifyNetworkError(createAbortError(signal), {
        stage: 'proxy-connect',
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource
      }));
      return;
    }

    const targetHost = formatAuthorityHost(targetUrl.hostname);
    const targetPort = targetPortNumber(targetUrl);
    const authority = `${targetHost}:${targetPort}`;
    const connectHeaders = {
      Host: authority,
      'Proxy-Connection': 'Keep-Alive'
    };
    if (proxy.authHeader) {
      connectHeaders['Proxy-Authorization'] = proxy.authHeader;
    }

    const isHttpsProxy = proxy.protocol === 'https:';
    const client = isHttpsProxy ? https : http;
    const agent = isHttpsProxy
      ? new https.Agent({ keepAlive: false, maxSockets: 1 })
      : new http.Agent({ keepAlive: false, maxSockets: 1 });

    let done = false;
    let proxySocket = null;
    const reqOpts = {
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      agent,
      ...(isHttpsProxy ? {
        rejectUnauthorized: true,
        // Use empty string for IP proxy so Node https.Agent NEVER derives servername from CONNECT's Host header.
        servername: isIP(proxy.host) ? '' : proxy.host,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(proxy.host, cert),
        ...(ca ? { ca } : {})
      } : {})
    };

    let req;
    const finish = (err, result) => {
      if (done) return;
      done = true;
      detachAbort();
      if (err) {
        try { req?.destroy(); } catch {}
        try { proxySocket?.destroy(); } catch {}
        try { agent.destroy(); } catch {}
        reject(err);
      } else {
        resolve(result);
      }
    };

    const detachAbort = attachAbortCleanup(signal, err => {
      finish(classifyNetworkError(err, {
        stage: 'proxy-connect',
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource
      }));
    });

    try {
      req = client.request(reqOpts);
    } catch (err) {
      finish(classifyNetworkError(err, {
        stage: 'proxy-connect',
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource
      }));
      return;
    }

    req.once('connect', (res, socket, head) => {
      proxySocket = socket;
      const status = Number(res.statusCode || 0);
      if (status !== 200) {
        try { socket.destroy(); } catch {}
        finish(classifyNetworkError(new Error(`Proxy CONNECT HTTP ${status}`), {
          stage: 'proxy-handshake',
          targetHost: targetUrl.hostname,
          resource,
          route,
          proxySource,
          status: status || 502
        }));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      finish(null, { socket, agent });
    });

    req.once('response', res => {
      const status = Number(res.statusCode || 0);
      try { res.destroy(); } catch {}
      finish(classifyNetworkError(new Error(`Proxy HTTP ${status}`), {
        stage: 'proxy-handshake',
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource,
        status: status || 502
      }));
    });

    req.once('error', err => {
      const stage = isHttpsProxy && isTlsErrorCode(err?.code) ? 'proxy-tls' : 'proxy-connect';
      finish(classifyNetworkError(err, {
        stage,
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource
      }));
    });

    req.end();
  });
}

function upgradeTunnelToTls({ socket, targetUrl, signal, ca, resource, proxySource, route }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      try { socket.destroy(); } catch {}
      reject(classifyNetworkError(createAbortError(signal), {
        stage: 'tls',
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource
      }));
      return;
    }

    const host = stripBrackets(targetUrl.hostname);
    let done = false;
    const tlsSocket = tls.connect({
      socket,
      host,
      servername: isIP(host) ? undefined : host,
      checkServerIdentity: (_host, cert) => tls.checkServerIdentity(host, cert),
      rejectUnauthorized: true,
      ...(ca ? { ca } : {})
    });

    const finish = (err, result) => {
      if (done) return;
      done = true;
      detachAbort();
      tlsSocket.removeListener('secureConnect', onSecure);
      tlsSocket.removeListener('error', onError);
      tlsSocket.removeListener('close', onClose);
      if (err) {
        try { tlsSocket.destroy(); } catch {}
        try { socket.destroy(); } catch {}
        reject(err);
      } else {
        resolve(result);
      }
    };

    const detachAbort = attachAbortCleanup(signal, err => {
      finish(classifyNetworkError(err, {
        stage: 'tls',
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource
      }));
    });

    const onSecure = () => {
      if (!tlsSocket.authorized) {
        const authErr = tlsSocket.authorizationError;
        const err = Object.assign(new Error(String(authErr || 'TLS unauthorized')), {
          code: typeof authErr === 'string' ? authErr : 'CERT_UNTRUSTED'
        });
        finish(classifyNetworkError(err, {
          stage: 'tls',
          targetHost: targetUrl.hostname,
          resource,
          route,
          proxySource
        }));
        return;
      }
      finish(null, tlsSocket);
    };

    const onError = err => {
      finish(classifyNetworkError(err, {
        stage: 'tls',
        targetHost: targetUrl.hostname,
        resource,
        route,
        proxySource
      }));
    };

    const onClose = () => {
      if (!done) {
        finish(classifyNetworkError(Object.assign(new Error('TLS socket closed'), { code: 'ECONNRESET' }), {
          stage: 'tls',
          targetHost: targetUrl.hostname,
          resource,
          route,
          proxySource
        }));
      }
    };

    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', onError);
    tlsSocket.once('close', onClose);
  });
}

function sendSingleHop({
  client,
  reqOptions,
  method,
  redirectMode,
  signal,
  targetHost,
  resource,
  route,
  proxySource,
  httpProxyOnly,
  tlsStage = '',
  onDestroy
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      if (typeof onDestroy === 'function') {
        try { onDestroy(); } catch {}
      }
      reject(classifyNetworkError(createAbortError(signal), {
        stage: route === 'direct' ? 'request' : 'proxy-request',
        targetHost,
        resource,
        route,
        proxySource,
        httpProxyOnly
      }));
      return;
    }

    let settled = false;
    let req;

    const fail = err => {
      if (settled) return;
      settled = true;
      detachAbort();
      try { req?.destroy(); } catch {}
      if (typeof onDestroy === 'function') {
        try { onDestroy(); } catch {}
      }
      const errStage = tlsStage && isTlsErrorCode(err?.code)
        ? tlsStage
        : (route === 'direct' ? 'request' : 'proxy-request');
      reject(isNetworkError(err) ? err : classifyNetworkError(err, {
        stage: errStage,
        targetHost,
        resource,
        route,
        proxySource,
        httpProxyOnly
      }));
    };

    const detachAbort = attachAbortCleanup(signal, err => fail(err));

    try {
      req = client.request(reqOptions);
    } catch (err) {
      fail(err);
      return;
    }

    req.once('upgrade', (_res, upgradeSocket) => {
      try { upgradeSocket?.destroy(); } catch {}
      fail(new NetworkError({
        code: 'network-error',
        stage: route === 'direct' ? 'request' : 'proxy-request',
        targetHost,
        resource,
        route,
        proxySource,
        causeCode: 'HPE_INVALID_STATUS'
      }));
    });

    req.once('response', res => {
      if (settled) {
        try { res.destroy(); } catch {}
        return;
      }
      const status = Number(res.statusCode || 0);
      if (redirectMode === 'error' && REDIRECT_STATUSES.has(status)) {
        try { res.destroy(); } catch {}
        fail(new NetworkError({
          code: 'unsafe-redirect',
          stage: 'redirect',
          targetHost,
          resource,
          route,
          proxySource,
          status
        }));
        return;
      }
      let response;
      try {
        response = buildFetchResponse(res, method, signal, {
          targetHost,
          resource,
          route,
          proxySource,
          httpProxyOnly,
          onDestroy: () => {
            try { req.destroy(); } catch {}
            if (typeof onDestroy === 'function') onDestroy();
          }
        });
      } catch (err) {
        try { res.destroy(); } catch {}
        fail(err);
        return;
      }
      settled = true;
      detachAbort();
      resolve(response);
    });

    req.once('error', fail);
    req.once('close', () => {
      if (!settled) {
        fail(Object.assign(new Error('Connection closed before response'), { code: 'ECONNRESET' }));
      }
    });
    req.end();
  });
}

async function sendDirectRequest(targetUrl, init, { resource = '', ca, httpProxyOnly = false } = {}) {
  const method = String(init?.method || 'GET').toUpperCase();
  const redirectMode = init?.redirect || 'manual';
  const signal = init?.signal;
  const headers = buildSafeTargetHeaders(init?.headers, targetUrl);
  const isHttps = targetUrl.protocol === 'https:';
  const client = isHttps ? https : http;
  const agent = isHttps
    ? new https.Agent({ keepAlive: false, maxSockets: 1 })
    : new http.Agent({ keepAlive: false, maxSockets: 1 });
  const host = stripBrackets(targetUrl.hostname);

  const reqOptions = {
    protocol: targetUrl.protocol,
    hostname: host,
    port: targetPortNumber(targetUrl),
    method,
    path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
    headers,
    agent,
    ...(isHttps ? {
      rejectUnauthorized: true,
      servername: isIP(host) ? '' : host,
      checkServerIdentity: (_host, cert) => tls.checkServerIdentity(host, cert),
      ...(ca ? { ca } : {})
    } : {})
  };

  return sendSingleHop({
    client,
    reqOptions,
    method,
    redirectMode,
    signal,
    targetHost: targetUrl.hostname,
    resource,
    route: 'direct',
    proxySource: '',
    httpProxyOnly,
    onDestroy: () => {
      try { agent.destroy(); } catch {}
    }
  });
}

async function sendProxiedRequest(targetUrl, init, decision, { resource = '', ca } = {}) {
  const method = String(init?.method || 'GET').toUpperCase();
  const redirectMode = init?.redirect || 'manual';
  const signal = init?.signal;
  const { proxy, proxySource, route } = decision;
  // Validate target headers BEFORE opening any CONNECT/TLS tunnel so invalid headers never leak sockets.
  let safeHeaders;
  try {
    safeHeaders = buildSafeTargetHeaders(init?.headers, targetUrl);
  } catch (err) {
    throw classifyNetworkError(err, {
      stage: 'proxy-request',
      targetHost: targetUrl.hostname,
      resource,
      route,
      proxySource
    });
  }

  if (targetUrl.protocol === 'http:') {
    const isHttpsProxy = proxy.protocol === 'https:';
    const client = isHttpsProxy ? https : http;
    const agent = isHttpsProxy
      ? new https.Agent({ keepAlive: false, maxSockets: 1 })
      : new http.Agent({ keepAlive: false, maxSockets: 1 });
    const headers = { ...safeHeaders };
    if (proxy.authHeader) {
      headers['proxy-authorization'] = proxy.authHeader;
    }
    const reqOptions = {
      host: proxy.host,
      port: proxy.port,
      method,
      path: targetUrl.href,
      headers,
      agent,
      ...(isHttpsProxy ? {
        rejectUnauthorized: true,
        servername: isIP(proxy.host) ? '' : proxy.host,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(proxy.host, cert),
        ...(ca ? { ca } : {})
      } : {})
    };
    return sendSingleHop({
      client,
      reqOptions,
      method,
      redirectMode,
      signal,
      targetHost: targetUrl.hostname,
      resource,
      route,
      proxySource,
      tlsStage: isHttpsProxy ? 'proxy-tls' : '',
      onDestroy: () => {
        try { agent.destroy(); } catch {}
      }
    });
  }

  // HTTPS target through HTTP/HTTPS proxy via CONNECT tunnel + strict target TLS.
  const { socket: tunnelSocket, agent: proxyAgent } = await openConnectTunnel({
    proxy,
    targetUrl,
    signal,
    ca,
    resource,
    proxySource,
    route
  });

  let tlsSocket;
  try {
    tlsSocket = await upgradeTunnelToTls({
      socket: tunnelSocket,
      targetUrl,
      signal,
      ca,
      resource,
      proxySource,
      route
    });
  } catch (err) {
    try { tunnelSocket.destroy(); } catch {}
    try { proxyAgent.destroy(); } catch {}
    throw isNetworkError(err) ? err : classifyNetworkError(err, {
      stage: 'tls',
      targetHost: targetUrl.hostname,
      resource,
      route,
      proxySource
    });
  }

  let reused = false;
  const tunnelAgent = new https.Agent({ keepAlive: false, maxSockets: 1 });
  tunnelAgent.createConnection = () => {
    if (reused) {
      throw new Error('Tunnel socket already consumed');
    }
    reused = true;
    return tlsSocket;
  };

  const host = stripBrackets(targetUrl.hostname);
  const reqOptions = {
    protocol: 'https:',
    hostname: host,
    port: targetPortNumber(targetUrl),
    method,
    path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
    headers: safeHeaders,
    agent: tunnelAgent
  };

  return sendSingleHop({
    client: https,
    reqOptions,
    method,
    redirectMode,
    signal,
    targetHost: targetUrl.hostname,
    resource,
    route,
    proxySource,
    onDestroy: () => {
      try { tunnelAgent.destroy(); } catch {}
      try { tlsSocket.destroy(); } catch {}
      try { tunnelSocket.destroy(); } catch {}
      try { proxyAgent.destroy(); } catch {}
    }
  });
}

export function createDirectFetch({ resource = '', ca } = {}) {
  return async function directFetch(urlInput, init = {}) {
    const targetUrl = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
    return sendDirectRequest(targetUrl, init, { resource, ca, httpProxyOnly: false });
  };
}

export function createNetworkFetch({
  env = process.env,
  platform = process.platform,
  resource = '',
  systemProxyCache = null,
  ca
} = {}) {
  return async function networkFetch(urlInput, init = {}) {
    const targetUrl = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
    const decision = await resolveProxyForUrl(targetUrl, {
      env,
      platform,
      systemProxyCache,
      signal: init?.signal
    });
    if (decision.mode === 'direct') {
      return sendDirectRequest(targetUrl, init, {
        resource,
        ca,
        httpProxyOnly: decision.httpProxyOnly === true
      });
    }
    return sendProxiedRequest(targetUrl, init, decision, { resource, ca });
  };
}

export function extractEnvProxySecrets(env = process.env) {
  if (!env || typeof env !== 'object') return [];
  const secrets = new Set();
  const add = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length >= 1) secrets.add(trimmed);
  };

  for (const key of PROXY_ENV_KEYS) {
    if (/^no_proxy$/i.test(key)) continue;
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || !trimmed.includes('@')) continue;

    add(trimmed);
    const schemeEnd = trimmed.indexOf('://');
    if (schemeEnd > 0) {
      const afterScheme = trimmed.slice(schemeEnd + 3);
      const slashIdx = afterScheme.search(/[/?#]/);
      const authority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
      const atIdx = authority.lastIndexOf('@');
      if (atIdx > 0) {
        const userinfo = authority.slice(0, atIdx);
        add(userinfo);
        const colonIdx = userinfo.indexOf(':');
        const rawUser = colonIdx >= 0 ? userinfo.slice(0, colonIdx) : userinfo;
        const rawPass = colonIdx >= 0 ? userinfo.slice(colonIdx + 1) : '';
        add(rawUser);
        if (rawPass) add(rawPass);
        let decUser = rawUser;
        let decPass = rawPass;
        try { decUser = decodeURIComponent(rawUser); add(decUser); } catch {}
        if (rawPass) {
          try { decPass = decodeURIComponent(rawPass); add(decPass); } catch {}
        }
        const b64 = Buffer.from(`${decUser}:${decPass}`, 'utf8').toString('base64');
        add(b64);
        add(`Basic ${b64}`);
      }
    }
  }
  return [...secrets];
}
