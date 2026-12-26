import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  createDirectFetch,
  createNetworkFetch,
  extractEnvProxySecrets
} from '../src/shared/network-transport.mjs';
import { createSystemProxyCache } from '../src/shared/proxy-policy.mjs';
import {
  generateTestPki,
  startConnectProxyServer,
  startTlsOriginServer
} from './helpers/network-proxy-harness.mjs';

test('createNetworkFetch routes HTTPS via HTTP CONNECT proxy with Basic auth isolated from target and strict TLS', async t => {
  const pki = generateTestPki();
  t.after(() => pki.cleanup());

  const origin = await startTlsOriginServer({
    keyPem: pki.keyPem,
    certPem: pki.certPem,
    handler(req, res) {
      if (req.url === '/not-modified') {
        res.writeHead(304, { etag: '"v1"' });
        res.end();
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'https://release-assets.githubusercontent.com/file' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', etag: '"v2"' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    }
  });
  t.after(() => origin.close());

  const expectedAuth = 'Basic ' + Buffer.from('tensaUser:s3cr3t!Pass', 'utf8').toString('base64');
  const proxy = await startConnectProxyServer({
    routes: { 'github.com': origin.port },
    requiredAuth: expectedAuth
  });
  t.after(() => proxy.close());

  const netFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://tensaUser:s3cr3t!Pass@127.0.0.1:${proxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });

  // 1. Successful GET via HTTP CONNECT with sensitive headers stripped from target.
  const res = await netFetch('https://github.com/luo-xiaohui/tensa/releases/latest/download/release-manifest.json', {
    headers: {
      accept: 'application/json',
      'if-none-match': '"v0"',
      authorization: 'Bearer leak-me',
      cookie: 'sid=leak-me',
      'proxy-authorization': 'Basic leak-me'
    },
    signal: AbortSignal.timeout(5000)
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(proxy.connects.length, 1);
  assert.equal(proxy.connects[0].authority, 'github.com:443');
  assert.equal(proxy.connects[0].headers['proxy-authorization'], expectedAuth);
  assert.equal(proxy.connects[0].headers['if-none-match'], undefined);
  assert.equal(origin.requests.length, 1);
  assert.equal(origin.requests[0].headers.authorization, undefined);
  assert.equal(origin.requests[0].headers.cookie, undefined);
  assert.equal(origin.requests[0].headers['proxy-authorization'], undefined);
  assert.equal(origin.requests[0].headers['accept-encoding'], 'identity');
  assert.equal(origin.requests[0].headers['if-none-match'], '"v0"');

  // 2. 304 Not Modified returns clean null-body Response without throwing.
  const res304 = await netFetch('https://github.com/not-modified', { signal: AbortSignal.timeout(5000) });
  assert.equal(res304.status, 304);
  assert.equal(res304.body, null);

  // 3. redirect: 'error' rejects 302 immediately (models.dev contract).
  await assert.rejects(
    () => netFetch('https://github.com/redirect', { redirect: 'error', signal: AbortSignal.timeout(5000) }),
    err => err.code === 'unsafe-redirect'
  );
});

test('createNetworkFetch supports HTTPS proxy (double TLS with separate certs) and macOS system proxy discovery', async t => {
  const pki = generateTestPki({ hosts: ['github.com'] });
  t.after(() => pki.cleanup());

  // Separate certificates: proxy cert has ONLY 127.0.0.1, target cert has ONLY github.com.
  const proxyLeaf = pki.signLeaf(['127.0.0.1']);
  const targetLeaf = pki.signLeaf(['github.com']);

  const origin = await startTlsOriginServer({
    keyPem: targetLeaf.keyPem,
    certPem: targetLeaf.certPem,
    handler(_req, res) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"hello":"double-tls-ok"}');
    }
  });
  t.after(() => origin.close());

  const httpsProxy = await startConnectProxyServer({
    routes: { 'github.com': origin.port },
    tlsOptions: { key: proxyLeaf.keyPem, cert: proxyLeaf.certPem }
  });
  t.after(() => httpsProxy.close());

  const doubleTlsFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `https://127.0.0.1:${httpsProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });
  const r = await doubleTlsFetch('https://github.com/check', { signal: AbortSignal.timeout(5000) });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { hello: 'double-tls-ok' });

  // Misidentified HTTPS proxy holding target's cert (github.com instead of 127.0.0.1) MUST be rejected before sending Proxy-Authorization.
  const evilHttpsProxy = await startConnectProxyServer({
    routes: { 'github.com': origin.port },
    tlsOptions: { key: targetLeaf.keyPem, cert: targetLeaf.certPem }
  });
  t.after(() => evilHttpsProxy.close());
  const evilFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `https://alice:secret@127.0.0.1:${evilHttpsProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });
  await assert.rejects(
    () => evilFetch('https://github.com/check', { signal: AbortSignal.timeout(5000) }),
    err => err.code === 'proxy-tls-failed'
  );
  assert.equal(evilHttpsProxy.connects.length, 0);

  // macOS system proxy discovery (plain HTTP CONNECT proxy on 127.0.0.1).
  const httpProxy = await startConnectProxyServer({ routes: { 'github.com': origin.port } });
  t.after(() => httpProxy.close());
  const sysCache = createSystemProxyCache({
    platform: 'darwin',
    readScutil: async () => `<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : ${httpProxy.port}\n}\n`
  });
  const sysFetch = createNetworkFetch({
    env: {},
    platform: 'darwin',
    resource: 'manifest',
    systemProxyCache: sysCache,
    ca: pki.caPem
  });
  const sr = await sysFetch('https://github.com/sys', { signal: AbortSignal.timeout(5000) });
  assert.equal(sr.status, 200);
  assert.equal(httpProxy.connects.length, 1);
});

test('createNetworkFetch classifies 407, 403, 502, ECONNREFUSED, hostname mismatch, CONNECT head junk, 205 stall, truncation, invalid headers, and 600 status', async t => {
  const pki = generateTestPki({ hosts: ['github.com'] });
  t.after(() => pki.cleanup());
  const wrongHostLeaf = pki.signLeaf(['wrong.example']);

  const origin = await startTlsOriginServer({
    keyPem: pki.keyPem,
    certPem: pki.certPem,
    handler(req, res) {
      if (req.url === '/stall-205') {
        res.writeHead(205);
        res.flushHeaders();
        return; // deliberately never end()
      }
      if (req.url === '/truncate') {
        res.writeHead(200, { 'content-length': '20' });
        res.write('abc');
        setTimeout(() => res.socket?.destroy(), 10);
        return;
      }
      if (req.url === '/status-600') {
        res.socket.end('HTTP/1.1 600 Weird\r\nContent-Length: 1\r\n\r\na');
        return;
      }
      if (req.url === '/status-101') {
        res.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        return;
      }
      if (req.url === '/large-stream') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        for (let i = 0; i < 16; i++) res.write(Buffer.alloc(32 * 1024, 65 + i));
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    }
  });
  t.after(() => origin.close());

  // 1. 407 Proxy Auth Required (target GET count must be 0).
  const authProxy = await startConnectProxyServer({
    routes: { 'github.com': origin.port },
    requiredAuth: 'Basic YTpib2I='
  });
  t.after(() => authProxy.close());
  const f407 = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${authProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });
  await assert.rejects(
    () => f407('https://github.com/a', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'proxy-auth-required' && err.status === 407
  );
  assert.equal(origin.requests.length, 0);

  // 2. Proxy 403 & 502 -> proxy-rejected, must not leak proxy banner text.
  for (const status of [403, 502]) {
    const rejProxy = await startConnectProxyServer({
      routes: { 'github.com': origin.port },
      rejectStatus: status
    });
    t.after(() => rejProxy.close());
    const fRej = createNetworkFetch({
      env: { HTTPS_PROXY: `http://127.0.0.1:${rejProxy.port}` },
      platform: 'linux',
      resource: 'manifest',
      ca: pki.caPem
    });
    await assert.rejects(
      () => fRej('https://github.com/a', { signal: AbortSignal.timeout(3000) }),
      err => {
        assert.equal(err.code, 'proxy-rejected');
        assert.equal(err.status, status);
        assert.equal(err.message.includes('SECRET_BANNER'), false);
        assert.equal(JSON.stringify(err.network).includes('SECRET_BANNER'), false);
        return true;
      }
    );
  }

  // 3. Unreachable proxy port -> proxy-connect-failed with ECONNREFUSED.
  const deadFetch = createNetworkFetch({
    env: { HTTPS_PROXY: 'http://127.0.0.1:1' },
    platform: 'linux',
    resource: 'manifest'
  });
  await assert.rejects(
    () => deadFetch('https://github.com/a', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'proxy-connect-failed' && err.causeCode === 'ECONNREFUSED'
  );

  // 4. Untrusted CA AND trusted-CA hostname mismatch -> tls-failed.
  const openProxy = await startConnectProxyServer({ routes: { 'github.com': origin.port } });
  t.after(() => openProxy.close());
  const noCaFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${openProxy.port}` },
    platform: 'linux',
    resource: 'manifest'
  });
  await assert.rejects(
    () => noCaFetch('https://github.com/a', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'tls-failed'
  );

  const wrongOrigin = await startTlsOriginServer({
    keyPem: wrongHostLeaf.keyPem,
    certPem: wrongHostLeaf.certPem,
    handler(_req, res) { res.writeHead(200); res.end('wrong'); }
  });
  t.after(() => wrongOrigin.close());
  const wrongProxy = await startConnectProxyServer({ routes: { 'github.com': wrongOrigin.port } });
  t.after(() => wrongProxy.close());
  const mismatchFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${wrongProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });
  await assert.rejects(
    () => mismatchFetch('https://github.com/a', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'tls-failed' && err.causeCode === 'ERR_TLS_CERT_ALTNAME_INVALID'
  );

  // 5. CONNECT hang -> timeout via AbortSignal.
  const hangProxy = await startConnectProxyServer({ hangConnect: true });
  t.after(() => hangProxy.close());
  const hangFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${hangProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });
  await assert.rejects(
    () => hangFetch('https://github.com/a', { signal: AbortSignal.timeout(200) }),
    err => err.code === 'timeout'
  );

  // 6. CONNECT 200 with trailing junk bytes in same packet (server keeps socket open) -> fails TLS cleanly & closes sockets.
  const junkProxy = await startConnectProxyServer({ responseHead: 'NOT-TLS-BYTES' });
  t.after(() => junkProxy.close());
  const junkFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${junkProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });
  await assert.rejects(
    () => junkFetch('https://github.com/a', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'tls-failed'
  );

  // 7. 205 stalling peer, 101 upgrade rejection, 600 invalid status, premature body truncation, slow read + cancel, invalid header & bad ca cleanup.
  const okFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${openProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });

  const r205 = await okFetch('https://github.com/stall-205', { signal: AbortSignal.timeout(3000) });
  assert.equal(r205.status, 205);
  assert.equal(r205.body, null);

  await assert.rejects(
    () => okFetch('https://github.com/status-101', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'network-error'
  );

  await assert.rejects(
    () => okFetch('https://github.com/status-600', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'network-error'
  );

  const truncRes = await okFetch('https://github.com/truncate', { signal: AbortSignal.timeout(3000) });
  await assert.rejects(
    async () => { for await (const _chunk of truncRes.body) {} },
    err => err.code === 'connection-reset' && err.route === 'http-proxy'
  );

  // 512 KiB stream with reader.cancel() releases tunnel cleanly.
  const largeRes = await okFetch('https://github.com/large-stream', { signal: AbortSignal.timeout(3000) });
  const reader = largeRes.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();

  const beforeConnects = openProxy.connects.length;
  await assert.rejects(
    () => okFetch('https://github.com/a', { headers: { 'if-none-match': 'bad\u0001etag' }, signal: AbortSignal.timeout(3000) }),
    err => err.code === 'network-error'
  );
  assert.equal(openProxy.connects.length, beforeConnects, 'invalid header must fail before opening CONNECT tunnel');

  // Invalid ca passed to TLS init must destroy the CONNECT socket rather than leaking it.
  const badCaFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${openProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: { invalid: true }
  });
  await assert.rejects(() => badCaFetch('https://github.com/a', { signal: AbortSignal.timeout(3000) }));

  // Plain HTTP target via misidentified HTTPS proxy -> proxy-tls-failed (not target tls-failed).
  const badHttpsProxy = await startConnectProxyServer({
    tlsOptions: { key: wrongHostLeaf.keyPem, cert: wrongHostLeaf.certPem }
  });
  t.after(() => badHttpsProxy.close());
  const httpViaHttpsProxy = createNetworkFetch({
    env: { HTTP_PROXY: `https://127.0.0.1:${badHttpsProxy.port}` },
    platform: 'linux',
    resource: 'manifest',
    ca: pki.caPem
  });
  await assert.rejects(
    () => httpViaHttpsProxy('http://example.com/plain', { signal: AbortSignal.timeout(3000) }),
    err => err.code === 'proxy-tls-failed' && err.stage === 'proxy-tls'
  );

  // Wait briefly for TCP close notifications and assert zero leaked sockets on all proxies.
  const waitZero = async srv => {
    const deadline = Date.now() + 1000;
    while (srv.openSocketCount() > 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(srv.openSocketCount(), 0);
  };
  await Promise.all([waitZero(openProxy), waitZero(junkProxy), waitZero(hangProxy)]);
});

test('createDirectFetch and loopback requests never hit proxy even with proxy env set', async t => {
  const localSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise(resolve => localSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => localSrv.close(() => resolve())));
  const localPort = localSrv.address().port;

  const spyProxy = await startConnectProxyServer({});
  t.after(() => spyProxy.close());

  const direct = createDirectFetch({ resource: 'owner-health' });
  const r1 = await direct(`http://127.0.0.1:${localPort}/health`, { signal: AbortSignal.timeout(3000) });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { status: 'ok' });

  const netFetch = createNetworkFetch({
    env: {
      HTTP_PROXY: `http://127.0.0.1:${spyProxy.port}`,
      HTTPS_PROXY: `http://127.0.0.1:${spyProxy.port}`,
      ALL_PROXY: `http://127.0.0.1:${spyProxy.port}`,
      NO_PROXY: ''
    },
    platform: 'darwin'
  });
  const r2 = await netFetch(`http://127.0.0.1:${localPort}/health`, { signal: AbortSignal.timeout(3000) });
  assert.equal(r2.status, 200);
  assert.equal(spyProxy.connects.length, 0);
  assert.equal(spyProxy.plainRequests.length, 0);
});

test('extractEnvProxySecrets captures raw, short, username-only, decoded, and Basic-encoded proxy credentials', () => {
  const secrets = extractEnvProxySecrets({
    HTTPS_PROXY: 'http://alice:p%40ssSecret88@127.0.0.1:8080',
    HTTP_PROXY: 'http://xy:p1@127.0.0.1:8081',
    all_proxy: 'http://onlyuser@127.0.0.1:8082',
    ALL_PROXY: 'socks5h://bob:socksSecret99@127.0.0.1:1080',
    NO_PROXY: 'localhost'
  });
  assert.ok(secrets.includes('p%40ssSecret88'));
  assert.ok(secrets.includes('p@ssSecret88'));
  assert.ok(secrets.includes(Buffer.from('alice:p@ssSecret88', 'utf8').toString('base64')));
  assert.ok(secrets.includes('xy'));
  assert.ok(secrets.includes('p1'));
  assert.ok(secrets.includes(Buffer.from('onlyuser:', 'utf8').toString('base64')));
  assert.ok(secrets.includes('socksSecret99'));
});
