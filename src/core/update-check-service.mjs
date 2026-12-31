// UI-only static release-manifest update check service (zero GitHub API rate limits).
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { classifyNetworkError, isNetworkError, toSafeNetworkPayload } from '../shared/network-error.mjs';
import { createNetworkFetch } from '../shared/network-transport.mjs';
import { redactManifestAssets } from '../shared/redact.mjs';
import { createSystemProxyCache } from '../shared/proxy-policy.mjs';
import {
  DEFAULT_RELEASE_REPO,
  PLUGIN_VERSION,
  RELEASE_EPOCH,
  getDataPaths
} from '../shared/constants.mjs';
import {
  ALLOWED_RELEASE_HOSTS,
  ALLOWED_MANIFEST_PLATFORMS,
  MAX_ARCHIVE,
  compareReleaseVersion,
  releaseVersion
} from '../cli/release-verifier.mjs';

export const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MANUAL_CHECK_COOLDOWN_MS = 60 * 1000;
export const MAX_MANIFEST_BYTES = 65_536;
export const MAX_REDIRECT_HOPS = 5;
export const UPDATE_FETCH_TIMEOUT_MS = 15_000;

const AUTO_FAILURE_BACKOFF_MS = 60_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const STRIPPED_HEADERS = Object.freeze(['authorization', 'cookie', 'proxy-authorization', 'host']);
const SAFE_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

function isLoopbackHost(url) {
  return LOOPBACK_HOSTS.has(url.hostname);
}

function assertSafeReleaseUrl(url, localOrigin) {
  const isLocal = Boolean(localOrigin)
    && isLoopbackHost(url)
    && url.origin === localOrigin
    && (url.protocol === 'http:' || url.protocol === 'https:');
  if (url.username || url.password) {
    throw Object.assign(new Error('Unsafe release URL credentials'), { code: 'unsafe-url' });
  }
  if (!isLocal) {
    if (url.protocol !== 'https:' || url.port || !ALLOWED_RELEASE_HOSTS.includes(url.hostname)) {
      throw Object.assign(new Error(`Disallowed release host or scheme: ${url.origin}`), { code: 'unsafe-redirect' });
    }
  }
}

export function sanitizeExternalHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function resolveManifestUrl({ repo, baseUrl, env = process.env } = {}) {
  const configuredBase = typeof baseUrl === 'string' && baseUrl.trim()
    ? baseUrl.trim()
    : (typeof env?.TENSA_RELEASE_BASE_URL === 'string' ? env.TENSA_RELEASE_BASE_URL.trim() : '');
  if (configuredBase) {
    const trimmed = configuredBase.replace(/\/+$/, '');
    return trimmed.endsWith('/release-manifest.json') ? trimmed : `${trimmed}/release-manifest.json`;
  }
  const rawRepo = typeof repo === 'string' && repo.trim()
    ? repo.trim()
    : (typeof env?.TENSA_RELEASE_REPO === 'string' && env.TENSA_RELEASE_REPO.trim()
      ? env.TENSA_RELEASE_REPO.trim()
      : DEFAULT_RELEASE_REPO);
  const safeRepo = SAFE_REPO_RE.test(rawRepo) ? rawRepo : DEFAULT_RELEASE_REPO;
  return `https://github.com/${safeRepo}/releases/latest/download/release-manifest.json`;
}

function resolveDefaultReleasePageUrl({ repo, version, env = process.env } = {}) {
  const rawRepo = typeof repo === 'string' && repo.trim()
    ? repo.trim()
    : (typeof env?.TENSA_RELEASE_REPO === 'string' && env.TENSA_RELEASE_REPO.trim()
      ? env.TENSA_RELEASE_REPO.trim()
      : DEFAULT_RELEASE_REPO);
  const safeRepo = SAFE_REPO_RE.test(rawRepo) ? rawRepo : DEFAULT_RELEASE_REPO;
  return `https://github.com/${safeRepo}/releases/tag/v${version}`;
}

export function compareReleaseTuples(a, b) {
  return compareReleaseVersion(a, b);
}

