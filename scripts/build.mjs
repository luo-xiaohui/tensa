#!/usr/bin/env node
import { buildId } from './build-info.mjs';
import { PLUGIN_VERSION } from '../src/shared/release.mjs';
import { CURRENT_SCHEMA_VERSION } from '../src/db/schema.mjs';
import { HOSTSYS_METHODS } from '../src/mac-agent-host/hostsys.mjs';
import { build } from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliArgs = process.argv.slice(2);
const ALLOWED_BUILD_FLAGS = new Set(['--js-only', '--require-gemini-native']);
const unknownFlags = cliArgs.filter(arg => !ALLOWED_BUILD_FLAGS.has(arg));
if (unknownFlags.length) {
  console.error(`Unknown build flag(s): ${unknownFlags.join(', ')}. Supported: --js-only, --require-gemini-native`);
  process.exit(64);
}
const jsOnly = cliArgs.includes('--js-only');
const requireGeminiNative = cliArgs.includes('--require-gemini-native');
if (requireGeminiNative && jsOnly) {
  console.error('--require-gemini-native cannot be combined with --js-only.');
  process.exit(1);
}
if (requireGeminiNative && process.platform !== 'darwin') {
  console.error('--require-gemini-native requires macOS (darwin).');
  process.exit(1);
}
if (existsSync(resolve(ROOT, 'scripts/sync-skills.mjs')) && existsSync(resolve(ROOT, 'skills/references/orchestration.md'))) {
  const { syncSkills } = await import('./sync-skills.mjs');
  const skillCheck = syncSkills({ root: ROOT, check: true });
  if (!skillCheck.ok) {
    throw new Error(`Out-of-sync generated skill blocks: ${skillCheck.outOfSync.join(', ')}. Run: node scripts/sync-skills.mjs`);
  }
}
const id = buildId(ROOT);
const define = { __SUBAGENTS_BUILD_ID__: JSON.stringify(id) };
console.log('Tensa build', id, jsOnly ? '(js-only)' : '');
mkdirSync(resolve(ROOT, 'dist'), { recursive: true });
mkdirSync(resolve(ROOT, 'sidecars', 'core'), { recursive: true });

// 1. Build the macOS peer-credential addon, launcher, and independent Swift targets.
if (!jsOnly && process.platform === 'darwin') {
  const nodeInclude = resolve(dirname(process.execPath), '..', 'include', 'node');
  const peercredSrc = resolve(ROOT, 'src/native/peercred.c');
  const hostsysSrc = resolve(ROOT, 'src/native/hostsys.c');
  const peercredOut = resolve(ROOT, 'dist/peercred.node');
  // Never truncate an addon currently mapped into the running sidecar.
  const peercredTemp = peercredOut + '.tmp.' + process.pid + '.node';
  try {
    execFileSync('/usr/bin/cc', [
      '-O2',
      '-DNAPI_VERSION=8', '-mmacosx-version-min=14.0',
      '-shared',
      '-fPIC',
      '-undefined', 'dynamic_lookup',
      // The default is the path of the output file, which names the build machine's folders.
      '-install_name', '@rpath/peercred.node',
      `-I${nodeInclude}`,
      peercredSrc, hostsysSrc, '-framework', 'Security', '-framework', 'CoreFoundation',
      '-o', peercredTemp
    ], { stdio: 'inherit' });
    chmodSync(peercredTemp, 0o755);
    const check = spawnSync(process.execPath, ['-e', `
      const addon = require(process.argv[1]);
      if (addon.hostsysAbi !== 1) throw Error('Invalid hostsysAbi');
      for (const name of process.argv.slice(2)) {
        if (typeof addon[name] !== 'function') throw Error('Missing native export ' + name);
      }
    `, peercredTemp, 'getPeerCredentials', 'processInfo', 'processCommand', ...HOSTSYS_METHODS],
    { stdio: 'inherit' });
    if (check.status !== 0) throw check.error || Error('Native addon load check failed');
    renameSync(peercredTemp, peercredOut);
  } finally {
    rmSync(peercredTemp, { force: true });
  }
  console.log('Compiled native N-API addon: dist/peercred.node');

  // Run the two Swift targets independently so a failure in one does not abort the other.
  runSwiftTarget(false, { required: requireGeminiNative });
  runSwiftTarget(true, { required: requireGeminiNative });

  // Same temp + rename pattern as peercred.node: an installer copying the launcher mid-build must
  // never read a truncated or half-linked Mach-O.
  const launcherOut = resolve(ROOT, 'dist/tensa-launcher');
  const launcherTemp = `${launcherOut}.tmp.${process.pid}`;
  try {
    execFileSync('/usr/bin/cc', [
      '-fobjc-arc', '-mmacosx-version-min=14.0', '-O2', resolve(ROOT, 'src/native/launcher.m'),
      '-framework', 'Cocoa', '-framework', 'UserNotifications', '-o', launcherTemp
    ]);
    execFileSync('/usr/bin/codesign', [
      '--force', '--sign', '-', '--identifier', 'io.tensa.launcher', launcherTemp
    ]);
    chmodSync(launcherTemp, 0o755);
    renameSync(launcherTemp, launcherOut);
  } finally {
    rmSync(launcherTemp, { force: true });
  }
}

