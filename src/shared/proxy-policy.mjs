import { execFile } from 'node:child_process';
import { BlockList, isIP } from 'node:net';
import { NetworkError } from './network-error.mjs';

export const PROXY_ENV_KEYS = Object.freeze([
  'http_proxy', 'HTTP_PROXY',
  'https_proxy', 'HTTPS_PROXY',
  'all_proxy', 'ALL_PROXY',
  'no_proxy', 'NO_PROXY'
]);

const MAX_PROXY_URL_LENGTH = 2048;
const DEFAULT_SCUTIL_TIMEOUT_MS = 1000;
const DEFAULT_SCUTIL_MAX_BUFFER = 64 * 1024;
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

function stripBrackets(hostname) {
  const s = String(hostname || '').trim();
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

function normalizeHostname(hostname) {
  return stripBrackets(hostname).toLowerCase().replace(/\.$/, '');
}

function parseIpv4MappedLoopback(ip) {
  const lower = ip.toLowerCase();
  const dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (dotted) return Number(dotted[1]) === 127;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    return (hi >> 8) === 0x7f;
  }
  return false;
}

export function isLoopbackHostname(hostname) {
  const norm = normalizeHostname(hostname);
  if (!norm) return false;
  if (norm === 'localhost' || norm.endsWith('.localhost')) return true;
  if (norm === '::1') return true;
  if (parseIpv4MappedLoopback(norm)) return true;
  if (isIP(norm) === 4) {
    const first = Number(norm.split('.')[0]);
    return first === 127;
  }
  return false;
}

function defaultPortForProtocol(protocol) {
  if (protocol === 'https:') return '443';
  if (protocol === 'http:') return '80';
  return '';
}

function splitRuleHostPort(rule) {
  const s = rule.trim();
  if (!s) return { host: '', port: '', valid: false };
  // Recognize CIDR first (including bracketed IPv6 CIDR like [2001:db8::]/32).
  if (s.includes('/')) {
    return { host: s, port: '', valid: true, isCidr: true };
  }
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end <= 1) return { host: '', port: '', valid: false };
    const host = s.slice(1, end);
    const rest = s.slice(end + 1);
    if (!rest) return { host, port: '', valid: true };
    if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) {
      return { host, port: rest.slice(1), valid: true };
    }
    return { host: '', port: '', valid: false };
  }
  // Raw IPv6 address without brackets contains multiple ':'.
  if ((s.match(/:/g)?.length || 0) > 1) {
    return { host: s, port: '', valid: true };
  }
  const idx = s.lastIndexOf(':');
  if (idx > 0 && /^\d+$/.test(s.slice(idx + 1))) {
    return { host: s.slice(0, idx), port: s.slice(idx + 1), valid: true };
  }
  if (idx >= 0) return { host: '', port: '', valid: false };
  return { host: s, port: '', valid: true };
}

function matchesCidr(ip, cidrRule) {
  const slash = cidrRule.indexOf('/');
  if (slash <= 0 || cidrRule.indexOf('/', slash + 1) >= 0) return false;
  const rawBase = cidrRule.slice(0, slash).trim();
  const rawPrefix = cidrRule.slice(slash + 1).trim();
  if (!/^\d+$/.test(rawPrefix)) return false;
  const base = stripBrackets(rawBase);
  const prefix = Number(rawPrefix);
  const targetVer = isIP(ip);
  const baseVer = isIP(base);
  if (!targetVer || targetVer !== baseVer) return false;
  const maxPrefix = targetVer === 4 ? 32 : 128;
  if (prefix < 0 || prefix > maxPrefix) return false;
  try {
    const bl = new BlockList();
    bl.addSubnet(base, prefix, targetVer === 4 ? 'ipv4' : 'ipv6');
    return bl.check(ip, targetVer === 4 ? 'ipv4' : 'ipv6');
  } catch {
    return false;
  }
}

function matchesIpAddress(targetIp, ruleIp) {
  const targetVer = isIP(targetIp);
  const ruleVer = isIP(ruleIp);
  if (!targetVer || targetVer !== ruleVer) return false;
  if (targetVer === 4) return targetIp === ruleIp;
  try {
    const bl = new BlockList();
    bl.addAddress(ruleIp, 'ipv6');
    return bl.check(targetIp, 'ipv6');
  } catch {
    return false;
  }
}

