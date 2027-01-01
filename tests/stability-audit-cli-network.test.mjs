import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { runCli } from '../bin/tensa.mjs';
import { sanitizeForBundle } from '../src/cli/doctor-bundle.mjs';
import { manage, probeOwnerHealth } from '../src/cli/manager.mjs';
import { ModelPricingService } from '../src/core/model-pricing.mjs';
import { UpdateCheckService, validateUpdateManifest } from '../src/core/update-check-service.mjs';
import { DEFAULT_LAUNCH_LABEL, getDataPaths } from '../src/shared/constants.mjs';
import { isNetworkError } from '../src/shared/network-error.mjs';
import { createDirectFetch } from '../src/shared/network-transport.mjs';
import { redactText } from '../src/shared/redact.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-stability-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('doctor, doctor --json and config merging expose only controlled syntax errors', async t => {
  const home = temp(t);
  const paths = getDataPaths(join(home, 'data'), { home });
  mkdirSync(paths.stateDir, { recursive: true });
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex/config.toml'), 'proxy = "http://alice:oldpass@proxy.example"\nkey = "neighborSecret"\nbroken = ]\n');
  writeFileSync(join(home, '.claude.json'), 'jsonSecret-broken');
  const plist = join(home, 'Library/LaunchAgents', DEFAULT_LAUNCH_LABEL + '.plist');
  const files = { [plist]: { digest: 'missing', original: null } };
  const ctl = () => { throw Error('unloaded'); };
  for (const [kind, type] of [['codex', 'TOML'], ['claude', 'JSON']]) {
    writeFileSync(join(paths.stateDir, 'universal-install.json'),
      JSON.stringify({ clients: [kind], files, label: DEFAULT_LAUNCH_LABEL }));
    for (const flags of [[], ['--json']]) {
      let output = '';
      const stream = { write(chunk) { output += chunk; } };
      const result = await runCli(['doctor', ...flags], {
        home, dataPaths: paths, platform: 'darwin', getuid: () => 501, execLaunchctl: ctl,
        stdout: stream, stderr: stream, env: { TENSA_LANG: 'zh-CN' }
      });
      assert.match(output, new RegExp(type + ' 配置文件格式无效'));
      assert.doesNotMatch(output + JSON.stringify(result), /oldpass|neighborSecret|jsonSecret|broken =/);
      if (flags.length) assert.match(JSON.parse(output).configs.codex.error, /第 3 行/);
    }
    await assert.rejects(manage(['--uninstall', '--force'], {
      home, paths, dryRun: true, platform: 'darwin', getuid: () => 501, ctl, env: { TENSA_LANG: 'zh-CN' }
    }), new RegExp('^Error: ' + type + ' 配置文件格式无效(（第 [0-9]+ 行(，第 [0-9]+ 列)?）)?，请检查语法。$'));
  }
});

test('URL authority, signed queries and short Basic values are safe in shared and bundle diagnostics', () => {
  for (const [sanitize, marker] of [[redactText, '<redacted>'], [sanitizeForBundle, '[REDACTED]']]) {
    for (const secret of ['hello123!', 'oldpass$', 'prefix!suffix']) {
      assert.equal(sanitize('http://alice:' + secret + '@proxy.example:8080'), 'http://alice:' + marker + '@proxy.example:8080');
    }
    assert.equal(sanitize('http://onlyToken@127.0.0.1:8888'), 'http://' + marker + '@127.0.0.1:8888');
    for (const header of ['Authorization', 'Proxy-Authorization']) {
      assert.doesNotMatch(sanitize(header + ': Basic YTpi'), /YTpi/);
    }
    for (const key of ['sig', 'Signature', 'X-Amz-Signature', 'X-Amz-Security-Token', 'X-Amz-Credential', 'X-Goog-Signature', 'jwt']) {
      const prefix = 'https://example.com/a?b=1&' + key + '=';
      assert.equal(sanitize(prefix + 'value%2Fsecret&keep=ok#part'), prefix + marker + '&keep=ok#part');
    }
  }
  assert.equal(sanitizeForBundle('Basic YTpi'), 'Basic [REDACTED]');
});

function manifest(version) {
  return { schemaVersion: 1, epoch: 1, version, buildId: 'deadbeef', assets: {
    'darwin-arm64': { file: `tensa-v${version}-darwin-arm64.tar.gz`, sha256: 'a'.repeat(64), size: 1024,
      url: `https://github.com/tensa-v${version}-darwin-arm64.tar.gz?part=1&X-Amz-Signature=privateValue` },
    'darwin-x64': { file: `tensa-v${version}-darwin-x64.tar.gz`, sha256: 'a'.repeat(64), size: 1024,
      url: `https://github.com/tensa-v${version}-darwin-x64.tar.gz?keep=ok` }
  } };
}