export function validateUpdateManifest(obj, { localOrigin, repo, env } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw Object.assign(new Error('Invalid manifest payload'), { code: 'invalid-manifest' });
  }
  if (obj.schemaVersion !== 1) {
    throw Object.assign(new Error('Unsupported manifest schemaVersion'), { code: 'invalid-manifest' });
  }
  if (!Number.isSafeInteger(obj.epoch) || obj.epoch <= 0) {
    throw Object.assign(new Error('Invalid manifest epoch'), { code: 'invalid-manifest' });
  }
  let version;
  try { version = releaseVersion(obj.version); }
  catch { throw Object.assign(new Error('Invalid manifest version'), { code: 'invalid-manifest' }); }
  if (typeof obj.buildId !== 'string' || !/^[a-f0-9]{8,}$/i.test(obj.buildId.trim())) {
    throw Object.assign(new Error('Invalid manifest buildId'), { code: 'invalid-manifest' });
  }
  if (!obj.assets || typeof obj.assets !== 'object' || Array.isArray(obj.assets)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(obj.assets))) {
    throw Object.assign(new Error('Invalid manifest assets'), { code: 'invalid-manifest' });
  }
  const assetEntries = Object.entries(obj.assets);
  if (assetEntries.length === 0) {
    throw Object.assign(new Error('Empty manifest assets'), { code: 'invalid-manifest' });
  }
  // UI metadata can be partial. Check every URL, including optional Windows downloads.
  const cleanAssets = {};
  let origin;
  for (const [platform, asset] of assetEntries) {
    if (!Object.hasOwn(ALLOWED_MANIFEST_PLATFORMS, platform) || !asset || typeof asset !== 'object' || Array.isArray(asset)) {
      throw Object.assign(new Error(`Invalid asset entry: ${platform}`), { code: 'invalid-manifest' });
    }
    const stem = `tensa-v${version}-${platform}`;
    if (!ALLOWED_MANIFEST_PLATFORMS[platform].some(ext => asset.file === stem + ext) ||
        typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(asset.sha256) ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_ARCHIVE) {
      throw Object.assign(new Error(`Invalid release asset: ${platform}`), { code: 'invalid-manifest' });
    }
    if (typeof asset.url !== 'string' || !asset.url.trim()) {
      throw Object.assign(new Error(`Missing asset url: ${platform}`), { code: 'invalid-manifest' });
    }
    const assetUrl = URL.parse(asset.url.trim());
    if (!assetUrl || assetUrl.pathname.split('/').at(-1) !== asset.file)
      throw Object.assign(new Error('Asset URL mismatch'), { code: 'invalid-manifest' });
    assertSafeReleaseUrl(assetUrl, localOrigin);
    origin ??= assetUrl.origin;
    if (assetUrl.origin !== origin) {
      throw Object.assign(new Error('Release asset origin mismatch'), { code: 'invalid-manifest' });
    }
    cleanAssets[platform] = {
      file: asset.file, url: assetUrl.href, sha256: asset.sha256, size: asset.size
    };
  }
  const tag = `v${version}`;
  if (obj.tag !== undefined && obj.tag !== tag)
    throw Object.assign(new Error('Invalid manifest tag'), { code: 'invalid-manifest' });
  const releaseUrl = sanitizeExternalHttpsUrl(obj.releaseUrl || obj.htmlUrl || obj.notesUrl)
    || resolveDefaultReleasePageUrl({ repo, version, env });
  return {
    schemaVersion: 1,
    epoch: obj.epoch,
    version,
    tag,
    buildId: obj.buildId.trim(),
    ...(typeof obj.publishedAt === 'string' && obj.publishedAt.trim() ? { publishedAt: obj.publishedAt.trim() } : {}),
    releaseUrl,
    assets: cleanAssets
  };
}

async function readBoundedBytes(response, maxBytes) {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error('Manifest exceeds 64 KiB limit'), { code: 'size-limit' });
  }
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw Object.assign(new Error('Manifest exceeds 64 KiB limit'), { code: 'size-limit' });
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof response.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw Object.assign(new Error('Manifest exceeds 64 KiB limit'), { code: 'size-limit' });
    }
    return buf;
  }
  if (typeof response.text === 'function') {
    const buf = Buffer.from(await response.text(), 'utf8');
    if (buf.length > maxBytes) {
      throw Object.assign(new Error('Manifest exceeds 64 KiB limit'), { code: 'size-limit' });
    }
    return buf;
  }
  return Buffer.alloc(0);
}

