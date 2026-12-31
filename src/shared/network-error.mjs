const MAX_CAUSE_DEPTH = 8;
const MAX_CAUSE_NODES = 24;
const NETWORK_ERROR_BRAND = Symbol('tensa.networkError');

const ALLOWED_PROTOCOL_HINTS = new Set(['SOCKS5', 'SOCKS5h', 'SOCKS', 'pac']);

const TLS_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA'
]);

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR'
]);

const DNS_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_FAIL'
]);

const RESET_ERROR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE'
]);

const CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ENETDOWN'
]);

const EXTRA_KNOWN_CAUSE_CODES = new Set([
  'ECONNABORTED',
  'EACCES',
  'EPERM',
  'ERR_INVALID_CHAR',
  'ERR_HTTP_INVALID_HEADER_VALUE',
  'ERR_TLS_FAILED',
  'HPE_INVALID_CONSTANT',
  'HPE_INVALID_STATUS',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
  'UND_ERR_ABORTED'
]);

const RESOURCE_LABELS = Object.freeze({
  manifest: '发布清单',
  checksums: '校验文件',
  tarball: '安装包',
  pricing: '模型价目表'
});

function sanitizeToken(value, maxLen = 128) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeHost(value) {
  const host = sanitizeToken(value, 253);
  if (!host || /[@/\s?#\\]/.test(host)) return '';
  return host;
}

function sanitizeCode(value) {
  const code = sanitizeToken(value, 64);
  if (!code || !/^[A-Za-z0-9._-]+$/.test(code)) return '';
  return code;
}

export function isTlsErrorCode(code) {
  const c = sanitizeCode(code);
  if (!c) return false;
  return (
    TLS_ERROR_CODES.has(c) ||
    c.startsWith('CERT_') ||
    c.startsWith('ERR_TLS_') ||
    c.startsWith('ERR_SSL_') ||
    c.startsWith('UNABLE_TO_VERIFY_') ||
    c.startsWith('DEPTH_ZERO_')
  );
}

function normalizePublicCauseCode(code) {
  const c = sanitizeCode(code);
  if (!c) return '';
  if (
    TLS_ERROR_CODES.has(c) ||
    TIMEOUT_ERROR_CODES.has(c) ||
    DNS_ERROR_CODES.has(c) ||
    RESET_ERROR_CODES.has(c) ||
    CONNECT_ERROR_CODES.has(c) ||
    EXTRA_KNOWN_CAUSE_CODES.has(c)
  ) {
    return c;
  }
  if (isTlsErrorCode(c)) return 'ERR_TLS_FAILED';
  return '';
}

function resourceLabel(resource) {
  return RESOURCE_LABELS[resource] || '远端资源';
}

function extractUnderlyingSignals(err) {
  const seen = new Set();
  const queue = [{ node: err, depth: 0 }];
  let visited = 0;
  let causeCode = '';
  let timeout = false;
  let tls = false;

  while (queue.length > 0 && visited < MAX_CAUSE_NODES) {
    const { node, depth } = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node) || depth > MAX_CAUSE_DEPTH) continue;
    seen.add(node);
    visited += 1;

    const name = typeof node.name === 'string' ? node.name : '';
    const rawCode = sanitizeCode(node.code);
    const publicCode = normalizePublicCauseCode(rawCode);
    if (name === 'TimeoutError') {
      timeout = true;
      if (!causeCode) causeCode = 'ETIMEDOUT';
    } else if (name === 'AbortError' && !causeCode) {
      timeout = true;
      causeCode = 'ABORT_ERR';
    }
    if (publicCode) {
      if (isTlsErrorCode(rawCode)) {
        tls = true;
        causeCode = publicCode;
      } else if (TIMEOUT_ERROR_CODES.has(publicCode)) {
        timeout = true;
        if (!causeCode) causeCode = publicCode;
      } else if (!causeCode) {
        causeCode = publicCode;
      }
    }

    if (node.cause && typeof node.cause === 'object') {
      queue.push({ node: node.cause, depth: depth + 1 });
    }
    if (Array.isArray(node.errors)) {
      for (const child of node.errors) {
        if (child && typeof child === 'object') {
          queue.push({ node: child, depth: depth + 1 });
        }
      }
    }
  }

  return { causeCode, timeout, tls };
}

