import { classifyNetworkError } from '../shared/network-error.mjs';
import { createNetworkFetch } from '../shared/network-transport.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const ALLOWED_RELEASE_HOSTS = Object.freeze([
  'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
  'objects-origin.githubusercontent.com'
]);
export const MAX_ARCHIVE = 256 * 1024 * 1024;
const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

function checkURL(url, localOrigin) {
  const local = loopback(url) && url.origin === localOrigin && ['http:', 'https:'].includes(url.protocol);
  if (url.username || url.password || (!local &&
      (url.protocol !== 'https:' || url.port || !ALLOWED_RELEASE_HOSTS.includes(url.hostname)))) {
    throw Object.assign(Error('Unsafe release URL or redirect'), { code: 'unsafe-url' });
  }
}

export async function safeFetchBytes(url, {
  maxBytes = 65536, maxRedirects = 5, timeoutMs = 60000, headers, fetchImpl, allowLoopback = false,
  env = process.env, resource = '', systemProxyCache = null
} = {}) {
  let next = new URL(url);
  const localOrigin = allowLoopback ? next.origin : loopback(next) && env.TENSA_RELEASE_BASE_URL
    ? new URL(env.TENSA_RELEASE_BASE_URL).origin : undefined;
  if (!positive(maxBytes) || !Number.isSafeInteger(maxRedirects) || maxRedirects < 0) throw Error('Invalid fetch limits');
  if (next.pathname.endsWith('/release-manifest.json')) maxBytes = Math.min(65536, maxBytes);
  const clean = new Headers(headers);
  fetchImpl ??= createNetworkFetch({ env, resource, systemProxyCache });
  const signal = AbortSignal.timeout(positive(timeoutMs) ? timeoutMs : 60000);
  for (let hop = 0; ; hop++) {
    checkURL(next, localOrigin);
    const hopHeaders = new Headers(clean);
    for (const key of ['authorization', 'cookie', 'proxy-authorization', 'host']) hopHeaders.delete(key);
    let response;
    try {
      response = await fetchImpl(next.href, {
        redirect: 'manual', headers: hopHeaders, credentials: 'omit', signal
      });
    } catch (err) {
      throw classifyNetworkError(err, { targetHost: next.hostname, resource });
    }
    const { status, headers: received, body } = response;
    if (status !== 200) {
      await body?.cancel().catch(() => {});
      if (status === 304) return { status, headers: received, bytes: Buffer.alloc(0) };
      const location = received.get('location');
      if (![301, 302, 303, 307, 308].includes(status) || !location || hop >= maxRedirects) {
        throw Object.assign(Error('Release HTTP ' + status), { status });
      }
      next = new URL(location, next);
      continue;
    }
    const limit = next.pathname.endsWith('/release-manifest.json') ? Math.min(65536, maxBytes) : maxBytes;
    const sizeError = Object.assign(Error('Release exceeds size limit'), { code: 'size-limit' });
    if (Number(received.get('content-length')) > limit) {
      await body?.cancel().catch(() => {});
      throw sizeError;
    }
    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of body) {
        total += chunk.length;
        if (total > limit) throw sizeError;
        chunks.push(chunk);
      }
    } catch (err) {
      if (err === sizeError) throw err;
      throw classifyNetworkError(err, { targetHost: next.hostname, resource });
    }
    return { status, headers: received, bytes: Buffer.concat(chunks, total) };
  }
}

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const positive = n => Number.isSafeInteger(n) && n > 0;
const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s);

export function releaseVersion(version) {
  const m = typeof version === 'string' && semver.exec(version);
  if (!m || m[4]?.split('.').some(x => /^0\d+$/.test(x)) || !m.slice(1, 4).every(x => Number.isSafeInteger(+x))) {
    throw Error('Invalid release version');
  }
  return version;
}