export async function fetchManifestSafely(url, {
  headers = {},
  fetchImpl,
  allowLoopback = false,
  maxBytes = MAX_MANIFEST_BYTES,
  maxRedirects = MAX_REDIRECT_HOPS,
  timeoutMs = UPDATE_FETCH_TIMEOUT_MS,
  env = process.env,
  systemProxyCache = null
} = {}) {
  fetchImpl ??= createNetworkFetch({ env, resource: 'manifest', systemProxyCache });
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('fetch is unavailable'), { code: 'fetch-unavailable' });
  }
  let next = new URL(url);
  let localOrigin;
  if (allowLoopback && isLoopbackHost(next)) {
    localOrigin = next.origin;
  } else if (isLoopbackHost(next) && env?.TENSA_RELEASE_BASE_URL) {
    try {
      const envOrigin = new URL(env.TENSA_RELEASE_BASE_URL).origin;
      if (envOrigin === next.origin) localOrigin = envOrigin;
    } catch {}
  }

  const cleanHeaders = new Headers(headers);
  for (const key of STRIPPED_HEADERS) cleanHeaders.delete(key);
  if (!cleanHeaders.has('accept')) cleanHeaders.set('accept', 'application/json');

  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; ; hop++) {
    assertSafeReleaseUrl(next, localOrigin);
    const hopHeaders = new Headers(cleanHeaders);
    for (const key of STRIPPED_HEADERS) hopHeaders.delete(key);

    const response = await fetchImpl(next.href, {
      method: 'GET',
      redirect: 'manual',
      headers: hopHeaders,
      credentials: 'omit',
      signal
    });
    const status = Number(response?.status || 0);
    const receivedHeaders = response?.headers || new Headers();

    if (status === 304) {
      await response?.body?.cancel?.().catch(() => {});
      return { status: 304, headers: receivedHeaders, bytes: Buffer.alloc(0), localOrigin };
    }
    if ([301, 302, 303, 307, 308].includes(status)) {
      await response?.body?.cancel?.().catch(() => {});
      const location = receivedHeaders.get('location');
      if (!location) {
        throw Object.assign(new Error(`Redirect ${status} missing Location header`), { code: 'invalid-redirect', status });
      }
      if (hop >= maxRedirects) {
        throw Object.assign(new Error('Too many redirects'), { code: 'too-many-redirects', status });
      }
      next = new URL(location, next);
      continue;
    }
    if (status !== 200) {
      await response?.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`Release manifest HTTP ${status}`), { code: `http-${status}`, status });
    }
    const bytes = await readBoundedBytes(response, maxBytes);
    return { status: 200, headers: receivedHeaders, bytes, localOrigin };
  }
}

function defaultCache() {
  return {
    etag: '',
    checkedAt: 0,
    lastManualCheckAt: 0,
    latest: null,
    dismissedVersion: '',
    autoCheckDaily: true
  };
}

function readCacheFile(filePath) {
  if (!filePath) return defaultCache();
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultCache();
    return {
      etag: typeof parsed.etag === 'string' ? parsed.etag : '',
      checkedAt: Number.isFinite(parsed.checkedAt) && parsed.checkedAt > 0 ? parsed.checkedAt : 0,
      lastManualCheckAt: Number.isFinite(parsed.lastManualCheckAt) && parsed.lastManualCheckAt > 0 ? parsed.lastManualCheckAt : 0,
      latest: parsed.latest && typeof parsed.latest === 'object' ? redactManifestAssets(parsed.latest) : null,
      dismissedVersion: typeof parsed.dismissedVersion === 'string' ? parsed.dismissedVersion : '',
      autoCheckDaily: parsed.autoCheckDaily !== false
    };
  } catch {
    return defaultCache();
  }
}

function writeCacheFile(filePath, data) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    try {
      renameSync(tmp, filePath);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
  } catch {}
}