function buildCopy({ code, targetHost, resource, proxySource, status, httpProxyOnly, protocolHint }) {
  const hostText = targetHost || '目标服务器';
  const resText = resourceLabel(resource);
  const sourceText = proxySource ? `${proxySource} 指定的代理` : '代理服务器';

  switch (code) {
    case 'proxy-invalid':
      return {
        summary: `${proxySource || '代理'} 配置无效，已停止连接。`,
        hint: `请检查 ${proxySource || 'HTTPS_PROXY'} 的协议、地址和端口格式（例如 http://127.0.0.1:7897）。`
      };
    case 'proxy-unsupported':
      if (protocolHint === 'pac') {
        return {
          summary: '当前系统仅启用了自动代理配置（PAC/WPAD），Tensa 暂不解析 PAC 脚本。',
          hint: '请设置 HTTPS_PROXY 或 ALL_PROXY 环境变量指向本地 HTTP/混合代理端口后重试。'
        };
      }
      return {
        summary: `当前配置使用 ${protocolHint || 'SOCKS'} 代理，暂不支持该协议（未尝试直连）。`,
        hint: '请改用代理客户端提供的 HTTP 或混合代理端口（例如设置 HTTPS_PROXY=http://127.0.0.1:<端口>）。'
      };
    case 'proxy-connect-failed':
      return {
        summary: `无法连接 ${sourceText}。`,
        hint: '请确认代理客户端已经启动，且代理端口与地址配置正确。'
      };
    case 'proxy-dns-failed':
      return {
        summary: `无法解析 ${sourceText} 的主机地址。`,
        hint: '请检查代理配置中的主机名拼写与本机 DNS 设置。'
      };
    case 'proxy-auth-required':
      return {
        summary: `代理要求身份验证（HTTP ${status || 407}）。`,
        hint: '请检查代理用户名和密码，或切换到无需认证的本地代理端口。'
      };
    case 'proxy-rejected':
      return {
        summary: `代理拒绝转发到 ${hostText}（HTTP ${status || 403}）。`,
        hint: '请检查代理分流规则、节点状态或代理访问限制。'
      };
    case 'proxy-tls-failed':
      return {
        summary: `与 ${sourceText} 建立 TLS 连接失败。`,
        hint: '请检查 HTTPS 代理证书信任配置，或改用本地 http:// 代理地址。'
      };
    case 'tls-failed':
      return {
        summary: `${hostText} 的 TLS 证书验证失败。`,
        hint: '请检查系统时间、代理 HTTPS 解密设置及本机受信任证书。'
      };
    case 'dns-failed':
      return {
        summary: `无法解析 ${hostText} 的域名。`,
        hint: httpProxyOnly
          ? '检测到仅设置了 HTTP_PROXY，GitHub/远端接口使用 HTTPS，请同时设置 HTTPS_PROXY 或 ALL_PROXY。'
          : '请检查网络连接、DNS 或配置 HTTPS_PROXY 后重试。'
      };
    case 'connect-failed':
      return {
        summary: `下载${resText}失败，无法直接连接 ${hostText}。`,
        hint: httpProxyOnly
          ? '检测到仅设置了 HTTP_PROXY，目标地址使用 HTTPS，请同时设置 HTTPS_PROXY 或 ALL_PROXY。'
          : '请检查网络连接，或设置 HTTPS_PROXY 后重试。'
      };
    case 'timeout':
      return {
        summary: `下载${resText}超时。`,
        hint: proxySource
          ? '请检查代理客户端节点连通性与网络延迟后重试。'
          : (httpProxyOnly
            ? '检测到仅设置了 HTTP_PROXY，目标地址使用 HTTPS，请同时设置 HTTPS_PROXY 或 ALL_PROXY。'
            : '请检查网络状态或设置 HTTPS_PROXY 后重试。')
      };
    case 'connection-reset':
      return {
        summary: `下载${resText}时连接被中断。`,
        hint: proxySource
          ? '请检查代理节点稳定性后重试。'
          : '请检查网络连接或配置 HTTPS_PROXY 后重试。'
      };
    case 'unsafe-redirect':
      return {
        summary: `${resText}重定向到未经允许的地址，已停止下载。`,
        hint: '请确认发布仓库配置未被篡改，仅允许官方 GitHub 发布域名。'
      };
    case 'size-limit':
      return {
        summary: `${resText}超过允许的大小上限，已停止下载。`,
        hint: '请确认发布源返回的内容完整且未被中间设备改写。'
      };
    default:
      return {
        summary: `下载${resText}失败（网络请求异常）。`,
        hint: httpProxyOnly
          ? '检测到仅设置了 HTTP_PROXY，目标地址使用 HTTPS，请同时设置 HTTPS_PROXY 或 ALL_PROXY。'
          : '请检查网络状态和代理配置后重试。'
      };
  }
}