export function matchesProxyBypass(targetUrl, rules) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  const targetHost = normalizeHostname(url.hostname);
  const targetPort = url.port || defaultPortForProtocol(url.protocol);
  const targetIpVer = isIP(targetHost);

  const list = Array.isArray(rules)
    ? rules.map(x => String(x || '').trim()).filter(Boolean)
    : String(rules || '').split(/[,\s]+/).map(x => x.trim()).filter(Boolean);

  for (const rawRule of list) {
    if (rawRule === '*') return true;
    if (rawRule.toLowerCase() === '<local>') {
      if (!targetHost.includes('.') && !targetIpVer) return true;
      continue;
    }

    const { host: rawHost, port: rulePort, valid, isCidr } = splitRuleHostPort(rawRule);
    if (!valid || !rawHost) continue;
    if (rulePort && rulePort !== targetPort) continue;

    if (isCidr) {
      if (targetIpVer && matchesCidr(targetHost, rawHost)) return true;
      continue;
    }

    const cleanHost = normalizeHostname(rawHost);
    if (!cleanHost) continue;

    if (isIP(cleanHost)) {
      if (targetIpVer && matchesIpAddress(targetHost, cleanHost)) return true;
      continue;
    }

    if (cleanHost.startsWith('*.')) {
      const suffix = cleanHost.slice(2);
      if (suffix && targetHost.endsWith('.' + suffix)) return true;
      continue;
    }
    if (cleanHost.startsWith('.')) {
      const suffix = cleanHost.slice(1);
      if (suffix && (targetHost === suffix || targetHost.endsWith('.' + suffix))) return true;
      continue;
    }
    if (targetHost === cleanHost || targetHost.endsWith('.' + cleanHost)) {
      return true;
    }
  }
  return false;
}

function decodeCredentialPart(raw, source) {
  if (!raw) return '';
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }
  if (/[\x00-\x1f\x7f]/.test(decoded)) {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }
  return decoded;
}

export function parseProxyUrl(raw, { source = 'env' } = {}) {
  if (typeof raw !== 'string') {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_PROXY_URL_LENGTH ||
    /[\x00-\x1f\x7f\s]/.test(trimmed) ||
    !/^(?:https?|socks5h?):\/\/[^/]/i.test(trimmed)
  ) {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }
  const host = stripBrackets(parsed.hostname);
  if (!host || /[\x00-\x1f\x7f]/.test(host)) {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }

  let port;
  if (parsed.port) {
    port = Number(parsed.port);
  } else if (parsed.protocol === 'http:') {
    port = 80;
  } else if (parsed.protocol === 'https:') {
    port = 443;
  } else {
    port = 1080;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
  }

  if (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:') {
    throw new NetworkError({
      code: 'proxy-unsupported',
      stage: 'proxy-config',
      proxySource: source,
      protocolHint: parsed.protocol === 'socks5h:' ? 'SOCKS5h' : 'SOCKS5'
    });
  }

  let authHeader = '';
  const hasCredentials = Boolean(parsed.username || parsed.password);
  if (hasCredentials) {
    const user = decodeCredentialPart(parsed.username, source);
    const pass = decodeCredentialPart(parsed.password, source);
    if (user.includes(':')) {
      throw new NetworkError({ code: 'proxy-invalid', stage: 'proxy-config', proxySource: source });
    }
    authHeader = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
  }

  return {
    protocol: parsed.protocol,
    host,
    port,
    authHeader,
    hasCredentials,
    source
  };
}

const SCUTIL_SCALAR_KEYS = new Set([
  'HTTPEnable', 'HTTPProxy', 'HTTPPort',
  'HTTPSEnable', 'HTTPSProxy', 'HTTPSPort',
  'SOCKSEnable', 'SOCKSProxy', 'SOCKSPort',
  'ExcludeSimpleHostnames',
  'ProxyAutoConfigEnable', 'ProxyAutoConfigURLString',
  'ProxyAutoDiscoveryEnable'
]);

function invalidScutilError(summary = '读取 macOS 系统代理配置失败（输出格式异常）。') {
  return new NetworkError({
    code: 'proxy-invalid',
    stage: 'proxy-discovery',
    proxySource: 'macOS 系统代理',
    summary,
    hint: '请检查系统网络代理设置，或手动设置 HTTPS_PROXY 环境变量后重试。'
  });
}

function parseScutilBoolFlag(scalars, key) {
  if (!Object.hasOwn(scalars, key)) return { present: false, value: false };
  const raw = String(scalars[key]).trim();
  if (raw === '1') return { present: true, value: true };
  if (raw === '0') return { present: true, value: false };
  throw invalidScutilError('解析 macOS 系统代理配置失败。');
}