export function readUpgradeActivityGate({ orchestrator = null, macAgentController = null } = {}) {
  const orchActive = typeof orchestrator?.activeRunCount === 'function'
    ? Number(orchestrator.activeRunCount() || 0)
    : Number(orchestrator?.activeRuns?.size || 0);
  const unconfirmed = Number(orchestrator?.unconfirmedRunsMeta?.size || 0);
  const macSnap = typeof macAgentController?.snapshot === 'function'
    ? macAgentController.snapshot()
    : null;
  const macActive = Number(macSnap?.activeRuns || 0);
  const macReady = macSnap?.upgradeReady !== false;

  const activeRuns = Math.max(
    Number.isFinite(orchActive) && orchActive > 0 ? orchActive : 0,
    Number.isFinite(macActive) && macActive > 0 ? macActive : 0
  );
  const hasUnconfirmed = Number.isFinite(unconfirmed) && unconfirmed > 0;
  const upgradeReady = activeRuns === 0 && !hasUnconfirmed && macReady;
  let busyReason = '';
  if (activeRuns > 0) busyReason = 'active-runs';
  else if (hasUnconfirmed) busyReason = 'unconfirmed-runs';
  else if (!macReady) busyReason = 'mac-agent-host-busy';
  return { activeRuns, upgradeReady, busyReason };
}

export class UpdateCheckService {
  constructor(options = {}) {
    this.paths = options.paths || getDataPaths();
    this.cachePath = options.cachePath || this.paths?.updateCacheJson || '';
    this.orchestrator = options.orchestrator || null;
    this.macAgentController = options.macAgentController || null;
    this.fetchImpl = options.fetchImpl ?? null;
    this.systemProxyCache = options.systemProxyCache || createSystemProxyCache({ ttlMs: 30000 });
    this.repo = options.repo || '';
    this.baseUrl = options.baseUrl || '';
    this.allowLoopback = options.allowLoopback === true;
    this.env = options.env || process.env;
    this.currentVersion = options.currentVersion || PLUGIN_VERSION;
    this.currentEpoch = Number.isSafeInteger(options.currentEpoch) ? options.currentEpoch : RELEASE_EPOCH;
    this.cacheTtlMs = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs > 0 ? options.cacheTtlMs : UPDATE_CACHE_TTL_MS;
    this.cooldownMs = Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0 ? options.cooldownMs : MANUAL_CHECK_COOLDOWN_MS;
    this._cache = readCacheFile(this.cachePath);
    this._generation = 0;
    this._pending = null;
    this._retryAt = 0;
  }

  _hasUpdate(latest) {
    if (!latest || typeof latest.version !== 'string') return false;
    try {
      return compareReleaseTuples(
        { epoch: latest.epoch, version: latest.version },
        { epoch: this.currentEpoch, version: this.currentVersion }
      ) > 0;
    } catch {
      return false;
    }
  }

  _buildPayload(extra = {}) {
    const gate = readUpgradeActivityGate({
      orchestrator: this.orchestrator,
      macAgentController: this.macAgentController
    });
    const latest = this._cache.latest || null;
    return {
      ok: true,
      offline: false,
      cached: false,
      throttled: false,
      retryAfterMs: 0,
      notModified: false,
      currentVersion: this.currentVersion,
      currentEpoch: this.currentEpoch,
      hasUpdate: this._hasUpdate(latest),
      latest,
      checkedAt: this._cache.checkedAt || null,
      etag: this._cache.etag || '',
      dismissedVersion: this._cache.dismissedVersion || '',
      autoCheckDaily: this._cache.autoCheckDaily !== false,
      ...gate,
      ...extra
    };
  }

  _persist() {
    writeCacheFile(this.cachePath, this._cache);
  }

  _applyPreferences(params = {}) {
    let changed = false;
    const dismissTarget = typeof params.dismissVersion === 'string'
      ? params.dismissVersion
      : (typeof params.dismissedVersion === 'string' ? params.dismissedVersion : undefined);
    if (dismissTarget !== undefined) {
      const normalized = dismissTarget.trim().slice(0, 64);
      if (normalized !== this._cache.dismissedVersion) {
        this._cache.dismissedVersion = normalized;
        changed = true;
      }
    }
    if (typeof params.autoCheckDaily === 'boolean' && params.autoCheckDaily !== this._cache.autoCheckDaily) {
      this._cache.autoCheckDaily = params.autoCheckDaily;
      changed = true;
    }
    if (changed) this._persist();
  }

  isCacheFresh(now = Date.now()) {
    return this._cache.checkedAt > 0 && (now - this._cache.checkedAt) < this.cacheTtlMs;
  }

  async getStatus(params = {}) {
    const now = Number.isFinite(params?.now) ? params.now : Date.now();
    this._applyPreferences(params);
    if (params?.autoCheck === true && this._cache.autoCheckDaily !== false && !this.isCacheFresh(now)) {
      return this.check({ now, manual: false });
    }
    return this._buildPayload({ cached: this._cache.checkedAt > 0 });
  }