function runSwiftTarget(driver, { required = false } = {}) {
  const label = driver ? 'dist/gemini-native-driver' : 'dist/gemini-ax-reader';
  try {
    const outcome = buildAxReader(driver, { required });
    if (required && !outcome?.ok) {
      console.error(`ERROR: Required ${label} build failed (${outcome?.reason || 'unknown'}).`);
      process.exit(1);
    }
  } catch (err) {
    if (required) {
      console.error(`ERROR: Required ${label} build failed: ${err?.message || err}`);
      process.exit(1);
    }
    console.warn(`WARNING: Failed to build optional ${label} (${err?.message || err}). Keeping any existing artifact and continuing.`);
  }
}

/**
 * Compiles the optional Gemini AX reader with a repo-local Swift module cache (no cross-worktree lock
 * contention) and records `{ swiftVersion, flags, sourceSha256, binarySha256 }` in a stamp next to the
 * binary. The compile is skipped only when the binary exists, is executable, hashes to the stamped
 * `binarySha256`, and the compiler version, flags and source hash all match.
 * `AGY_BUILD_SWIFTC` (build/test only) pins the compiler path; a missing path means "no swiftc".
 */
function buildAxReader(driver = false, { required = false } = {}) {
  const relSource = `src/backends/gemini-desktop/${driver ? 'gemini-native-driver.swift' : 'ax-thinking-reader.swift'}`;
  const source = resolve(ROOT, relSource);
  if (driver && !existsSync(source)) return { ok: false, reason: 'source-missing' };
  const relBinary = driver ? 'dist/gemini-native-driver' : 'dist/gemini-ax-reader';
  const binary = resolve(ROOT, relBinary);
  const stampPath = driver ? binary + '.stamp.json' : resolve(ROOT, 'dist', 'gemini-ax-reader.stamp.json');
  const relModuleCache = 'dist/.swift-module-cache';
  const moduleCache = resolve(ROOT, 'dist', '.swift-module-cache');
  // Product red line: every Swift target ships with -Onone (no optimizer), never -O.
  const flags = driver ? ['-Onone'] : ['-Onone', '-parse-as-library'];
  const identifier = driver
    ? 'io.tensa.gemini-native-driver'
    : 'io.tensa.gemini-ax-reader';
  const signing = { identity: 'adhoc', identifier };

  const sourceBuf = readFileSync(source);
  const sourceSha256 = sha256(sourceBuf);
  const previous = readStamp(stampPath);

  const candidates = process.env.AGY_BUILD_SWIFTC !== undefined
    ? [process.env.AGY_BUILD_SWIFTC]
    : [...new Set(['/usr/bin/swiftc', ...(process.env.PATH || '').split(delimiter)
      .filter(Boolean).map(dir => resolve(dir, 'swiftc'))])];
  let swiftc = null;
  let swiftVersion = '';
  for (const path of candidates) {
    if (!path || !existsSync(path)) continue;
    const probe = spawnSync(path, ['--version'], { encoding: 'utf8' });
    if (probe.status !== 0) continue;
    swiftc = path;
    // Full banner (version + Target line), so a toolchain or target change invalidates the stamp.
    swiftVersion = (probe.stdout || '').trim() || (probe.stderr || '').trim();
    break;
  }

  if (!swiftc) {
    const rel = driver ? 'dist/gemini-native-driver' : 'dist/gemini-ax-reader';
    const src = driver ? 'gemini-native-driver.swift' : 'ax-thinking-reader.swift';
    if (!existsSync(binary)) {
      console.warn(driver
        ? 'swiftc unavailable. Skipping dist/gemini-native-driver build; install Xcode Command Line Tools and rerun npm run build, or use a precompiled release package.'
        : 'swiftc unavailable. Skipping the Gemini AX reader build.');
      return { ok: false, reason: 'swiftc-unavailable-missing-binary' };
    } else if (!previous) {
      console.warn(`swiftc unavailable. Keeping the existing ${rel} (no stamp; provenance unverified).`
        + (driver ? ' The runtime refuses it; install Xcode Command Line Tools and rerun npm run build, or use a precompiled release package.' : ''));
      return { ok: false, reason: 'swiftc-unavailable-no-stamp' };
    } else if (previous.sourceSha256 !== sourceSha256) {
      console.warn(`WARNING: swiftc unavailable and ${src} changed since ${rel} was built (stamp sourceSha256 mismatch). Keeping the STALE binary; rebuild with swiftc.`
        + (driver ? ' The runtime refuses it; install Xcode Command Line Tools and rerun npm run build, or use a precompiled release package.' : ''));
      return { ok: false, reason: 'swiftc-unavailable-stale-source' };
    } else if (driver && !sameFlags(previous.flags, flags)) {
      console.warn(`WARNING: swiftc unavailable and ${rel} was built with ${JSON.stringify(previous.flags)} instead of ${JSON.stringify(flags)}. Rebuild with swiftc.`);
      return { ok: false, reason: 'swiftc-unavailable-flags-mismatch' };
    } else if (!isExecutableFile(binary) || typeof previous.binarySha256 !== 'string' || sha256(readFileSync(binary)) !== previous.binarySha256) {
      console.warn(`WARNING: swiftc unavailable and ${rel} binary hash does not match stamp. Keeping existing file; rebuild with swiftc.`);
      return { ok: false, reason: 'swiftc-unavailable-binary-mismatch' };
    } else {
      console.warn(`swiftc unavailable. Keeping the existing ${rel} (stamp source hash matches).`);
      return { ok: true, reason: 'swiftc-unavailable-stamp-valid' };
    }
  }

  if (previous
    && previous.swiftVersion === swiftVersion
    && previous.sourceSha256 === sourceSha256
    && sameFlags(previous.flags, flags)
    && previous.signing?.identifier === identifier
    && previous.signing?.identity === 'adhoc'
    && typeof previous.binarySha256 === 'string'
    && isExecutableFile(binary)
    && (() => {
      const buf = readFileSync(binary);
      return sha256(buf) === previous.binarySha256 && !buf.includes(ROOT);
    })()) {
    console.log(driver ? 'Native driver up to date' : 'Gemini AX reader is up to date (stamp match): dist/gemini-ax-reader');
    return { ok: true, reason: 'up-to-date' };
  }

  mkdirSync(moduleCache, { recursive: true });
  const relTempBinary = `${relBinary}.tmp.${process.pid}`;
  const tempBinary = resolve(ROOT, relTempBinary);
  const tempStamp = `${stampPath}.tmp.${process.pid}`;
  try {
    const target = process.arch === 'arm64' ? 'arm64-apple-macosx14.0' : 'x86_64-apple-macosx14.0';
    execFileSync(swiftc, [...flags, '-target', target, '-module-cache-path', relModuleCache, relSource, '-o', relTempBinary],
      { cwd: ROOT, stdio: 'inherit' });
    if (process.platform === 'darwin' && existsSync('/usr/bin/codesign')) {
      execFileSync('/usr/bin/codesign', [
        '--force', '--sign', '-', '--identifier', identifier, tempBinary
      ], { stdio: 'ignore' });
    }
    chmodSync(tempBinary, 0o755);
    const binarySha256 = sha256(readFileSync(tempBinary));
    // Binary first, stamp second: a crash in between leaves a stamp whose binarySha256 no longer
    // matches, which forces a rebuild instead of trusting a mismatched pair.
    renameSync(tempBinary, binary);
    writeFileSync(tempStamp, `${JSON.stringify({ swiftVersion, flags, sourceSha256, binarySha256, signing }, null, 2)}\n`);
    renameSync(tempStamp, stampPath);
  } finally {
    rmSync(tempBinary, { force: true });
    rmSync(tempStamp, { force: true });
  }
  console.log(driver ? 'Compiled Gemini native driver' : 'Compiled Gemini AX reader: dist/gemini-ax-reader');
  return { ok: true, reason: 'compiled' };
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function readStamp(stampPath) {
  try {
    const value = JSON.parse(readFileSync(stampPath, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function sameFlags(actual, expected) {
  return Array.isArray(actual)
    && actual.length === expected.length
    && actual.every((flag, i) => flag === expected[i]);
}

function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 2. Bundle JS entrypoints via esbuild
const common = {
  define,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['node:*'],
  sourcemap: false,
  minify: false,
  logLevel: 'info',
  banner: {
    js: "import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);"
  }
};

const targets = [
  {
    entry: resolve(ROOT, 'src/cli/updater.mjs'),
    outfile: resolve(ROOT, 'dist/updater.mjs')
  },
  {
    entry: resolve(ROOT, 'src/mac-agent-host/stdio-bridge.mjs'),
    outfile: resolve(ROOT, 'dist/mac-agent-bridge.mjs'),
    bridge: true
  },
  {
    entry: resolve(ROOT, 'src/core/daemon.mjs'),
    outfile: resolve(ROOT, 'sidecars/core/main.mjs')
  },
  {
    entry: resolve(ROOT, 'src/mcp/server.mjs'),
    outfile: resolve(ROOT, 'dist/mcp-server.mjs')
  },
  {
    entry: resolve(ROOT, 'src/db/worker.mjs'),
    outfile: resolve(ROOT, 'dist/db-worker.mjs')
  },
  {
    entry: resolve(ROOT, 'src/cli/codex-hook.mjs'),
    outfile: resolve(ROOT, 'dist/codex-hook.mjs')
  },
  {
    entry: resolve(ROOT, 'src/cli/claude-hook.mjs'),
    outfile: resolve(ROOT, 'dist/claude-hook.mjs')
  },
  {
    entry: resolve(ROOT, 'src/backends/claude/hook-guard.mjs'),
    outfile: resolve(ROOT, 'dist/hook-guard.mjs')
  },
  {
    entry: resolve(ROOT, 'src/hooks/pre-tool-hook.mjs'),
    outfile: resolve(ROOT, 'dist/pre-tool-hook.mjs')
  }
];

for (const t of targets) {
  const tmpOut = `${t.outfile}.tmp.${process.pid}.${Date.now()}`;
  try {
    const { metafile } = await build({
      ...common,
      metafile: !!t.bridge,
      entryPoints: [t.entry],
      outfile: tmpOut
    });
    if (t.bridge) {
      const forbidden = /(?:^|[\s/'"\\])(?:src[\\/](?:db|core|backends)[\\/]|(?:node:)?child_process\b)/;
      const paths = [...Object.keys(metafile.inputs),
        ...[...Object.values(metafile.inputs), ...Object.values(metafile.outputs)]
          .flatMap(file => file.imports.map(item => item.path))];
      if (paths.some(path => forbidden.test(path)) || forbidden.test(readFileSync(tmpOut, 'utf8'))) {
        throw Error('Forbidden dependency in mac-agent-bridge');
      }
    }
    chmodSync(tmpOut, 0o755);
    renameSync(tmpOut, t.outfile);
  } catch (err) {
    try { rmSync(tmpOut, { force: true }); } catch {}
    throw err;
  }
}

console.log(`Built ${targets.length} JS bundles cleanly.`);

// 3. Bundle offline Sidecar Web UI (src/ui/web/ -> dist/ui/) when present
const uiEntry = resolve(ROOT, 'src/ui/web/main.mjs');
if (existsSync(uiEntry)) {
  const uiOutDir = resolve(ROOT, 'dist/ui');
  mkdirSync(uiOutDir, { recursive: true });
  await build({
    entryPoints: [uiEntry],
    // /assets/app.js is served as UTF-8. Keep the Chinese UI text compact.
    charset: 'utf8',
    bundle: true,
    define,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    outfile: resolve(uiOutDir, 'app.js'),
    logLevel: 'info'
  });
  const cssEntry = resolve(ROOT, 'src/ui/web/bundle.css');
  if (existsSync(cssEntry)) {
    await build({
      entryPoints: [cssEntry],
      bundle: true,
      minify: true,
      outfile: resolve(uiOutDir, 'app.css'),
      logLevel: 'info'
    });
  }
  const htmlEntry = resolve(ROOT, 'src/ui/web/index.html');
  if (existsSync(htmlEntry)) {
    const favicon=readFileSync(resolve(ROOT,'assets/logo.svg')).toString('base64');
    writeFileSync(resolve(uiOutDir,'index.html'),readFileSync(htmlEntry,'utf8')
      .replace('href="data:,"',`type="image/svg+xml" href="data:image/svg+xml;base64,${favicon}"`));
  }
  const app=await build({
    entryPoints:[uiEntry],charset:'utf8',define,bundle:true,platform:'browser',format:'iife',target:'es2022',minify:true,
    write:false,plugins:[{name:'isolated-panel-transport',setup(b){
      b.onResolve({filter:/^\.\/browser\.mjs$/},args=>args.importer===uiEntry?{path:resolve(ROOT,'src/ui/web/panel.mjs')}:undefined);
      // The host passes the whole panel through several processes each time it opens. Error texts in 50 languages are dead weight.
      b.onLoad({filter:/[\\/]zod[\\/]v4[\\/]locales[\\/][^\\/]+\.js$/},({path})=>/[\\/](en|index)\.js$/.test(path)?undefined:({contents:'export default () => ({ localeError: undefined });'}));
    }}]
  });
  const panel=readFileSync(htmlEntry,'utf8')
    .replace('<script src="/preload.js"></script>','')
    .replace('<link rel="stylesheet" href="/assets/app.css">',()=>'<style>'+readFileSync(resolve(uiOutDir,'app.css'),'utf8')+'</style>')
    .replace('<script src="/assets/app.js"></script>',()=>'<script>'+app.outputFiles[0].text.replaceAll(/<\/script/ig,'<\\/script')+'</script>');
  writeFileSync(resolve(uiOutDir,'panel.html'),panel);
  console.log('Built offline Sidecar Web UI bundle: dist/ui/');
}

// 4. Bundle Native Antigravity Host React UI (src/ui/native/index.mjs -> dist/native-ui.js)
const nativeUiEntry = resolve(ROOT, 'src/ui/native/index.mjs');
if (existsSync(nativeUiEntry)) {
  await build({
    entryPoints: [nativeUiEntry],
    charset: 'utf8',
    bundle: true,
    define,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    outfile: resolve(ROOT, 'dist/native-ui.js'),
    logLevel: 'info'
  });
  console.log('Built Native Antigravity Host UI bundle: dist/native-ui.js');
}

// 5. Write deterministic on-disk build manifest for running-daemon drift detection & idle auto-upgrade
const manifestPath = resolve(ROOT, 'dist/build-manifest.json');
const manifestTemp = `${manifestPath}.tmp.${process.pid}`;
try {
  writeFileSync(manifestTemp, JSON.stringify({
    version: PLUGIN_VERSION, buildId: id, bridgeProtocol: 1,
    hostsysAbi: process.platform === 'darwin' ? 1 : null,
    minSchemaVersion: CURRENT_SCHEMA_VERSION
  }, null, 2) + '\n', { mode: 0o644 });
  renameSync(manifestTemp, manifestPath);
} finally {
  rmSync(manifestTemp, { force: true });
}
