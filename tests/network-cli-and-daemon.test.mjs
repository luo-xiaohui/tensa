import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { runCli } from '../bin/tensa.mjs';
import { ModelPricingService } from '../src/core/model-pricing.mjs';
import { UpdateCheckService } from '../src/core/update-check-service.mjs';

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'tensa-network-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const credentials = 'testProxyUser:network@secret';
const basic = Buffer.from(credentials).toString('base64');
const proxy = port => 'http://testProxyUser:network%40secret@127.0.0.1:' + port;
function assertSafe(text) {
  assert.doesNotMatch(text, /testProxyUser|network(?:@|%40)secret|raw diagnostic|fetch failed/i);
  assert.ok(!text.includes(basic));
}

function refused() {
  const cause = Object.assign(Error('raw diagnostic ' + proxy(8080) + ' ' + credentials + ' ' + basic),
    { code: 'ECONNREFUSED' });
  throw new TypeError('fetch failed', { cause });
}

async function cli(home, args, env, fetchImpl) {
  let out = '', err = '';
  const result = await runCli(args, {
    home, platform: 'darwin', env, fetchImpl,
    stdout: { write(chunk) { out += chunk; } },
    stderr: { write(chunk) { err += chunk; } }
  });
  assertSafe(out + err + JSON.stringify(result));
  assert.equal(result.exitCode, 1);
  return { out, err };
}

const upgrade = ['upgrade', '--version', 'latest', '--dry-run'];
const check = ['update-check', '--force'];

test('CLI release commands report the network cause in text and JSON without leaking credentials', async t => {
  const home = tempHome(t);
  const env = { HTTPS_PROXY: proxy(8080), TENSA_RELEASE_REPO: 'example/network-test', TENSA_LANG: 'zh-CN' };
  const seen = [];
  const fetchImpl = url => { seen.push(url); refused(); };
  for (const args of [upgrade, check]) {
    const json = await cli(home, [...args, '--json'], env, fetchImpl);
    const data = JSON.parse(json.out);
    assert.equal(data.ok, false);
    assert.equal(data.network.resource, 'manifest');
    assert.equal(data.network.causeCode, 'ECONNREFUSED');
    assert.match(data.network.summary, /[\u4e00-\u9fff]/);
    const { out, err } = await cli(home, args, env, fetchImpl);
    if (args === upgrade) {
      assert.equal(data.command, 'upgrade');
      assert.equal(data.exitCode, 1);
      assert.equal(data.code, data.network.code);
      assert.equal(data.error, data.network.summary);
      assert.ok(err.trim().split('\n').length > 1);
      assert.match(err, /--from/);
    } else {
      assert.equal(data.errorCode, 'network-offline');
      assert.equal(data.offline, true);
      assert.ok(out.includes(data.network.summary));
      assert.match(out, /ECONNREFUSED/);
      if (data.network.hint) assert.ok(out.includes(data.network.hint));
    }
  }
  assert.deepEqual(seen, Array(4).fill('https://github.com/example/network-test/releases/latest/download/release-manifest.json'));
});

test('upgrade identifies the actual download after fetching the manifest', async t => {
  const home = tempHome(t);
  const assets = {};
  for (const platform of ['darwin-arm64', 'darwin-x64']) {
    const file = 'tensa-v1.0.0-' + platform + '.tar.gz';
    assets[platform] = { file, url: 'https://github.com/example/releases/' + file, sha256: 'a'.repeat(64), size: 1 };
  }
  const manifest = {
    schemaVersion: 1, epoch: 1, version: '1.0.0', tag: 'v1.0.0', buildId: 'deadbeef',
    minNode: '24.0.0', minMacOS: '14.0', hostsysAbi: 1, minSchemaVersion: 8, assets
  };
  for (const resource of ['checksums', 'tarball']) {
    const { out } = await cli(home, [...upgrade, '--json'], {}, url => {
      if (url.endsWith('/release-manifest.json')) return Response.json(manifest);
      if (url.endsWith('/checksums.sha256') && resource === 'tarball') return new Response('checksums');
      refused();
    });
    assert.equal(JSON.parse(out).network.resource, resource);
  }
});

test('daemon network failures carry safe diagnostics only in memory', async t => {
  const home = tempHome(t);
  const updates = new UpdateCheckService({ cachePath: join(home, 'updates.json'), env: {}, fetchImpl: refused });
  const prices = new ModelPricingService({ cachePath: join(home, 'prices.json'), env: {}, fetchImpl: refused });
  const result = await updates.check();
  const status = await prices.refresh();
  assert.equal(result.network.causeCode, 'ECONNREFUSED');
  assert.match(status.error, /ECONNREFUSED/);
  assertSafe(JSON.stringify({ result, status }));
  prices.setAuto(false);
  for (const svc of [updates, prices]) {
    const saved = readFileSync(svc.cachePath, 'utf8');
    assertSafe(saved);
    assert.doesNotMatch(saved, /"network"|"error"|ECONNREFUSED/);
  }
  assert.equal((await updates.getStatus()).network, undefined);
});

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (err) {
    if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
    t.skip('Loopback listen denied: ' + err.code);
    return null;
  }
  t.after(() => server.close());
  return server.address().port;
}