  async check(params = {}) {
    const now = Number.isFinite(params?.now) ? params.now : Date.now();
    const manual = params?.manual !== false;
    const force = params?.force === true;
    this._applyPreferences(params);

    // A manual check can supersede an automatic one. All other callers share the active request.
    if (this._pending && (!manual || this._pending.manual)) return this._pending.promise;

    if (manual && !force && this.cooldownMs > 0 && this._cache.lastManualCheckAt > 0) {
      const elapsed = now - this._cache.lastManualCheckAt;
      if (elapsed >= 0 && elapsed < this.cooldownMs) {
        return this._buildPayload({
          cached: true,
          throttled: true,
          retryAfterMs: this.cooldownMs - elapsed
        });
      }
    }

    if (!manual && !force && this.isCacheFresh(now)) {
      return this._buildPayload({ cached: true });
    }

    if (!manual && !force && now < this._retryAt) {
      return this._buildPayload({
        ok: false, offline: true, cached: Boolean(this._cache.latest),
        throttled: true, retryAfterMs: this._retryAt - now
      });
    }

    const generation = ++this._generation;
    const promise = this._checkManifest({ now, manual, generation }).finally(() => {
      if (generation === this._generation) this._pending = null;
    });
    this._pending = { manual, promise };
    return promise;
  }

  async _checkManifest({ now, manual, generation }) {
    const url = resolveManifestUrl({ repo: this.repo, baseUrl: this.baseUrl, env: this.env });
    const headers = {};
    if (this._cache.latest && this._cache.etag) headers['if-none-match'] = this._cache.etag;

    if (manual) {
      this._cache.lastManualCheckAt = now;
    }

    let fetching = true;
    try {
      const res = await fetchManifestSafely(url, {
        headers,
        fetchImpl: this.fetchImpl,
        systemProxyCache: this.systemProxyCache,
        allowLoopback: this.allowLoopback,
        env: this.env
      });
      fetching = false;
      if (generation !== this._generation) return this._buildPayload({ cached: Boolean(this._cache.latest) });

      if (res.status === 304) {
        if (!this._cache.latest || !headers['if-none-match']) {
          throw Object.assign(new Error('Unexpected HTTP 304'), { code: 'unexpected-304', status: 304 });
        }
        this._retryAt = 0;
        this._cache.checkedAt = now;
        const nextEtag = res.headers?.get?.('etag');
        if (nextEtag) this._cache.etag = nextEtag;
        this._persist();
        return this._buildPayload({ cached: true, notModified: true });
      }

      let parsed;
      try { parsed = JSON.parse(res.bytes.toString('utf8')); }
      catch { throw Object.assign(new Error('Manifest is not JSON'), { code: 'invalid-manifest' }); }
      const latest = validateUpdateManifest(parsed, {
        localOrigin: res.localOrigin,
        repo: this.repo,
        env: this.env
      });
      this._retryAt = 0;
      this._cache.latest = redactManifestAssets(latest);
      this._cache.checkedAt = now;
      const nextEtag = res.headers?.get?.('etag');
      this._cache.etag = nextEtag || '';
      this._persist();
      return this._buildPayload({ cached: false, notModified: false });
    } catch (err) {
      if (generation !== this._generation) return this._buildPayload({ cached: Boolean(this._cache.latest) });
      this._retryAt = now + AUTO_FAILURE_BACKOFF_MS;
      if (manual) this._persist();
      const localFailure = ['unsafe-url', 'unsafe-redirect', 'size-limit', 'invalid-redirect',
        'too-many-redirects', 'ERR_INVALID_URL', 'fetch-unavailable', 'http-error', 'unexpected-304', 'invalid-manifest'].includes(err?.code);
      const network = fetching && (isNetworkError(err) || (!localFailure && !err?.status))
        ? toSafeNetworkPayload(classifyNetworkError(err, { resource: 'manifest' })) : null;
      const safeErrorCode = localFailure ? err.code
        : (network?.code || 'network-error');
      return this._buildPayload({
        ok: false,
        offline: true,
        ...(network ? { network } : {}),
        cached: this._cache.checkedAt > 0,
        errorCode: safeErrorCode,
        ...(Number.isFinite(err?.status) && err.status > 0 ? { status: err.status } : {})
      });
    }
  }
}