export function parseScutilProxyOutput(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const scalars = {};
  const seenTopKeys = new Set();
  const exceptions = [];
  let seenRoot = false;
  let rootClosed = false;
  let depth = 0;
  let inTopExceptions = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!seenRoot) {
      if (!/^<dictionary>\s*\{$/.test(line)) {
        throw invalidScutilError();
      }
      seenRoot = true;
      depth = 1;
      continue;
    }

    if (rootClosed) {
      throw invalidScutilError();
    }

    if (line === '}') {
      if (inTopExceptions && depth === 2) {
        inTopExceptions = false;
      }
      depth -= 1;
      if (depth < 0) throw invalidScutilError();
      if (depth === 0) rootClosed = true;
      continue;
    }

    if (inTopExceptions && depth === 2) {
      const item = /^\d+\s*:\s*(.+?)\s*$/.exec(line);
      if (!item || !item[1]) throw invalidScutilError('读取 macOS 系统代理例外列表失败。');
      exceptions.push(item[1]);
      continue;
    }

    // Nested dictionary or array opening line.
    if (/\{\s*$/.test(line)) {
      if (depth === 1) {
        const containerKv = /^([A-Za-z0-9_]+)\s*:\s*<(?:dictionary|array)>\s*\{$/.exec(line);
        if (!containerKv) throw invalidScutilError();
        const key = containerKv[1];
        if (seenTopKeys.has(key)) throw invalidScutilError('读取 macOS 系统代理配置失败（存在重复字段）。');
        seenTopKeys.add(key);
        // Known scalar proxy flags/hosts/ports must NEVER be nested containers.
        if (SCUTIL_SCALAR_KEYS.has(key)) throw invalidScutilError();
        if (key === 'ExceptionsList') {
          if (!/^ExceptionsList\s*:\s*<array>\s*\{$/.test(line)) throw invalidScutilError();
          inTopExceptions = true;
        }
      }
      depth += 1;
      continue;
    }

    // Only capture top-level scalars (depth === 1); reject malformed or duplicate top-level lines.
    if (depth === 1) {
      const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*?)\s*$/.exec(line);
      if (!kv) throw invalidScutilError();
      const [, key, val] = kv;
      if (seenTopKeys.has(key)) throw invalidScutilError('读取 macOS 系统代理配置失败（存在重复字段）。');
      seenTopKeys.add(key);
      scalars[key] = val;
    }
  }

  if (!seenRoot || !rootClosed || depth !== 0 || inTopExceptions) {
    throw invalidScutilError('读取 macOS 系统代理配置失败（输出不完整）。');
  }

  const readEndpoint = (enableKey, hostKey, portKey, scheme, sourceName) => {
    const enabled = parseScutilBoolFlag(scalars, enableKey);
    if (!enabled.value) return null;
    const host = (scalars[hostKey] || '').trim();
    const portNum = Number(scalars[portKey]);
    if (!host || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || /[\x00-\x1f\x7f\s@/]/.test(host)) {
      return { invalid: true, source: sourceName };
    }
    const formattedHost = isIP(host) === 6 ? `[${host}]` : host;
    return {
      invalid: false,
      url: `${scheme}://${formattedHost}:${portNum}`,
      source: sourceName
    };
  };

  return {
    http: readEndpoint('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http', 'macOS 系统 HTTP 代理'),
    // macOS HTTPSProxy is the proxy endpoint for HTTPS traffic (normally HTTP CONNECT over http://).
    https: readEndpoint('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http', 'macOS 系统 HTTPS 代理'),
    socks: readEndpoint('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5h', 'macOS 系统 SOCKS 代理'),
    exceptions,
    excludeSimpleHostnames: parseScutilBoolFlag(scalars, 'ExcludeSimpleHostnames').value,
    pacEnabled: parseScutilBoolFlag(scalars, 'ProxyAutoConfigEnable').value,
    autoDiscoveryEnabled: parseScutilBoolFlag(scalars, 'ProxyAutoDiscoveryEnable').value
  };
}

function defaultReadScutil() {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/sbin/scutil',
      ['--proxy'],
      {
        encoding: 'utf8',
        timeout: DEFAULT_SCUTIL_TIMEOUT_MS,
        maxBuffer: DEFAULT_SCUTIL_MAX_BUFFER,
        env: { PATH: '/usr/sbin:/usr/bin:/bin', LANG: 'C' }
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      }
    );
  });
}

function abortErrFromSignal(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

export function createSystemProxyCache({
  ttlMs = 30000,
  platform = process.platform,
  readScutil = defaultReadScutil,
  now = () => Date.now()
} = {}) {
  let cached = null;
  let expiresAt = 0;
  let inflight = null;

  return {
    async get(signal) {
      if (platform !== 'darwin') return null;
      // Check pre-aborted signal BEFORE creating any shared inflight task to avoid unhandled rejections.
      if (signal?.aborted) {
        throw abortErrFromSignal(signal);
      }
      const t = now();
      if (cached && t < expiresAt) return cached;

      if (!inflight) {
        // Shared read runs independently of any single caller's AbortSignal so one caller aborting
        // never kills scutil for concurrent callers.
        const shared = Promise.resolve()
          .then(() => readScutil())
          .then(out => {
            const parsed = parseScutilProxyOutput(out);
            cached = parsed;
            expiresAt = now() + ttlMs;
            return parsed;
          })
          .finally(() => {
            if (inflight === shared) inflight = null;
          });
        // Prevent unhandledRejection if all callers abort before shared settles.
        shared.catch(() => {});
        inflight = shared;
      }

      if (!signal) return inflight;
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortErrFromSignal(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        inflight.then(
          val => { signal.removeEventListener('abort', onAbort); resolve(val); },
          err => { signal.removeEventListener('abort', onAbort); reject(err); }
        );
      });
    },
    clear() {
      cached = null;
      expiresAt = 0;
    }
  };
}