export class NetworkError extends Error {
  constructor(details = {}) {
    const code = sanitizeCode(details.code) || 'network-error';
    const stage = sanitizeCode(details.stage) || '';
    const targetHost = sanitizeHost(details.targetHost);
    const resource = sanitizeCode(details.resource) || '';
    const route = sanitizeCode(details.route) || '';
    const proxySource = sanitizeToken(details.proxySource, 64);
    const rawCauseCode = sanitizeCode(details.causeCode);
    const causeCode = normalizePublicCauseCode(rawCauseCode);
    const status = Number.isSafeInteger(details.status) && details.status > 0 ? details.status : null;
    const protocolHint = ALLOWED_PROTOCOL_HINTS.has(details.protocolHint) ? details.protocolHint : '';
    const httpProxyOnly = details.httpProxyOnly === true;
    const copy = buildCopy({
      code,
      targetHost,
      resource,
      proxySource,
      status,
      httpProxyOnly,
      protocolHint
    });
    const summary = sanitizeToken(details.summary, 300) || copy.summary;
    const hint = sanitizeToken(details.hint, 300) || copy.hint;

    super(summary);
    this.name = 'NetworkError';
    this[NETWORK_ERROR_BRAND] = true;
    this.code = code;
    this.stage = stage;
    this.targetHost = targetHost;
    this.resource = resource;
    this.route = route;
    this.proxySource = proxySource;
    this.causeCode = causeCode;
    this.status = status;
    this.protocolHint = protocolHint;
    this.httpProxyOnly = httpProxyOnly;
    this.summary = summary;
    this.hint = hint;
    this.network = buildPayloadFromNetworkError(this);
  }
}

function buildPayloadFromNetworkError(net) {
  const out = { code: net.code };
  if (net.stage) out.stage = net.stage;
  if (net.resource) out.resource = net.resource;
  if (net.targetHost) out.targetHost = net.targetHost;
  if (net.route) out.route = net.route;
  if (net.proxySource) out.proxySource = net.proxySource;
  if (net.causeCode) out.causeCode = net.causeCode;
  if (Number.isSafeInteger(net.status) && net.status > 0) out.status = net.status;
  if (net.summary) out.summary = net.summary;
  if (net.hint) out.hint = net.hint;
  return out;
}

export function isNetworkError(err) {
  return Boolean(err && (err instanceof NetworkError || err[NETWORK_ERROR_BRAND] === true));
}

export function toSafeNetworkPayload(err) {
  if (!err || typeof err !== 'object') return null;
  if (isNetworkError(err)) return buildPayloadFromNetworkError(err);
  return buildPayloadFromNetworkError(classifyNetworkError(err));
}