test('automatic and manual requests coalesce by priority and late automatic results cannot overwrite the cache', async t => {
  const cachePath = join(temp(t), 'updates.json');
  const requests = [];
  const svc = new UpdateCheckService({ cachePath, env: {}, fetchImpl: () => new Promise(resolve => requests.push(resolve)) });
  const auto = svc.getStatus({ autoCheck: true, now: 100 });
  const duplicate = svc.check({ manual: false, now: 101 });
  assert.equal(requests.length, 1);
  const manual = svc.check({ now: 200 });
  const again = svc.check({ now: 201 });
  assert.equal(requests.length, 2);
  const fresh = manifest('2.0.0');
  assert.equal(validateUpdateManifest(fresh).assets['darwin-arm64'].url, fresh.assets['darwin-arm64'].url);
  requests[1](Response.json(fresh, { headers: { etag: 'new' } }));
  const result = await manual;
  assert.deepEqual(await again, result);
  assert.equal(result.latest.assets['darwin-arm64'].url, 'https://github.com/tensa-v2.0.0-darwin-arm64.tar.gz');
  assert.equal(result.latest.assets['darwin-x64'].url, fresh.assets['darwin-x64'].url);
  requests[0](Response.json(manifest('1.0.0'), { headers: { etag: 'old' } }));
  await Promise.all([auto, duplicate]);
  const saved = readFileSync(cachePath, 'utf8');
  assert.doesNotMatch(saved, /privateValue/);
  const reloaded = await new UpdateCheckService({ cachePath }).getStatus();
  assert.deepEqual([reloaded.checkedAt, reloaded.etag, reloaded.latest.version], [200, 'new', '2.0.0']);
});

test('unexpected 304s leave both services stale and automatic update checks back off briefly', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; return new Response(null, { status: 304 }); };
  const svc = new UpdateCheckService({ paths: {}, env: {}, fetchImpl });
  const auto = now => svc.check({ manual: false, now });
  const first = await auto(100);
  assert.equal(first.ok, false);
  assert.equal(first.status, 304);
  assert.equal(first.checkedAt, null);
  assert.equal((await auto(101)).throttled, true);
  assert.equal(calls, 1);
  assert.equal((await svc.check({ now: 102 })).status, 304);
  assert.equal((await auto(70_000)).status, 304);
  assert.equal(calls, 3);
  const prices = new ModelPricingService({ fetchImpl });
  assert.match((await prices.refresh()).error, /304/);
  assert.equal(prices.cache.checkedAt, 0);
  prices.cache.prices = { example: [1, 2] };
  assert.match((await prices.refresh()).error, /304/);
  prices.cache.etag = 'valid';
  assert.equal((await prices.refresh()).error, '');
});

test('price RPC grants a longer deadline only to refreshes', () => {
  const requests = [];
  const store = { request(...args) { requests.push(args); return { pricing: { error: 'offline' } }; } };
  let controls;
  const h = (_, props) => { if (props?.onRefresh && props?.onAuto) controls = props; };
  const R = {
    useState(initial) {
      const data = { cells: [{ backend: 'claude', runs: 1 }], pricing: {} };
      return [initial === 'model' ? 'price' : initial === null ? data : initial, () => {}];
    },
    useRef: current => ({ current }), useEffect() {}
  };
  createUsageInsightsPanel({ R, h, store })();
  controls.onRefresh();
  controls.onAuto(false);
  assert.deepEqual(requests, [
    ['usage.prices', { refresh: true }, { timeoutMs: 50_000 }],
    ['usage.prices', { auto: false }, { timeoutMs: 20_000 }]
  ]);
});

test('owner probe cancels 503 and oversized bodies with or without Content-Length', async () => {
  for (const [status, headers] of [[503, {}], [200, { 'content-length': '999999' }], [200, {}]]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.alloc(70_000)); },
      cancel() { cancelled = true; }
    });
    const result = await probeOwnerHealth({
      installed: true, serviceLoaded: true, launchState: 'pid = 321',
      owner: { pid: 321, startUs: 55, standalone: true, ownerEpoch: 7, webPort: 8181 },
      pidInfo: () => ({ startUs: 55 }), fetchImpl: async () => new Response(body, { status, headers })
    });
    assert.equal(result.status, 'invalid-response');
    assert.equal(cancelled, true);
  }
});

test('transport destroys encoded responses and preserves unencoded tar.gz bytes', async t => {
  const bytes = gzipSync('archive');
  let response;
  t.mock.method(http, 'request', () => Object.assign(new EventEmitter(), {
    end() { this.emit('response', response); }, destroy() {}
  }));
  const fetch = createDirectFetch({ resource: 'tarball' });
  for (const encoding of ['gzip', 'br', 'deflate', 'identity', undefined]) {
    response = Object.assign(Readable.from([bytes]), {
      statusCode: 200, headers: encoding ? { 'content-encoding': encoding } : {}
    });
    const request = fetch('http://127.0.0.1/archive.tar.gz');
    if (encoding && encoding !== 'identity') {
      await assert.rejects(request, err => isNetworkError(err) && err.code === 'unsupported-content-encoding');
      assert.ok(response.destroyed);
    } else {
      assert.deepEqual(Buffer.from(await (await request).arrayBuffer()), bytes);
    }
  }
});