function parsedVersion(input) {
  const version = releaseVersion(typeof input === 'string' ? input : input.version);
  const [, major, minor, patch, prerelease] = semver.exec(version);
  return {
    core: [input.epoch ?? (major === '7' ? 0 : 1), +major, +minor, +patch],
    prerelease: prerelease ? prerelease.split('.') : []
  };
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const left = a[i], right = b[i];
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Math.sign(Number(left) - Number(right));
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

export function compareReleaseVersion(a, b) {
  const left = parsedVersion(a), right = parsedVersion(b);
  for (let i = 0; i < left.core.length; i++) {
    if (left.core[i] !== right.core[i]) return Math.sign(left.core[i] - right.core[i]);
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

export const REQUIRED_MAC_PLATFORMS = Object.freeze(['darwin-arm64', 'darwin-x64']);
export const ALLOWED_MANIFEST_PLATFORMS = Object.freeze({
  'darwin-arm64': Object.freeze(['.tar.gz']),
  'darwin-x64': Object.freeze(['.tar.gz']),
  'win32-x64': Object.freeze(['.zip', '.tar.gz']),
  'win32-arm64': Object.freeze(['.zip', '.tar.gz'])
});

// Matrix jobs emit one fragment each. Only the merged manifest is accepted by clients.
export function validateReleaseManifest(obj, {
  localOrigin, fragmentArch, fragmentPlatform, requiredPlatforms = REQUIRED_MAC_PLATFORMS
} = {}) {
  if (obj?.schemaVersion !== 1 || !positive(obj.epoch) || obj.tag !== 'v' + releaseVersion(obj.version)
      || typeof obj.buildId !== 'string' || !/^[a-f0-9]{8}$/i.test(obj.buildId)
      || ![obj.minNode, obj.minMacOS].every(x => typeof x === 'string' && /^[1-9]\d*(?:\.(?:0|[1-9]\d*)){0,2}$/.test(x))
      || !positive(obj.hostsysAbi) || !positive(obj.minSchemaVersion)
      || !obj.assets || typeof obj.assets !== 'object' || Array.isArray(obj.assets)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(obj.assets))) throw Error('Invalid release manifest');
  const assetKeys = Object.keys(obj.assets);
  if (!assetKeys.length || assetKeys.some(k => !Object.hasOwn(ALLOWED_MANIFEST_PLATFORMS, k))) {
    throw Error('Invalid release manifest');
  }
  const frag = fragmentPlatform || (fragmentArch ? 'darwin-' + fragmentArch : null);
  if (frag) {
    if (!Object.hasOwn(ALLOWED_MANIFEST_PLATFORMS, frag) || assetKeys.length !== 1 || assetKeys[0] !== frag) {
      throw Error('Invalid release manifest');
    }
  } else if (!requiredPlatforms.every(p => Object.hasOwn(obj.assets, p))) {
    throw Error('Invalid release manifest');
  }

  let origin;
  for (const platform of assetKeys) {
    const asset = obj.assets[platform];
    const stem = 'tensa-' + obj.tag + '-' + platform;
    if (!ALLOWED_MANIFEST_PLATFORMS[platform].some(ext => asset?.file === stem + ext) ||
        !digest(asset.sha256) || !positive(asset.size) || asset.size > MAX_ARCHIVE ||
        typeof asset.url !== 'string') throw Error('Invalid release asset ' + platform);
    const url = new URL(asset.url);
    checkURL(url, localOrigin);
    origin ??= url.origin;
    if (url.origin !== origin) throw Error('Release asset origin mismatch');
    if (basename(url.pathname) !== asset.file) throw Error('Asset URL mismatch');
  }
  return obj;
}

export function checksumFor(text, name) {
  const matches = text.split(/\r?\n/).map(line => /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line))
    .filter(match => match && match[2] === name);
  if (matches.length !== 1) throw Error('Missing or ambiguous SHA256 checksum');
  return matches[0][1].toLowerCase();
}

// Hash and retain exactly the same bytes for both consumers, even if the fd's
// underlying inode is modified after the read.
function verifiedSnapshot(path, expected, checksums, name) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > MAX_ARCHIVE) throw Error('Invalid archive size');
    const bytes = Buffer.allocUnsafe(stat.size);
    const hash = createHash('sha256');
    for (let i = 0; i < bytes.length;) {
      const count = readSync(fd, bytes, i, Math.min(65536, bytes.length - i));
      if (!count) throw Error('Truncated archive');
      hash.update(bytes.subarray(i, i + count));
      i += count;
    }
    const actual = hash.digest('hex');
    if (!digest(expected) || expected.toLowerCase() !== actual ||
        (checksums != null && checksumFor(checksums, name) !== actual)) throw Error('SHA256 mismatch');
    return bytes;
  } finally { closeSync(fd); }
}

function octal(field) {
  const s = field.toString('latin1');
  if (!/^ *[0-7]+[\0 ]*$/.test(s)) throw Error('Invalid tar numeric field');
  return parseInt(s, 8);
}

function fieldText(field) {
  const end = field.indexOf(0);
  if (end >= 0 && field.subarray(end).some(Boolean)) throw Error('Invalid tar field');
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(end < 0 ? field : field.subarray(0, end));
}