export function classifyNetworkError(err, context = {}) {
  if (isNetworkError(err)) {
    const mergedResource = err.resource || sanitizeCode(context.resource);
    const mergedHost = err.targetHost || sanitizeHost(context.targetHost);
    const mergedRoute = err.route || sanitizeCode(context.route);
    const mergedProxySource = err.proxySource || sanitizeToken(context.proxySource, 64);
    const mergedStage = err.stage || sanitizeCode(context.stage);
    const mergedHttpOnly = err.httpProxyOnly || context.httpProxyOnly === true;
    if (
      mergedResource === err.resource &&
      mergedHost === err.targetHost &&
      mergedRoute === err.route &&
      mergedProxySource === err.proxySource &&
      mergedStage === err.stage &&
      mergedHttpOnly === err.httpProxyOnly
    ) {
      return err;
    }
    // Wording that was written for this very error stays, the generic one is made anew for the added context.
    const generic = buildCopy(err);
    return new NetworkError({
      ...(err.summary !== generic.summary && { summary: err.summary }),
      ...(err.hint !== generic.hint && { hint: err.hint }),
      code: err.code,
      stage: mergedStage,
      targetHost: mergedHost,
      resource: mergedResource,
      route: mergedRoute,
      proxySource: mergedProxySource,
      causeCode: err.causeCode,
      status: err.status,
      protocolHint: err.protocolHint,
      httpProxyOnly: mergedHttpOnly
    });
  }

  const stage = sanitizeCode(context.stage) || '';
  const targetHost = sanitizeHost(context.targetHost);
  const resource = sanitizeCode(context.resource) || '';
  const route = sanitizeCode(context.route) || '';
  const proxySource = sanitizeToken(context.proxySource, 64);
  const status = Number.isSafeInteger(context.status) && context.status > 0
    ? context.status
    : (Number.isSafeInteger(err?.status) && err.status > 0 ? err.status : null);
  const rawMessage = typeof err?.message === 'string' ? err.message : '';
  const isProxyStage = stage === 'proxy-connect' || stage === 'proxy-handshake' || stage === 'proxy-tls';

  if (/Unsafe release URL|unsafe-url/i.test(rawMessage) || err?.code === 'unsafe-url') {
    return new NetworkError({
      code: 'unsafe-redirect',
      stage: stage || 'redirect',
      targetHost,
      resource,
      route,
      proxySource
    });
  }
  if (/exceeds .*limit|size-limit/i.test(rawMessage) || err?.code === 'size-limit') {
    return new NetworkError({
      code: 'size-limit',
      stage: stage || 'body',
      targetHost,
      resource,
      route,
      proxySource
    });
  }

  const { causeCode, timeout, tls } = extractUnderlyingSignals(err);

  let code = sanitizeCode(context.fallbackCode) || 'network-error';
  if (stage === 'proxy-handshake' && status === 407) {
    code = 'proxy-auth-required';
  } else if (stage === 'proxy-handshake' && status) {
    code = 'proxy-rejected';
  } else if (timeout) {
    code = 'timeout';
  } else if (tls) {
    code = stage === 'proxy-tls' ? 'proxy-tls-failed' : 'tls-failed';
  } else if (DNS_ERROR_CODES.has(causeCode)) {
    code = isProxyStage ? 'proxy-dns-failed' : 'dns-failed';
  } else if (CONNECT_ERROR_CODES.has(causeCode)) {
    code = isProxyStage ? 'proxy-connect-failed' : 'connect-failed';
  } else if (RESET_ERROR_CODES.has(causeCode)) {
    code = 'connection-reset';
  } else if (isProxyStage) {
    code = 'proxy-connect-failed';
  }

  return new NetworkError({
    code,
    stage: stage || (route && route !== 'direct' ? 'proxy-request' : 'request'),
    targetHost,
    resource,
    route,
    proxySource,
    causeCode,
    status,
    httpProxyOnly: context.httpProxyOnly === true
  });
}

export function formatNetworkErrorBrief(err) {
  const net = isNetworkError(err) ? err : classifyNetworkError(err);
  const codeTag = net.causeCode
    ? `（${net.causeCode}）`
    : (net.status ? `（HTTP ${net.status}）` : '');
  const summary = net.summary.replace(/[。.]$/, '');
  return `${summary}${codeTag}`;
}

export function formatNetworkErrorCliLines(err, { command = '' } = {}) {
  const net = isNetworkError(err) ? err : classifyNetworkError(err);
  const lines = [`错误：${net.summary}`];
  if (net.causeCode) {
    lines.push(`原因：底层网络错误（${net.causeCode}）。`);
  } else if (net.status && (net.code === 'proxy-auth-required' || net.code === 'proxy-rejected')) {
    lines.push(`原因：代理返回 HTTP ${net.status}。`);
  }
  if (net.hint) {
    lines.push(`建议：${net.hint}`);
  }
  if (
    command === 'upgrade' &&
    !['unsafe-redirect', 'size-limit'].includes(net.code)
  ) {
    lines.push('离线升级：tensa upgrade --from <tarball> --sha256 <sha256>');
  }
  return lines;
}
