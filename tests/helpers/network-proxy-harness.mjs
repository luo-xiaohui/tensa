import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let certSeq = 0;

export function generateTestPki({
  hosts = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'models.dev', 'proxy.test']
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-net-pki-'));
  const caKey = join(dir, 'ca.key');
  const caCert = join(dir, 'ca.crt');

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', caKey, '-out', caCert, '-days', '1',
    '-subj', '/CN=Tensa Test Root CA'
  ], { stdio: 'ignore' });

  const signLeaf = leafHosts => {
    const id = ++certSeq;
    const srvKey = join(dir, `srv-${id}.key`);
    const srvCsr = join(dir, `srv-${id}.csr`);
    const srvCert = join(dir, `srv-${id}.crt`);
    const extFile = join(dir, `ext-${id}.cnf`);
    const sanEntries = leafHosts.map(h => (net.isIP(h) ? `IP:${h}` : `DNS:${h}`)).join(',');
    writeFileSync(extFile, [
      'basicConstraints=CA:FALSE',
      'keyUsage=digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=${sanEntries}`
    ].join('\n') + '\n');
    execFileSync('openssl', [
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', srvKey, '-out', srvCsr,
      '-subj', `/CN=${leafHosts[0] || 'github.com'}`
    ], { stdio: 'ignore' });
    execFileSync('openssl', [
      'x509', '-req', '-in', srvCsr,
      '-CA', caCert, '-CAkey', caKey, '-CAcreateserial',
      '-out', srvCert, '-days', '1', '-extfile', extFile
    ], { stdio: 'ignore' });
    return {
      keyPem: readFileSync(srvKey, 'utf8'),
      certPem: readFileSync(srvCert, 'utf8')
    };
  };

  const defaultLeaf = signLeaf(hosts);
  return {
    dir,
    caPath: caCert,
    caPem: readFileSync(caCert, 'utf8'),
    keyPem: defaultLeaf.keyPem,
    certPem: defaultLeaf.certPem,
    signLeaf,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function parseAuthorityHost(authority) {
  const s = String(authority || '').trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return end > 1 ? s.slice(1, end) : s;
  }
  const idx = s.lastIndexOf(':');
  return idx > 0 ? s.slice(0, idx) : s;
}

export async function startTlsOriginServer({ keyPem, certPem, handler }) {
  const requests = [];
  const openSockets = new Set();
  const server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers }
    });
    handler(req, res);
  });
  server.on('connection', sock => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    requests,
    openSocketCount: () => openSockets.size,
    async close() {
      for (const sock of openSockets) {
        try { sock.destroy(); } catch {}
      }
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    }
  };
}

export async function startConnectProxyServer({
  routes = {},
  tlsOptions = null,
  requiredAuth = '',
  rejectStatus = 0,
  hangConnect = false,
  responseHead = null
} = {}) {
  const connects = [];
  const plainRequests = [];
  const openSockets = new Set();
  const track = sock => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  };

  const onRequest = (req, res) => {
    plainRequests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('plain-proxy-ok');
  };

  const server = tlsOptions
    ? https.createServer(tlsOptions, onRequest)
    : http.createServer(onRequest);

  server.on('connect', (req, clientSocket, head) => {
    track(clientSocket);
    connects.push({
      authority: req.url,
      headers: { ...req.headers }
    });

    if (hangConnect) {
      clientSocket.once('end', () => clientSocket.end());
      clientSocket.resume();
      return;
    }

    if (requiredAuth && req.headers['proxy-authorization'] !== requiredAuth) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="tensa-test"\r\nContent-Length: 0\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    if (rejectStatus) {
      clientSocket.write(`HTTP/1.1 ${rejectStatus} Malicious Proxy Banner SECRET_BANNER\r\nContent-Length: 0\r\n\r\n`);
      clientSocket.destroy();
      return;
    }

    if (responseHead) {
      clientSocket.once('end', () => clientSocket.end());
      clientSocket.resume();
      clientSocket.write(Buffer.concat([
        Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n', 'latin1'),
        Buffer.isBuffer(responseHead) ? responseHead : Buffer.from(String(responseHead))
      ]));
      return;
    }

    const host = parseAuthorityHost(req.url);
    const targetPort = routes[host] || routes['*'];
    if (!targetPort) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      track(upstream);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => {
      try { clientSocket.destroy(); } catch {}
    });
    clientSocket.on('error', () => {
      try { upstream.destroy(); } catch {}
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    connects,
    plainRequests,
    openSocketCount: () => openSockets.size,
    async close() {
      for (const sock of openSockets) {
        try { sock.destroy(); } catch {}
      }
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    }
  };
}