function pickEnvVar(env, lower, upper) {
  if (!env || typeof env !== 'object') return null;
  const lo = typeof env[lower] === 'string' ? env[lower].trim() : '';
  if (lo) return { key: lower, value: lo };
  const hi = typeof env[upper] === 'string' ? env[upper].trim() : '';
  if (hi) return { key: upper, value: hi };
  return null;
}

export async function resolveProxyForUrl(targetUrl, {
  env = process.env,
  platform = process.platform,
  systemProxyCache = null,
  signal
} = {}) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);

  // 1. Mandatory loopback bypass (independent of NO_PROXY).
  if (isLoopbackHostname(url.hostname)) {
    return { mode: 'direct', reason: 'loopback' };
  }

  // 2. Environment NO_PROXY / no_proxy.
  const noProxy = pickEnvVar(env, 'no_proxy', 'NO_PROXY');
  if (noProxy && matchesProxyBypass(url, noProxy.value)) {
    return { mode: 'direct', reason: 'no-proxy' };
  }

  // 3. Protocol-specific environment proxy, then ALL_PROXY.
  const isHttps = url.protocol === 'https:';
  const protoProxy = isHttps
    ? pickEnvVar(env, 'https_proxy', 'HTTPS_PROXY')
    : pickEnvVar(env, 'http_proxy', 'HTTP_PROXY');
  const allProxy = pickEnvVar(env, 'all_proxy', 'ALL_PROXY');
  const chosenEnv = protoProxy || allProxy;
  if (chosenEnv) {
    const proxy = parseProxyUrl(chosenEnv.value, { source: chosenEnv.key });
    return {
      mode: 'proxy',
      proxy,
      proxySource: chosenEnv.key,
      route: proxy.protocol === 'https:' ? 'https-proxy' : 'http-proxy'
    };
  }

  const httpProxyOnly = isHttps && Boolean(pickEnvVar(env, 'http_proxy', 'HTTP_PROXY'));

  // 4. macOS manual system proxy (only when no env proxy matched).
  if (platform === 'darwin') {
    const cache = systemProxyCache || createSystemProxyCache({ ttlMs: 0, platform });
    let sys = null;
    try {
      sys = await cache.get(signal);
    } catch (err) {
      if (err instanceof NetworkError) throw err;
      if (signal?.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError' || err?.killed) {
        throw new NetworkError({
          code: 'timeout',
          stage: 'proxy-discovery',
          targetHost: url.hostname,
          proxySource: 'macOS 系统代理',
          causeCode: 'ETIMEDOUT'
        });
      }
      throw new NetworkError({
        code: 'proxy-invalid',
        stage: 'proxy-discovery',
        targetHost: url.hostname,
        proxySource: 'macOS 系统代理',
        summary: '读取 macOS 系统代理配置失败。',
        hint: '请手动设置 HTTPS_PROXY 环境变量后重试。'
      });
    }

    if (sys) {
      const host = normalizeHostname(url.hostname);
      const excludedBySimple = sys.excludeSimpleHostnames && !host.includes('.') && !isIP(host);
      if (excludedBySimple || (sys.exceptions.length > 0 && matchesProxyBypass(url, sys.exceptions))) {
        return { mode: 'direct', reason: 'system-exception', httpProxyOnly };
      }

      const candidate = isHttps ? (sys.https || sys.socks) : (sys.http || sys.socks);
      if (candidate) {
        if (candidate.invalid) {
          throw new NetworkError({
            code: 'proxy-invalid',
            stage: 'proxy-config',
            targetHost: url.hostname,
            proxySource: candidate.source
          });
        }
        const proxy = parseProxyUrl(candidate.url, { source: candidate.source });
        return {
          mode: 'proxy',
          proxy,
          proxySource: candidate.source,
          route: proxy.protocol === 'https:' ? 'https-proxy' : 'http-proxy'
        };
      }

      if (sys.pacEnabled || sys.autoDiscoveryEnabled) {
        throw new NetworkError({
          code: 'proxy-unsupported',
          stage: 'proxy-config',
          targetHost: url.hostname,
          proxySource: 'macOS 系统自动代理',
          protocolHint: 'pac'
        });
      }
    }
  }

  return { mode: 'direct', reason: 'no-proxy-configured', httpProxyOnly };
}