// Accept only the ustar subset emitted by the packer. Extension records
// (including PAX path overrides and GNU sparse files) are never interpreted.
export function inspectTarArchive(bytes, { maxFiles = 2000, maxTotalBytes = MAX_ARCHIVE } = {}) {
  if (!bytes.length || bytes.length > MAX_ARCHIVE) throw Error('Invalid archive size');
  const tar = gunzipSync(bytes, { maxOutputLength: maxTotalBytes + maxFiles * 1024 + 65536 });
  const paths = new Map(), files = new Map();
  let rootSeen = false;
  let total = 0, count = 0, offset = 0;
  while (offset + 512 <= tar.length) {
    const h = tar.subarray(offset, offset + 512);
    if (!h.some(Boolean)) break;
    if (++count > maxFiles) throw Error('Too many tar entries');
    if (h.toString('latin1', 257, 263) !== 'ustar\0' || h.toString('latin1', 263, 265) !== '00' ||
        octal(h.subarray(148, 156)) !== h.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0)) {
      throw Error('Invalid ustar header');
    }
    const dir = h[156] === 53, size = octal(h.subarray(124, 136));
    const mode = octal(h.subarray(100, 108));
    const start = offset + 512;
    if (![0, 48, 53].includes(h[156]) || h.subarray(157, 257).some(Boolean) ||
        mode > 0o777 || (dir && size)) throw Error('Unsafe tar type or permissions');
    total += size;
    if (total > maxTotalBytes) throw Error('Tar expansion exceeds limit');
    offset += 512 + 512 * Math.ceil(size / 512);
    const prefix = fieldText(h.subarray(345, 500));
    let name = (prefix ? prefix + '/' : '') + fieldText(h.subarray(0, 100));
    if (dir) name = name.replace(/\/$/, '');
    name = name.replace(/^\.\//, '').normalize('NFC');
    if (dir && name === '.') {
      if (rootSeen) throw Error('Conflicting tar path');
      rootSeen = true;
      continue;
    }
    const parts = name.split('/');
    if (/[\\\x00-\x1f\x7f]/.test(name) || parts.some(x => !x || x === '.' || x === '..')) {
      throw Error('Unsafe tar path');
    }
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join('/');
      const key = path.toUpperCase().normalize('NFD');
      const prior = paths.get(key);
      const leaf = i === parts.length;
      if (prior && (prior.path !== path || !prior.dir || (leaf && (prior.explicit || !dir)))) {
        throw Error('Conflicting tar path');
      }
      if (!prior || leaf) paths.set(key, { path, dir: !leaf || dir, explicit: leaf });
      if (paths.size > maxFiles) throw Error('Too many tar entries');
    }
    if (!dir) files.set(name, { size, mode, start });
  }
  if (!files.size || tar.length % 512 || offset + 1024 > tar.length || tar.subarray(offset).some(Boolean)) throw Error('Invalid tar end');
  return {
    files,
    readEntry(name) {
      const entry = files.get(name);
      if (!entry) throw Error('Missing archive entry: ' + name);
      return tar.subarray(entry.start, entry.start + entry.size);
    }
  };
}

export function verifyAndExtractTarball({
  tarballPath, expectedSha256, checksumsText, expectedFileName = basename(tarballPath),
  stagingDir, maxFiles = 2000, maxTotalBytes = MAX_ARCHIVE
}) {
  const bytes = verifiedSnapshot(tarballPath, expectedSha256, checksumsText, expectedFileName);
  const { files } = inspectTarArchive(bytes, { maxFiles, maxTotalBytes });
  const root = resolve(stagingDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory() || readdirSync(root).length) throw Error('Unsafe staging directory');
  chmodSync(root, 0o700);
  execFileSync('/usr/bin/tar', ['--no-same-permissions', '--no-same-owner', '-xzf', '-'], {
    cwd: root, input: bytes, env: { COPYFILE_DISABLE: '1', LANG: 'en_US.UTF-8' }
  });
  function audit(dir, prefix = '') {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry), stat = lstatSync(path);
      const name = prefix + entry.normalize('NFC');
      if (stat.isDirectory()) {
        chmodSync(path, 0o700);
        audit(path, name + '/');
      } else if (stat.isFile() && stat.nlink === 1 && files.get(name)?.size === stat.size) {
        chmodSync(path, stat.mode & 0o111 ? 0o700 : 0o600);
        files.delete(name);
      } else throw Error('Unsafe extracted entry');
    }
  }
  audit(root);
  if (files.size) throw Error('Incomplete tar extraction');
  return root;
}
