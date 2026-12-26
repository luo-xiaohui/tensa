import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyNetworkError,
  formatNetworkErrorBrief,
  formatNetworkErrorCliLines,
  isNetworkError,
  toSafeNetworkPayload
} from '../src/shared/network-error.mjs';
import {
  createSystemProxyCache,
  isLoopbackHostname,
  matchesProxyBypass,
  parseProxyUrl,
  parseScutilProxyOutput,
  resolveProxyForUrl
} from '../src/shared/proxy-policy.mjs';

test('isLoopbackHostname covers localhost, 127.0.0.0/8, ::1, and IPv4-mapped IPv6', () => {
  for (const host of ['localhost', 'LOCALHOST', 'sub.localhost', '127.0.0.1', '127.255.0.2', '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isLoopbackHostname(host), true, `expected loopback: ${host}`);
  }
  for (const host of ['github.com', '127.0.0.1.evil.example', '192.168.1.1', '10.0.0.1', 'localhost.example.com']) {
    assert.equal(isLoopbackHostname(host), false, `expected non-loopback: ${host}`);
  }
});

test('matchesProxyBypass handles domains, label boundaries, ports, IPs, CIDR, wildcard, and <local>', () => {
  assert.equal(matchesProxyBypass('https://github.com/a', '*'), true);
  assert.equal(matchesProxyBypass('https://github.com/a', 'github.com'), true);
  assert.equal(matchesProxyBypass('https://api.github.com/a', 'github.com'), true);
  assert.equal(matchesProxyBypass('https://api.github.com/a', '.github.com'), true);
  assert.equal(matchesProxyBypass('https://github.com/a', '.github.com'), true);
  assert.equal(matchesProxyBypass('https://api.github.com/a', '*.github.com'), true);
  assert.equal(matchesProxyBypass('https://github.com/a', '*.github.com'), false);
  assert.equal(matchesProxyBypass('https://evilgithub.com/a', 'github.com'), false);
  assert.equal(matchesProxyBypass('https://github.com.evil.example/a', 'github.com'), false);
  assert.equal(matchesProxyBypass('https://github.com/a', 'github.com:443'), true);
  assert.equal(matchesProxyBypass('https://github.com/a', 'github.com:8443'), false);
  assert.equal(matchesProxyBypass('http://192.168.12.34:8080/x', '192.168.0.0/16'), true);
  assert.equal(matchesProxyBypass('http://10.1.2.3/x', '192.168.0.0/16'), false);
  // Empty CIDR prefix must NEVER silently become /0 matching all IPv4.
  assert.equal(matchesProxyBypass('http://203.0.113.5/x', '10.0.0.0/'), false);
  assert.equal(matchesProxyBypass('http://[::1]:8080/x', '[::1]'), true);
  assert.equal(matchesProxyBypass('http://[2001:db8::1]/x', '[2001:db8::]/32'), true);
  assert.equal(matchesProxyBypass('http://[2001:db8::1]/x', '2001:0db8:0:0:0:0:0:1'), true);
  assert.equal(matchesProxyBypass('http://[2001:db9::1]/x', '[2001:db8::]/32'), false);
  assert.equal(matchesProxyBypass('http://intranet/x', '<local>'), true);
  assert.equal(matchesProxyBypass('https://github.com/x', '<local>'), false);
});

test('parseProxyUrl validates scheme, port, path, credentials, and explicitly rejects SOCKS without leaking secrets', () => {
  const ok = parseProxyUrl('http://127.0.0.1:17898', { source: 'HTTPS_PROXY' });
  assert.deepEqual(
    { protocol: ok.protocol, host: ok.host, port: ok.port, hasCredentials: ok.hasCredentials },
    { protocol: 'http:', host: '127.0.0.1', port: 17898, hasCredentials: false }
  );

  const auth = parseProxyUrl('http://user%20one:p%40ssSecret99@proxy.local:8080/', { source: 'HTTPS_PROXY' });
  assert.equal(auth.hasCredentials, true);
  assert.equal(auth.authHeader, 'Basic ' + Buffer.from('user one:p@ssSecret99', 'utf8').toString('base64'));

  for (const bad of [
    'ftp://127.0.0.1:8080',
    'http:alice:TOP_SECRET_PASS@127.0.0.1:8080',
    'http:///alice:TOP_SECRET_PASS@127.0.0.1:8080',
    'http://127.0.0.1:99999',
    'http://127.0.0.1:0',
    'http://127.0.0.1:8080/path',
    'http://127.0.0.1:8080?x=1',
    'http://user:TOP_SECRET_PASS@127.0.0.1:8080/badpath',
    'http://%ZZ:TOP_SECRET_PASS@127.0.0.1:8080',
    'not-a-url'
  ]) {
    assert.throws(
      () => parseProxyUrl(bad, { source: 'HTTPS_PROXY' }),
      err => {
        assert.equal(isNetworkError(err), true);
        assert.equal(err.code, 'proxy-invalid');
        assert.equal(JSON.stringify(err.network).includes('TOP_SECRET_PASS'), false);
        assert.equal(err.message.includes('TOP_SECRET_PASS'), false);
        return true;
      }
    );
  }

  for (const socks of ['socks5://127.0.0.1:7897', 'socks5h://u:TOP_SECRET_PASS@127.0.0.1:7897']) {
    assert.throws(
      () => parseProxyUrl(socks, { source: 'ALL_PROXY' }),
      err => {
        assert.equal(err.code, 'proxy-unsupported');
        assert.equal(JSON.stringify(err.network).includes('TOP_SECRET_PASS'), false);
        return true;
      }
    );
  }
});

test('resolveProxyForUrl enforces priority: loopback > NO_PROXY > protocol env > ALL_PROXY > macOS scutil', async () => {
  // Loopback always direct even with broken proxy and empty NO_PROXY.
  const loop = await resolveProxyForUrl('http://127.0.0.1:4567/health', {
    env: { HTTP_PROXY: 'http://bad-proxy:99999', NO_PROXY: '' },
    platform: 'darwin'
  });
  assert.deepEqual(loop, { mode: 'direct', reason: 'loopback' });

  // Lowercase beats uppercase; protocol-specific beats ALL_PROXY.
  const envPicked = await resolveProxyForUrl('https://github.com/luo-xiaohui/tensa', {
    env: {
      HTTPS_PROXY: 'http://127.0.0.1:17898',
      https_proxy: 'http://127.0.0.1:17899',
      ALL_PROXY: 'http://127.0.0.1:17900'
    },
    platform: 'darwin'
  });
  assert.equal(envPicked.mode, 'proxy');
  assert.equal(envPicked.proxySource, 'https_proxy');
  assert.equal(envPicked.proxy.port, 17899);

  // Invalid HTTPS_PROXY must fail rather than silently falling back to ALL_PROXY.
  await assert.rejects(
    () => resolveProxyForUrl('https://github.com/luo-xiaohui/tensa', {
      env: { HTTPS_PROXY: 'not-valid', ALL_PROXY: 'http://127.0.0.1:17898' },
      platform: 'linux'
    }),
    err => err.code === 'proxy-invalid'
  );

  // NO_PROXY bypasses env proxy.
  const bypassed = await resolveProxyForUrl('https://github.com/luo-xiaohui/tensa', {
    env: { HTTPS_PROXY: 'http://127.0.0.1:17898', NO_PROXY: 'github.com' },
    platform: 'darwin'
  });
  assert.deepEqual(bypassed, { mode: 'direct', reason: 'no-proxy' });

  // Only HTTP_PROXY set for HTTPS target -> direct with httpProxyOnly hint on non-macOS.
  const httpOnly = await resolveProxyForUrl('https://github.com/luo-xiaohui/tensa', {
    env: { HTTP_PROXY: 'http://127.0.0.1:17898' },
    platform: 'linux'
  });
  assert.deepEqual(httpOnly, { mode: 'direct', reason: 'no-proxy-configured', httpProxyOnly: true });
});

test('macOS scutil parser, cache coalescing, ExceptionsList, PAC, and SOCKS-only behavior', async () => {
  const sample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : *.corp.local
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7897
  SOCKSProxy : 127.0.0.1
}
`;
  const parsed = parseScutilProxyOutput(sample);
  assert.equal(parsed.https?.url, 'http://127.0.0.1:7897');
  assert.equal(parsed.socks?.url, 'socks5h://127.0.0.1:7897');
  assert.deepEqual(parsed.exceptions, ['127.0.0.1', '192.168.0.0/16', '*.corp.local']);

  let calls = 0;
  let clock = 1000;
  const cache = createSystemProxyCache({
    ttlMs: 30000,
    platform: 'darwin',
    now: () => clock,
    readScutil: async () => {
      calls += 1;
      await new Promise(r => setTimeout(r, 10));
      return sample;
    }
  });

  // Concurrent calls coalesce to 1 scutil invocation.
  const [r1, r2] = await Promise.all([
    resolveProxyForUrl('https://github.com/a', { env: {}, platform: 'darwin', systemProxyCache: cache }),
    resolveProxyForUrl('https://models.dev/api.json', { env: {}, platform: 'darwin', systemProxyCache: cache })
  ]);
  assert.equal(calls, 1);
  assert.equal(r1.mode, 'proxy');
  assert.equal(r1.proxy.protocol, 'http:');
  assert.equal(r1.proxy.port, 7897);
  assert.equal(r2.proxy.port, 7897);

  // ExceptionsList bypasses system proxy.
  const exc = await resolveProxyForUrl('https://api.corp.local/a', { env: {}, platform: 'darwin', systemProxyCache: cache });
  assert.equal(exc.mode, 'direct');
  assert.equal(exc.reason, 'system-exception');

  // After TTL expires, cache refreshes.
  clock += 31000;
  await resolveProxyForUrl('https://github.com/a', { env: {}, platform: 'darwin', systemProxyCache: cache });
  assert.equal(calls, 2);

  // PAC-only -> proxy-unsupported with PAC hint.
  const pacCache = createSystemProxyCache({
    platform: 'darwin',
    readScutil: async () => '<dictionary> {\n  ProxyAutoConfigEnable : 1\n}\n'
  });
  await assert.rejects(
    () => resolveProxyForUrl('https://github.com/a', { env: {}, platform: 'darwin', systemProxyCache: pacCache }),
    err => err.code === 'proxy-unsupported' && /PAC/.test(err.summary)
  );

  // SOCKS-only -> proxy-unsupported, never silently direct.
  const socksCache = createSystemProxyCache({
    platform: 'darwin',
    readScutil: async () => '<dictionary> {\n  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 7897\n}\n'
  });
  await assert.rejects(
    () => resolveProxyForUrl('https://github.com/a', { env: {}, platform: 'darwin', systemProxyCache: socksCache }),
    err => err.code === 'proxy-unsupported' && /SOCKS/.test(err.summary)
  );

  // Non-darwin never invokes scutil.
  let linuxCalls = 0;
  const linuxCache = createSystemProxyCache({
    platform: 'linux',
    readScutil: async () => { linuxCalls += 1; return sample; }
  });
  const res = await resolveProxyForUrl('https://github.com/a', { env: {}, platform: 'linux', systemProxyCache: linuxCache });
  assert.equal(res.mode, 'direct');
  assert.equal(linuxCalls, 0);
});

test('scutil rejects malformed/unclosed output, isolates nested __SCOPED__ dicts, and isolates concurrent caller aborts', async () => {
  for (const broken of [
    '',
    'bad-output',
    '<dictionary> {\n  ExceptionsList : <array> {\n    0 : 127.0.0.1\n  ProxyAutoConfigEnable : 1\n}\n',
    '<dictionary> {\n  SOCKSEnable : true\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 7897\n}\n',
    '<dictionary> {\n  HTTPSEnable : <array> {\n    0 : 1\n  }\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7897\n}\n',
    '<dictionary> {\n  SOCKSEnable : 1\n  SOCKSEnable : 0\n}\n',
    '<dictionary> {\n  ProxyAutoConfigEnable = 1\n}\n'
  ]) {
    assert.throws(
      () => parseScutilProxyOutput(broken),
      err => err.code === 'proxy-invalid'
    );
  }

  // Nested __SCOPED__ dict must NOT overwrite top-level ProxyAutoConfigEnable : 1.
  const nestedPac = `
<dictionary> {
  ProxyAutoConfigEnable : 1
  __SCOPED__ : <dictionary> {
    en1 : <dictionary> {
      ProxyAutoConfigEnable : 0
    }
  }
}
`;
  const parsedNested = parseScutilProxyOutput(nestedPac);
  assert.equal(parsedNested.pacEnabled, true);
  const pacRes = createSystemProxyCache({ platform: 'darwin', readScutil: async () => nestedPac });
  await assert.rejects(
    () => resolveProxyForUrl('https://github.com/a', { env: {}, platform: 'darwin', systemProxyCache: pacRes }),
    err => {
      // Preserves PAC protocolHint even after classifyNetworkError adds resource context.
      const rewrapped = classifyNetworkError(err, { resource: 'manifest' });
      assert.equal(rewrapped.code, 'proxy-unsupported');
      assert.match(rewrapped.summary, /PAC/);
      return true;
    }
  );

  // Pre-aborted signal rejects cleanly without invoking readScutil or creating unhandled rejections.
  let preAbortedCalls = 0;
  const preCache = createSystemProxyCache({
    platform: 'darwin',
    readScutil: async () => { preAbortedCalls += 1; return '<dictionary> {\n}\n'; }
  });
  await assert.rejects(
    () => resolveProxyForUrl('https://github.com/a', {
      env: {}, platform: 'darwin', systemProxyCache: preCache, signal: AbortSignal.abort()
    }),
    err => err.code === 'timeout'
  );
  assert.equal(preAbortedCalls, 0);

  // Concurrent callers: aborting caller A must NOT break caller B.
  let releaseScutil;
  const sharedCache = createSystemProxyCache({
    platform: 'darwin',
    readScutil: () => new Promise(resolve => { releaseScutil = resolve; })
  });
  const acA = new AbortController();
  const acB = new AbortController();
  const pA = resolveProxyForUrl('https://github.com/a', { env: {}, platform: 'darwin', systemProxyCache: sharedCache, signal: acA.signal });
  const pB = resolveProxyForUrl('https://github.com/b', { env: {}, platform: 'darwin', systemProxyCache: sharedCache, signal: acB.signal });
  acA.abort();
  await assert.rejects(() => pA, err => err.code === 'timeout');
  releaseScutil('<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7897\n}\n');
  const resB = await pB;
  assert.equal(resB.mode, 'proxy');
  assert.equal(resB.proxy.port, 7897);
});

test('NetworkError prevents raw-message leaks, arbitrary cause.code injection, and forged plain objects', () => {
  const sizeLeak = classifyNetworkError(new Error('size-limit https://u:SECRET_PW@proxy/path'));
  assert.equal(sizeLeak.code, 'size-limit');
  assert.equal(sizeLeak.message.includes('SECRET_PW'), false);
  assert.equal(JSON.stringify(sizeLeak.network).includes('SECRET_PW'), false);

  const forgedCause = classifyNetworkError(new Error('raw', { cause: { code: 'dXNlcjpwYXNz' } }));
  assert.equal(forgedCause.causeCode, '');
  assert.equal(JSON.stringify(forgedCause.network).includes('dXNlcjpwYXNz'), false);

  const forgedTls = classifyNetworkError(new Error('raw', { cause: { code: 'ERR_TLS_dXNlcjpwYXNz' } }));
  assert.equal(forgedTls.code, 'tls-failed');
  assert.equal(forgedTls.causeCode, 'ERR_TLS_FAILED');
  assert.equal(JSON.stringify(forgedTls.network).includes('dXNlcjpwYXNz'), false);

  const forgedObj = {
    isNetworkError: true,
    [Symbol.for('tensa.networkError')]: true,
    code: 'proxy-rejected',
    summary: 'INJECTED_SECRET',
    hint: 'EVIL'
  };
  assert.equal(isNetworkError(forgedObj), false);
  const safe = toSafeNetworkPayload(forgedObj);
  assert.equal(JSON.stringify(safe).includes('INJECTED_SECRET'), false);
});

test('classifyNetworkError traverses nested causes, AggregateError, and cycles without leaking secrets', () => {
  const cyc = new Error('outer');
  const inner = Object.assign(new Error('connect ECONNREFUSED http://u:SUPER_SECRET@127.0.0.1:1'), { code: 'ECONNREFUSED' });
  cyc.cause = inner;
  inner.cause = cyc;

  const net = classifyNetworkError(cyc, {
    stage: 'proxy-connect',
    targetHost: 'github.com',
    resource: 'manifest',
    route: 'http-proxy',
    proxySource: 'HTTPS_PROXY'
  });
  assert.equal(net.code, 'proxy-connect-failed');
  assert.equal(net.causeCode, 'ECONNREFUSED');
  const payload = toSafeNetworkPayload(net);
  assert.equal(JSON.stringify(payload).includes('SUPER_SECRET'), false);
  assert.match(formatNetworkErrorBrief(net), /ECONNREFUSED/);
  const cliLines = formatNetworkErrorCliLines(net, { command: 'upgrade' });
  assert.ok(cliLines.some(l => l.includes('ECONNREFUSED')));
  assert.ok(cliLines.some(l => l.includes('tensa upgrade --from')));

  const agg = new AggregateError([Object.assign(new Error('nope'), { code: 'ENOTFOUND' })], 'all failed');
  const dnsNet = classifyNetworkError(agg, { targetHost: 'github.com', resource: 'manifest', httpProxyOnly: true });
  assert.equal(dnsNet.code, 'dns-failed');
  assert.match(dnsNet.hint, /HTTP_PROXY/);
});
