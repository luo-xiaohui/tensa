import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const CACHE_ROOT = join(tmpdir(), 'tensa-swift-test-cache-v1');
const versionCache = new Map();
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const isExec = (p) => { try { return statSync(p).isFile() && (accessSync(p, constants.X_OK), true); } catch { return false; } };

export function resolveSwiftc(preferred = null) {
  const list = preferred ? [preferred] : (existsSync('/usr/bin/swiftc') ? ['/usr/bin/swiftc', 'swiftc'] : ['swiftc']);
  for (const swiftc of list) {
    if (versionCache.has(swiftc)) { if (versionCache.get(swiftc)) return versionCache.get(swiftc); continue; }
    const res = spawnSync(swiftc, ['--version'], { encoding: 'utf8', timeout: 10_000 });
    const info = res.status === 0 ? { swiftc, swiftVersion: (res.stdout || res.stderr || '').trim() } : null;
    versionCache.set(swiftc, info);
    if (info) return info;
  }
  return null;
}

function matchesDist(distPath, sourcePath, flags, swiftVersion) {
  if (!distPath || !isExec(distPath)) return false;
  try {
    const s = JSON.parse(readFileSync(`${distPath}.stamp.json`, 'utf8'));
    return s?.swiftVersion === swiftVersion && JSON.stringify(s.flags) === JSON.stringify(flags)
      && s.sourceSha256 === sha256(readFileSync(sourcePath))
      && (!s.binarySha256 || s.binarySha256 === sha256(readFileSync(distPath)));
  } catch { return false; }
}

export function compileCachedSwift({
  name = 'swift-target', sources = [], inlineSources = [], flags = ['-Onone'],
  productionDistPath = null, swiftc: preferredSwiftc = null, timeoutMs = 300_000
}) {
  const compiler = resolveSwiftc(preferredSwiftc);
  if (!compiler) return { ok: false, reason: 'no-swiftc' };
  const { swiftc, swiftVersion } = compiler;
  const force = process.env.TENSA_TEST_FORCE_SWIFTC === '1';
  const resolvedSources = sources.map(p => resolve(p));
  if (!force && productionDistPath && !inlineSources.length && resolvedSources.length === 1) {
    const distAbs = resolve(productionDistPath);
    if (matchesDist(distAbs, resolvedSources[0], flags, swiftVersion)) {
      return { ok: true, binaryPath: distAbs, cached: true, source: 'dist' };
    }
  }
  const key = sha256(JSON.stringify({
    swiftVersion, flags,
    sources: resolvedSources.map(p => [basename(p), sha256(readFileSync(p))]),
    inlineSources: inlineSources.map(s => [s.filename, sha256(s.content)])
  })).slice(0, 16);
  mkdirSync(CACHE_ROOT, { recursive: true });
  const binaryPath = join(CACHE_ROOT, `${String(name).replace(/[^a-zA-Z0-9._-]+/g, '-')}-${key}`);
  if (!force && isExec(binaryPath)) return { ok: true, binaryPath, cached: true, source: 'cache' };

  const uid = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpBin = `${binaryPath}.tmp.${uid}`;
  const workDir = inlineSources.length ? `${binaryPath}.src.${uid}` : null;
  try {
    const inputs = [...resolvedSources];
    if (workDir) {
      mkdirSync(workDir, { recursive: true });
      for (const s of inlineSources) { const p = join(workDir, s.filename); writeFileSync(p, s.content, 'utf8'); inputs.push(p); }
    }
    const res = spawnSync(swiftc, [...flags, ...inputs, '-o', tmpBin], { encoding: 'utf8', timeout: timeoutMs });
    if (res.error || res.status !== 0) return { ok: false, reason: 'compile-failed', status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null };
    chmodSync(tmpBin, 0o755);
    renameSync(tmpBin, binaryPath);
    return { ok: true, binaryPath, cached: false, source: 'compiled' };
  } finally {
    rmSync(tmpBin, { force: true });
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}