test('default CLI and daemon transports use the supplied HTTPS proxy for GitHub and models.dev', async t => {
  const home = tempHome(t);
  const targets = [];
  const server = createServer();
  server.on('connect', (req, socket) => {
    targets.push(req.url);
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const port = await listen(t, server);
  if (!port) return;
  const env = { HTTPS_PROXY: proxy(port) };
  const updates = new UpdateCheckService({ cachePath: join(home, 'update.json'), env });
  const prices = new ModelPricingService({ cachePath: join(home, 'pricing.json'), env });
  assert.equal(updates.fetchImpl, null);
  assert.equal(prices.fetchImpl, null);
  for (const args of [upgrade, check]) {
    const { out } = await cli(home, [...args, '--json'], env);
    assert.equal(JSON.parse(out).network.resource, 'manifest');
  }
  const result = await updates.check();
  assert.equal(result.network.resource, 'manifest');
  const status = await prices.refresh();
  assert.ok(status.error);
  assertSafe(JSON.stringify({ result, status }));
  assert.deepEqual(targets, ['github.com:443', 'github.com:443', 'github.com:443', 'models.dev:443']);
});

test('both owner health paths connect directly when Node starts with a bad environment proxy', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.end(JSON.stringify({ status: 'ok', pid: 321, isOwner: true, ownerEpoch: 7 }));
  });
  const port = await listen(t, server);
  if (!port) return;
  const manager = new URL('../src/cli/manager.mjs', import.meta.url);
  const script = `
    import assert from 'node:assert/strict';
    import { ownerHealth, probeOwnerHealth } from ${JSON.stringify(manager.href)};
    const owner = { pid: 321, startUs: 55, standalone: true, ownerEpoch: 7, webPort: ${port} };
    assert.equal((await ownerHealth(owner))?.status, 'ok');
    const result = await probeOwnerHealth({
      owner, installed: true, serviceLoaded: true, launchState: 'pid = 321', pidInfo: () => ({ startUs: 55 })
    });
    assert.equal(result.status, 'healthy');
  `;
  const bad = 'http://127.0.0.1:1';
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: bad, http_proxy: bad,
      HTTPS_PROXY: bad, https_proxy: bad, NO_PROXY: '', no_proxy: '' },
    timeout: 10000
  });
  assert.deepEqual(requests, ['/health', '/health']);
});

test('proxy CONNECT 403/404/429 are never misclassified as GitHub rate limits or 404', async t => {
  const home = tempHome(t);
  for (const status of [403, 404, 429]) {
    const server = createServer();
    server.on('connect', (_req, socket) => {
      socket.end(`HTTP/1.1 ${status} Proxy Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    const port = await listen(t, server);
    if (!port) return;
    const { out } = await cli(home, [...check, '--json'], { HTTPS_PROXY: `http://127.0.0.1:${port}` });
    const data = JSON.parse(out);
    assert.equal(data.rateLimited, false);
    assert.equal(data.errorCode, 'network-offline');
    assert.equal(data.network.code, 'proxy-rejected');
    assert.equal(data.network.status, status);
  }
});

test('corrupted non-JSON manifest never leaks response body text into CLI output', async t => {
  const home = tempHome(t);
  const { out } = await cli(home, [...upgrade, '--json'], {}, () => new Response('Basic dTpw LEAK_BODY_TOKEN'));
  assert.doesNotMatch(out, /LEAK_BODY_TOKEN|Basic dTpw/);
  assert.equal(JSON.parse(out).code, 'invalid-manifest');
});

test('safeFetchBytes follows allowed cross-host redirect via CONNECT proxy and blocks forbidden redirect before CONNECT', async t => {
  const { safeFetchBytes } = await import('../src/cli/release-verifier.mjs');
  const { createNetworkFetch } = await import('../src/shared/network-transport.mjs');
  const { generateTestPki, startConnectProxyServer, startTlsOriginServer } = await import('./helpers/network-proxy-harness.mjs');
  const pki = generateTestPki({ hosts: ['github.com', 'release-assets.githubusercontent.com'] });
  t.after(() => pki.cleanup());
  const origin = await startTlsOriginServer({
    keyPem: pki.keyPem,
    certPem: pki.certPem,
    handler(req, res) {
      if (req.url === '/ok-redir') {
        res.writeHead(302, { location: 'https://release-assets.githubusercontent.com/final.bin' });
        res.end();
        return;
      }
      if (req.url === '/evil-redir') {
        res.writeHead(302, { location: 'https://attacker.example/steal' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('proxied-payload');
    }
  });
  t.after(() => origin.close());
  const proxyServer = await startConnectProxyServer({
    routes: { 'github.com': origin.port, 'release-assets.githubusercontent.com': origin.port }
  });
  t.after(() => proxyServer.close());

  const netFetch = createNetworkFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${proxyServer.port}` },
    platform: 'linux',
    resource: 'tarball',
    ca: pki.caPem
  });

  const ok = await safeFetchBytes('https://github.com/ok-redir', { fetchImpl: netFetch });
  assert.equal(ok.bytes.toString(), 'proxied-payload');
  assert.deepEqual(proxyServer.connects.map(c => c.authority), ['github.com:443', 'release-assets.githubusercontent.com:443']);

  const countBefore = proxyServer.connects.length;
  await assert.rejects(
    () => safeFetchBytes('https://github.com/evil-redir', { fetchImpl: netFetch }),
    err => err.code === 'unsafe-url'
  );
  // Only github.com was connected; attacker.example must NEVER trigger a CONNECT.
  assert.equal(proxyServer.connects.length, countBefore + 1);
  assert.equal(proxyServer.connects.at(-1).authority, 'github.com:443');
});
