import { readRuntimeRecord } from '../shared/managed-runtime.mjs';
import { createCliTranslator } from '../i18n/cli.mjs';
import { classifyNetworkError, isNetworkError, toSafeNetworkPayload } from '../shared/network-error.mjs';
import { redactManifestAssets } from '../shared/redact.mjs';
import { createSystemProxyCache } from '../shared/proxy-policy.mjs';
import { execFileSync } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { inspectPluginOwnership, validateIntegrations, mergeClaudeHooks, mergeCodexHook, removeRewake, suspendedCodexFile, suspendedCodexHook } from './integrations.mjs';
import { assertPluginUpgradeable, pendingDryRun } from './install-layout.mjs';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, rmdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync, backup } from 'node:sqlite';
import { DEFAULT_RELEASE_REPO, getDataPaths, getDefaultPluginDataDir, getTensaHomeDir, ensurePrivateDir } from '../shared/constants.mjs';
import { BUILD_ID, PLUGIN_VERSION, RELEASE_EPOCH } from '../shared/release.mjs';
import { verifyLayer1CoreJs, verifyLayer2MacNative } from '../../scripts/install-policy.mjs';
import { acquireIdleOwnerLock } from '../core/migration.mjs';
import { inspectTarArchive, MAX_ARCHIVE, checksumFor, compareReleaseVersion, releaseVersion, safeFetchBytes, validateReleaseManifest,
  verifyAndExtractTarball } from './release-verifier.mjs';
import { pluginSnapshot, pluginConflict, verifyPlugin, readIntegrationFile, advanceTransaction, moveVersion, acquireUpgradeLock, atomicJson, commitTransaction, freezeVersionDir, recoverPendingTransaction,
  removeStagingDir, rollbackSymlinks, swapVersionSymlinksAtomic, syncDirectory } from './transaction.mjs';

const arch = 'darwin-' + process.arch;
const manifestName = 'release-manifest.json';
const checksumName = 'checksums.sha256';
const metadata = '.tensa-release.json';
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

function endpoint({ env = process.env, repo = env.TENSA_RELEASE_REPO || DEFAULT_RELEASE_REPO, baseUrl = env.TENSA_RELEASE_BASE_URL, version }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid repository');
  const path = version ? 'download/v' + releaseVersion(version) : 'latest/download';
  const base = baseUrl || 'https://github.com/' + repo + '/releases/' + path;
  const url = new URL(base.endsWith('/' + manifestName) ? base : base.replace(/\/$/, '') + '/' + manifestName);
  const localOrigin = baseUrl && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.origin : undefined;
  return { url: url.href, localOrigin };
}

export async function checkForUpdates({
  repo, baseUrl, cachePath = getDataPaths().cliUpdateCacheJson, force = false, fetchImpl, env = process.env,
  currentVersion = PLUGIN_VERSION, currentEpoch, currentBuildId = BUILD_ID
} = {}) {
  try {
    const { url, localOrigin } = endpoint({ repo, baseUrl, env });
    const now = Date.now();
    let cached;
    try {
      const data = readJson(cachePath);
      if (data.url === url && validateReleaseManifest(data.manifest, { localOrigin })) cached = data;
    } catch { /* cache miss */ }
    const fresh = cached && now >= cached.checkedAt && now - cached.checkedAt < 86400000;
    let manifest = redactManifestAssets(cached?.manifest);
    if (force || !fresh) {
      const response = await safeFetchBytes(url, {
        fetchImpl, env, resource: 'manifest', systemProxyCache: createSystemProxyCache(),
        allowLoopback: !!localOrigin, timeoutMs: 30000,
        headers: cached?.etag ? { 'If-None-Match': cached.etag } : {}
      });
      if (response.status === 200) {
        try { manifest = redactManifestAssets(validateReleaseManifest(JSON.parse(response.bytes), { localOrigin })); }
        catch { return { ok: false, offline: false, updateAvailable: false, errorCode: 'invalid-manifest' }; }
      } else if (!cached?.etag) throw Error('Unexpected 304');
      const etag = response.headers.get('etag') ?? (response.status === 304 ? cached.etag : null);
      try {
        mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
        atomicJson(cachePath, { url, checkedAt: now, etag, manifest });
      } catch { /* read-only installations can still check */ }
    }
    const epoch = currentEpoch ?? (currentVersion.startsWith('7.') ? 0 : RELEASE_EPOCH);
    const order = compareReleaseVersion(manifest, { version: currentVersion, epoch });
    return { ok: true, offline: false, updateAvailable: order > 0, manifest,
      latestVersion: manifest.version, currentVersion, currentBuildId,
      buildChanged: order === 0 && !!currentBuildId && currentBuildId !== manifest.buildId };
  } catch (error) {
    if (isNetworkError(error)) {
      return {
        ok: false, offline: true, rateLimited: false, updateAvailable: false,
        errorCode: 'network-offline',
        network: toSafeNetworkPayload(error)
      };
    }
    if (error.status === 404) return { ok: false, offline: false, updateAvailable: false, errorCode: 'release-not-found' };
    const rateLimited = [403, 429].includes(error.status);
    const failure = { ok: false, offline: true, rateLimited, updateAvailable: false };
    if (rateLimited) return failure;
    const network = toSafeNetworkPayload(classifyNetworkError(error, { resource: 'manifest' }));
    return { ...failure, errorCode: 'network-offline', ...(network ? { network } : {}) };
  }
}

export function probeNativeAccessibilityPostUpgrade(currentDir) {
  try {
    return JSON.parse(execFileSync(join(currentDir, 'dist/gemini-native-driver'), ['probe'], {
      encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 65536, stdio: ['ignore', 'pipe', 'ignore']
    }));
  } catch { return { ok: false }; }
}

async function applyService({ force, currentDir, dataDir, home, geminiHost, beforeServiceStart }) {
  // A same-version rollback restores different bytes at the same real path.
  const entry = pathToFileURL(join(realpathSync(currentDir), 'scripts/universal.mjs'));
  entry.searchParams.set('activation', randomUUID());
  const { manage } = await import(entry.href);
  const args = ['--upgrade', ...(force ? ['--force'] : []), ...(geminiHost ? ['--gemini-host'] : [])];
  return manage(args, {
    pluginRoot: currentDir, transactional: true, integrationsPlanned: true,
    paths: getDataPaths(dataDir, home ? { home } : undefined),
    ...(home ? { home } : {}),
    ...(typeof beforeServiceStart === 'function' ? { beforeServiceStart } : {})
  });
}

async function runService(options, restoring, { beforeServiceStart } = {}) {
  const { tensaHome, dataDir, home, geminiHost = false, applyServiceUpgrade = applyService } = options;
  const currentDir = join(tensaHome, 'current');
  const result = await applyServiceUpgrade({
    currentDir,
    dataDir,
    home,
    geminiHost: Boolean(geminiHost),
    restoring, force: Boolean(options.force),
    version: basename(readlinkSync(currentDir)),
    ...(typeof beforeServiceStart === 'function' ? { beforeServiceStart } : {})
  });
  if (result?.backupDir) options.backupDir ??= result.backupDir;
  if (result === false || result?.ok === false || result?.exitCode || result?.health?.ok === false ||
      (result?.serviceState && result.serviceState.status !== 'healthy') ||
      (applyServiceUpgrade === applyService && !result?.runtime)) throw Error('Service health verification failed');
  if (options.verifyServiceHealth && !await options.verifyServiceHealth({ currentDir, restoring, result })) {
    throw Error('Service health verification failed');
  }
}

function dbSchema(path) {
  // SQLite may create or update -shm even for read-only WAL connections.
  const header = Buffer.alloc(20);
  const fd = openSync(path, 'r');
  try { readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
  if (header[18] !== 2 && header[19] !== 2 && !existsSync(path + '-wal')) return readSchema(path);
  const dir = mkdtempSync(join(tmpdir(), 'tensa-schema-'));
  try {
    const snapshot = join(dir, 'state.db');
    copyFileSync(path, snapshot);
    if (existsSync(path + '-wal')) copyFileSync(path + '-wal', snapshot + '-wal');
    return readSchema(snapshot);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function readSchema(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get().user_version; }
  finally { db.close(); }
}

async function copyDatabase(source, destination) {
  const temp = destination + '.tmp-' + randomUUID();
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, temp);
    chmodSync(temp, 0o600);
    renameSync(temp, destination);
    syncDirectory(dirname(destination));
  } finally {
    try { db.close(); } catch {}
    rmSync(temp, { force: true });
  }
}

async function restoreDatabaseFile(source, destination, expectedSchema) {
  rmSync(destination + '-wal', { force: true });
  rmSync(destination + '-shm', { force: true });
  await copyDatabase(source, destination);
  if (expectedSchema !== undefined && dbSchema(destination) !== expectedSchema) {
    throw Error('Database backup changed during restore');
  }
}

// For launchd the manager owns the exclusive drain fence. Injected adapters
// may supply a separate stop operation, or represent an already idle service.
async function restart(options, restoring, apply) {
  let applied = false;
  async function beforeServiceStart() {
    if (applied) throw Error('Duplicate service transition');
    await apply();
    applied = true;
  }
  if (options.stopRunningService || options.applyServiceUpgrade) {
    await options.stopRunningService?.({ restoring });
    await withIdleLock(options, beforeServiceStart);
    await runService(options, restoring);
  } else {
    await runService(options, restoring, { beforeServiceStart });
  }
  if (!applied) throw Error('Service manager did not confirm drain');
}

async function withIdleLock(options, action) {
  const paths = getDataPaths(options.dataDir, { home: options.home });
  const fence = acquireIdleOwnerLock(paths);
  try { return await action(); }
  finally { fence.close(); }
}

async function restoreOld(options, tx) {
  if (tx.database && resolve(tx.database.path) !== resolve(options.dbPath)) {
    throw Error('Pending transaction belongs to another database: ' + tx.database.path);
  }
  const restore = async () => {
    if (tx.database && tx.phase === 'db-applied' && !existsSync(tx.database.before)) {
      throw Error('Missing recovery database: ' + tx.database.before);
    }
    if (tx.database && existsSync(tx.database.before)) {
      await restoreDatabaseFile(tx.database.before, tx.database.path);
    }
  };
  if (tx.oldCurrent) await restart(options, true, restore);
  else await withIdleLock(options, restore);
  commitTransaction(options.tensaHome);
}

function integrationContext(options) {
  const { tensaHome, dataDir, pluginLinkPath } = options;
  const home = options.home ?? (tensaHome === getTensaHomeDir() ? homedir() : undefined);
  const link = pluginLinkPath ?? (home && join(home, '.gemini/config/plugins/tensa'));
  const { stateDir } = getDataPaths(dataDir, { home });
  const statePath = join(stateDir, 'install-integrations-v1.json');
  const suspendedPath = join(stateDir, suspendedCodexFile);
  const suspended = readIntegrationFile(suspendedPath);
  const before = readIntegrationFile(statePath);
  const state = before === null ? { version: 1 } : validateIntegrations(JSON.parse(before));
  const plugin = link && inspectPluginOwnership(link, tensaHome, undefined, state.antigravity);
  if (plugin?.ownership === 'conflict' && (pluginLinkPath || state.antigravity)) throw pluginConflict(link);
  const watch = link && (pluginLinkPath || ['created', 'borrowed'].includes(plugin.ownership));
  const pluginBefore = watch ? pluginSnapshot(link) : undefined;
  if (watch && (pluginBefore.dev !== (plugin.dev ?? null) || pluginBefore.ino !== (plugin.ino ?? null)))
    throw pluginConflict(link);
  return { home, link, statePath, before, state, suspendedPath, suspended, pluginLinkPath: watch ? link : undefined, pluginBefore,
    managePlugin: plugin?.ownership === 'created' || (!!pluginLinkPath && plugin.ownership === 'missing') };
}

const realPath = path => { try { return realpathSync(path); } catch { return path; } };

function planIntegrations(context, target, tx) {
  const { home, statePath, state, before, suspendedPath, suspended } = context;
  if (readIntegrationFile(statePath) !== before || readIntegrationFile(suspendedPath) !== suspended)
    throw Error('Integration manifest changed during upgrade');
  const files = [];
  const json = value => JSON.stringify(value, null, 2) + '\n';
  if (tx.pluginCreated && state.antigravity && tx.oldPlugin !== tx.expectedPlugin) {
    state.antigravity = { enabled: true, ownership: 'created', target: tx.expectedPlugin, dev: tx.pluginDev, ino: tx.pluginIno };
  }
  const hook = state.claudeHook;
  const supported = lstatSync(join(target, 'dist/claude-hook.mjs'), { throwIfNoEntry: false })?.isFile() === true;
  const wakes = supported && readFileSync(join(target, 'dist/claude-hook.mjs'), 'utf8').includes('TENSA_CLAUDE_REWAKE');
  function reconcileHook(hook, available, configPath, merge, resumeWake = false) {
    const suspend = hook && !available && !hook.suspendedForRollback;
    const resume = available && (hook?.suspendedForRollback || resumeWake);
    if (!suspend && !resume) return;
    if (!configPath) throw Error('Missing hook settings home');
    const path = realPath(configPath);
    const original = readIntegrationFile(path);
    const doc = JSON.parse(original?.replace(/^\uFEFF/, '').trim() || '{}');
    const merged = merge(doc, { prior: hook, command: hook.command, remove: suspend });
    const next = JSON.stringify(doc) === JSON.stringify(merged.settings) ? original : json(merged.settings);
    if (next !== original) files.push({ path, before: original, next });
    if (resume) {
      Object.assign(hook, merged.state);
      delete hook.suspendedForRollback;
    } else hook.suspendedForRollback = true;
    const digest = value => createHash('sha256').update(value ?? '').digest('hex');
    if (hook.digest === digest(original)) hook.digest = digest(next);
    else {
      delete hook.digest;
      delete hook.original;
      delete hook.originalHash;
    }
  }
  // Restore the prompt and wake together so recovery sees one before/after pair per file.
  const resumeWake = Boolean(hook && state.claudeRewakeSuspended && wakes);
  reconcileHook(hook, supported, home && join(home, '.claude/settings.json'), (doc, opts) => {
    const merged = mergeClaudeHooks(doc, { ...opts, priorRewake: state.claudeRewake, stopHook: hook.stopHook,
      wakes: resumeWake && !hook.stopHook });
    if (resumeWake) {
      if (merged.rewake) state.claudeRewake = merged.rewake;
      delete state.claudeRewakeSuspended;
    }
    return merged;
  }, resumeWake);
  const available = lstatSync(join(target, 'dist/codex-hook.mjs'), { throwIfNoEntry: false })?.isFile() === true;
  if (suspended !== null && available) {
    if (state.codexHook) throw Error('Conflicting Codex hook records');
    state.codexHook = suspendedCodexHook(suspended);
    files.push({ path: suspendedPath, before: suspended, next: null });
  }
  if (state.codexHook) {
    const { codexHome } = state.codexHook;
    reconcileHook(state.codexHook, available, join(codexHome, 'hooks.json'),
      (doc, opts) => mergeCodexHook(doc, { ...opts, codexHome }));
    if (!available) {
      if (suspended !== null) throw Error('Conflicting Codex hook records');
      files.push({ path: suspendedPath, before: null, next: json({ version: 1, codexHook: state.codexHook }) });
      delete state.codexHook;
    }
  }
  if (state.claudeRewake && !wakes) {
    if (!home) throw Error('Missing Claude settings home');
    // The version we go back to could not remove this hook. The next upgrade puts it back.
    const path = realPath(join(home, '.claude/settings.json'));
    const original = readIntegrationFile(path);
    if (!files.some(file => file.path === path) && original !== null) {
      const doc = JSON.parse(original.replace(/^\uFEFF/, '').trim() || '{}');
      const settings = removeRewake(structuredClone(doc), state.claudeRewake, hook);
      if (JSON.stringify(settings) !== JSON.stringify(doc)) {
        const next = json(settings), digest = value => createHash('sha256').update(value).digest('hex');
        files.push({ path, before: original, next });
        if (hook.digest === digest(original)) hook.digest = digest(next);
      }
    }
    delete state.claudeRewake;
    state.claudeRewakeSuspended = true;
  }
  if (JSON.stringify(state) !== JSON.stringify(before === null ? { version: 1 } : JSON.parse(before))) {
    const next = state.claudeHook || state.codexHook || state.antigravity ? json(state) : null;
    files.push({ path: statePath, before, next });
  }
  return files;
}

async function withLock(options, action) {
  const { tensaHome } = options;
  const unlock = acquireUpgradeLock(tensaHome);
  try {
    const pending = recoverPendingTransaction(tensaHome, { keepJournal: true });
    if (pending && pending.phase !== 'committed') await restoreOld(options, pending);
    if (pending?.pluginConflict) throw pluginConflict(pending.pluginLinkPath);
    options.integrations = integrationContext(options);
    ensurePrivateDir(join(tensaHome, 'versions'));
    return await action();
  } finally { unlock(); }
}

async function activate(options, targetVersionDir, version, database, replacement) {
  const { tensaHome, integrations } = options;
  const { pluginLinkPath, pluginBefore, managePlugin } = integrations;
  const cliLink = options.cliLink ?? (options.home || tensaHome === getTensaHomeDir()
    ? join(options.home || homedir(), '.local/bin/tensa') : undefined);
  const tx = swapVersionSymlinksAtomic({ tensaHome, targetVersionDir, version, pluginLinkPath,
    pluginBefore, managePlugin, planIntegrations: tx => planIntegrations(integrations, replacement || targetVersionDir, tx),
    database, cliLink, replacement, t: options.t });
  try {
    await restart(options, false, async () => {
      verifyPlugin(tx);
      if (database) {
        await copyDatabase(database.path, database.before);
        if (database.source) await restoreDatabaseFile(database.source, database.path, database.schema);
      }
      advanceTransaction(tensaHome, tx, 'db-applied');
    });
    verifyPlugin(tx);
  } catch (err) {
    options.backupDir ??= err.backupDir;
    if (err.rollback?.status === 'blocked') throw err;
    try {
      rollbackSymlinks({ tensaHome, tx, keepJournal: true });
      if (['owner-lock-unavailable', 'service-busy'].includes(err.code) && tx.phase === 'links-swapped' &&
          !options.stopRunningService && (!database || !existsSync(database.before))) {
        // The pre-transition drain or idle lock failed before any service or database change.
        commitTransaction(tensaHome);
      } else await restoreOld(options, tx);
    } catch (restoreError) {
      throw Object.assign(new AggregateError([err, restoreError], err.message + ' (old service recovery pending)'),
        { rollback: { status: 'incomplete', restored: false, failures: [restoreError.message] } });
    }
    if (tx.pluginConflict) err = pluginConflict(tx.pluginLinkPath);
    const backups = {
      ...(options.backupDir && { backupDir: options.backupDir }),
      ...(database && existsSync(database.before) && { databaseBackup: database.before })
    };
    Object.assign(err, backups);
    err.rollback = { status: 'rolled-back', restored: true, ...backups };
    throw err;
  }
  advanceTransaction(tensaHome, tx, 'service-verified');
  commitTransaction(tensaHome, tx);
  return { ok: true, version, currentDir: join(tensaHome, 'current'), targetVersionDir,
    ...(tx.cliWarning && { warnings: [tx.cliWarning] }),
    backupDir: options.backupDir, databaseBackup: database?.before, versionBackup: tx.versionBackup };
}

function readSmall(path) {
  if (statSync(path).size > 65536) throw Error('Release metadata exceeds limit');
  return readFileSync(path, 'utf8');
}

async function obtain(options, work, stagingDir) {
  const { fromTarball, version, expectedSha256, fetchImpl, env = process.env, t } = options;
  let tarballPath = fromTarball, manifest, checksumsText, bytes;
  if (fromTarball) {
    const dir = dirname(fromTarball);
    if (existsSync(join(dir, manifestName))) {
      const obj = JSON.parse(readSmall(join(dir, manifestName)));
      manifest = validateReleaseManifest(obj, Object.keys(obj.assets ?? {}).length === 1 ? { fragmentArch: process.arch } : {});
    }
    if (existsSync(join(dir, checksumName))) checksumsText = readSmall(join(dir, checksumName));
  } else {
    const { url, localOrigin } = endpoint(options);
    const systemProxyCache = createSystemProxyCache();
    const request = async (href, resource, maxBytes = 65536, timeoutMs = 30000) => {
      const response = await safeFetchBytes(href, { maxBytes, timeoutMs, fetchImpl, env, resource, systemProxyCache,
        allowLoopback: !!localOrigin && new URL(href).origin === localOrigin });
      if (response.status !== 200) throw Error('Unexpected HTTP status');
      return response.bytes;
    };
    const rawManifest = await request(url, 'manifest');
    let parsedManifest;
    try { parsedManifest = JSON.parse(rawManifest); }
    catch { throw Object.assign(Error(t('发布清单格式无效。')), { code: 'invalid-manifest' }); }
    manifest = validateReleaseManifest(parsedManifest, { localOrigin });
    if (version && version !== manifest.version) throw Error('Release version mismatch');
    const asset = manifest.assets[arch];
    checksumsText = (await request(new URL(checksumName, asset.url), 'checksums')).toString();
    bytes = await request(asset.url, 'tarball', asset.size, 180000);
    if (!options.dryRun) {
      tarballPath = join(work, asset.file);
      writeFileSync(tarballPath, bytes, { flag: 'wx', mode: 0o600 });
    }
  }
  const asset = manifest?.assets[arch];
  const expectedFileName = asset?.file ?? basename(tarballPath);
  const sha256 = expectedSha256?.toLowerCase() ?? asset?.sha256.toLowerCase() ??
    (checksumsText && checksumFor(checksumsText, expectedFileName));
  if (!sha256 || (asset && sha256 !== asset.sha256.toLowerCase())) throw Error('Missing or conflicting SHA256');
  if (options.dryRun) {
    if (!bytes) {
      const stat = statSync(tarballPath);
      if (!stat.isFile() || stat.size > MAX_ARCHIVE) throw Error('Invalid archive size');
      bytes = readFileSync(tarballPath);
    }
    if (asset && bytes.length !== asset.size) throw Error('Asset size mismatch');
    if (createHash('sha256').update(bytes).digest('hex') !== sha256 ||
        (checksumsText != null && checksumFor(checksumsText, expectedFileName) !== sha256)) throw Error('SHA256 mismatch');
    const { files, readEntry } = inspectTarArchive(bytes);
    for (const name of ['bin/tensa.mjs', 'scripts/universal.mjs', 'dist/mcp-server.mjs', 'dist/db-worker.mjs',
      'dist/mac-agent-bridge.mjs', 'sidecars/core/main.mjs', 'dist/build-manifest.json', 'package.json']) {
      if (!files.get(name)?.size) throw Error('L1 missing or empty archive entry: ' + name);
    }
    if (!(files.get('bin/tensa.mjs').mode & 0o100)) {
      throw Error('L1 bin/tensa.mjs is not executable');
    }
    if (process.platform === 'darwin' && (!files.get('dist/peercred.node')?.size ||
        !files.get('dist/tensa-launcher')?.size || !(files.get('dist/tensa-launcher').mode & 0o100))) {
      throw Error('L2 invalid native archive entries');
    }
    const metadataJson = name => {
      const data = readEntry(name);
      if (data.length > 65536) throw Error('Release metadata exceeds limit');
      try { return JSON.parse(data); }
      catch {
        throw Object.assign(Error(t('安装包元数据格式无效。')), { code: 'invalid-release-metadata' });
      }
    };
    checkManagedEntry(options, name => readEntry(name), files.has('scripts/run-node.sh'));
    const build = metadataJson('dist/build-manifest.json');
    checkIdentity(build, metadataJson('package.json'), version, manifest);
    return { manifest, build, sha256 };
  }
  if (asset && statSync(tarballPath).size !== asset.size) throw Error('Asset size mismatch');
  verifyAndExtractTarball({ tarballPath, expectedSha256: sha256, checksumsText, expectedFileName, stagingDir });
  return { stagingDir, sha256, manifest };
}

function verifyRuntime(manifest) {
  function requireVersion(actual, minimum, label) {
    const [major, minor = 0, patch = 0] = actual.split('.').map(Number);
    const [a, b = 0, c = 0] = minimum.split('.').map(Number);
    if (major < a || (major === a && (minor < b || (minor === b && patch < c)))) {
      throw Error('Release requires ' + label + ' ' + minimum);
    }
  }
  requireVersion(process.versions.node, manifest.minNode, 'Node');
  if (process.platform === 'darwin') {
    const macOS = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
    requireVersion(macOS, manifest.minMacOS, 'macOS');
  }
}

function checkIdentity(build, pkg, requested, manifest) {
  const version = releaseVersion(build.version);
  if (typeof build.buildId !== 'string' || !build.buildId.trim() || build.hostsysAbi !== 1 ||
      !Number.isSafeInteger(build.bridgeProtocol) || build.bridgeProtocol < 1 ||
      (requested && requested !== version) || (manifest && (manifest.version !== version ||
      manifest.buildId !== build.buildId || manifest.hostsysAbi !== build.hostsysAbi))) throw Error('Release identity mismatch');
  if (pkg.version !== version) throw Error('Package version mismatch');
  for (const key of ['buildId', 'hostsysAbi']) {
    if (Object.hasOwn(pkg, key) && pkg[key] !== build[key]) throw Error('Package identity mismatch');
  }
  return version;
}

function inspectPayload(pluginRoot, requested, manifest, { dryRun, probeAbi, t } = {}) {
  if (manifest) verifyRuntime(manifest);
  const l1 = verifyLayer1CoreJs({ pluginRoot });
  if (!l1.ok) throw Error('L1 release check failed');
  const universalPath = join(pluginRoot, 'scripts/universal.mjs');
  if (!existsSync(universalPath) || !statSync(universalPath).size) throw Error('L1 missing scripts/universal.mjs');
  const cliMode = statSync(join(pluginRoot, 'bin/tensa.mjs')).mode;
  if (!(cliMode & 0o100)) throw Error('L1 bin/tensa.mjs is not executable');
  let build, pkg;
  try {
    build = readJson(join(pluginRoot, 'dist/build-manifest.json'));
    pkg = readJson(join(pluginRoot, 'package.json'));
  } catch {
    throw Object.assign(Error(t('安装包元数据格式无效。')), { code: 'invalid-release-metadata' });
  }
  const version = checkIdentity(build, pkg, requested, manifest);
  const l2 = verifyLayer2MacNative({ pluginRoot, ...(dryRun && { skipAbiProbe: true, probeAbi }) });
  if (!l2.ok) throw Error('L2 release check failed: ' + [...l2.missing, ...l2.problems].join(', '));
  return { version, minSchemaVersion: Number.isSafeInteger(build.minSchemaVersion) && build.minSchemaVersion > 0 ? build.minSchemaVersion : null };
}

async function accessibility(result, { dataDir, home, t, geminiHost = false, probeNativeAx }) {
  try {
    if (probeNativeAx === false) return;
    const settingsPath = getDataPaths(dataDir, home ? { home } : undefined).settingsJson;
    const cfg = existsSync(settingsPath) && readJson(settingsPath).platforms?.['gemini-desktop'];
    const geminiIntent = process.platform === 'darwin' && cfg?.enabled !== false
      && (geminiHost || cfg?.hostMode === 'builtin');
    if (!probeNativeAx && !geminiIntent) return;
    const probe = typeof probeNativeAx === 'function' ? probeNativeAx : probeNativeAccessibilityPostUpgrade;
    const status = await probe(result.currentDir);
    if (status?.ok && status.axTrusted === false) {
      result.accessibilityWarning = t('如果 Gemini 任务提示没有辅助功能权限：在「系统设置 → 隐私与安全性 → 辅助功能」中，将 node（Tensa 的后台进程）的开关关闭再打开一次。');
    }
  } catch { /* A diagnostic failure must not turn a committed upgrade into a failure. */ }
}

function treeDigest(root) {
  const hash = createHash('sha256');
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      if (dir === root && name === metadata) continue;
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile() && stat.nlink === 1) {
        hash.update(JSON.stringify([path.slice(root.length), stat.mode & 0o111, stat.size]));
        hash.update(readFileSync(path));
      } else throw Error('Unsafe version entry');
    }
  }
  visit(root);
  return hash.digest('hex');
}

function schemaLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw Object.assign(Error('Missing minSchemaVersion metadata'), { code: 'missing-min-schema-version' });
  }
  return value;
}

function databasePlan({ dbPath, restoreDbBackup, tensaHome }, limit) {
  if (!existsSync(dbPath)) return;
  const current = dbSchema(dbPath);
  if (current <= 0 || current === limit) return;
  if (current < limit) return { path: resolve(dbPath), upgradeBackup: true,
    before: join(tensaHome, 'pre-upgrade-' + randomUUID() + '.db') };
  const schema = restoreDbBackup && existsSync(restoreDbBackup) ? dbSchema(restoreDbBackup) : 0;
  if (schema < 1 || schema > limit) {
    throw Object.assign(Error('A compatible database backup is required'), { code: 'schema-downgrade-blocked' });
  }
  return { schema, source: resolve(restoreDbBackup), path: resolve(dbPath),
    before: join(tensaHome, 'pre-rollback-' + randomUUID() + '.db') };
}

function checkManagedEntry(options, readEntry, launcher) {
  const recorded = readRuntimeRecord(options);
  let managed = recorded?.kind === 'managed';
  if (!recorded) {
    try { managed = readJson(join(options.tensaHome, 'current', metadata)).runtime?.kind === 'managed'; } catch {}
  }
  if (!managed) return;
  const header = launcher && readEntry('bin/tensa.mjs')?.toString().split('\n\n', 1)[0];
  if (!launcher || !header?.startsWith('#!/bin/sh\n') || !header.includes('exec /bin/sh') ||
      !header.includes('/scripts/run-node.sh')) {
    const { t } = options;
    throw Object.assign(Error(t('这个版本需要系统另外安装 Node。请保留当前版本，或选择支持自带 Node 的版本。')),
      { code: 'managed-runtime-required' });
  }
}

function checkInstalledEntry(options, target) {
  const file = name => lstatSync(join(target, name), { throwIfNoEntry: false })?.isFile();
  checkManagedEntry(options, name => file(name) ? readFileSync(join(target, name)) : null, file('scripts/run-node.sh'));
}

function releaseOptions(options) {
  const tensaHome = resolve(options.tensaHome ?? getTensaHomeDir(options.home));
  const defaultDir = options.home && options.home !== homedir() ? getDefaultPluginDataDir(options.home) : undefined;
  const dbPath = options.dbPath ?? getDataPaths(options.dataDir ?? defaultDir, { home: options.home }).stateDb;
  const parent = dirname(resolve(dbPath));
  const dataDir = options.dataDir ?? (basename(parent) === 'state' ? dirname(parent) : parent);
  return { ...options, tensaHome, dbPath, dataDir, t: options.t ?? createCliTranslator(options) };
}

function inspectInstalled(target, version, options) {
  if (!lstatSync(target).isDirectory()) throw Error('Invalid version directory');
  const record = readJson(join(target, metadata));
  if (!/^[a-f0-9]{64}$/.test(record.sha256) || (record.treeSha256 && treeDigest(target) !== record.treeSha256)) {
    throw Object.assign(Error('Installed version digest mismatch'), { code: 'integrity-check-failed' });
  }
  const build = inspectPayload(target, version, undefined, options);
  if (build.minSchemaVersion && build.minSchemaVersion !== record.minSchemaVersion) throw Error('Schema metadata mismatch');
  return record;
}

export async function upgradeRelease(options = {}) {
  options = releaseOptions(options);
  const { tensaHome, dryRun } = options;
  // `replaceVersion` only swaps the version directory. `force` also overrides user-edited files.
  const replace = options.force || options.replaceVersion;
  const pending = dryRun && pendingDryRun(tensaHome, 'upgrade', options);
  if (pending) return pending;
  if (options.pluginLinkPath || options.home || tensaHome === getTensaHomeDir()) {
    assertPluginUpgradeable(options.home, options.pluginLinkPath, options);
  }
  const version = options.version && options.version !== 'latest' ? releaseVersion(options.version.replace(/^v/, '')) : undefined;
  options.version = version;
  if (dryRun) {
    const { build, manifest, sha256 } = await obtain(options);
    if (manifest) verifyRuntime(manifest);
    const target = join(tensaHome, 'versions', releaseVersion(build.version));
    if (!replace && lstatSync(target, { throwIfNoEntry: false }) &&
        inspectInstalled(target, build.version, options).sha256 !== sha256) throw Error('Version already exists with a different digest');
    const limit = schemaLimit(manifest?.minSchemaVersion ?? build.minSchemaVersion);
    if (build.minSchemaVersion && build.minSchemaVersion !== limit) throw Error('Schema metadata mismatch');
    databasePlan(options, limit);
    return { ok: true, action: 'upgrade', dryRun: true, version: releaseVersion(build.version) };
  }
  return withLock(options, async () => {
    const stagingDir = mkdtempSync(join(tensaHome, 'versions', '.payload-'));
    const work = mkdtempSync(join(tensaHome, '.upgrade-'));
    try {
      const { manifest, sha256 } = await obtain(options, work, stagingDir);
      checkInstalledEntry(options, stagingDir);
      const build = inspectPayload(stagingDir, version, manifest, { t: options.t });
      const limit = schemaLimit(manifest?.minSchemaVersion ?? build.minSchemaVersion);
      if (build.minSchemaVersion && build.minSchemaVersion !== limit) throw Error('Schema metadata mismatch');
      const database = databasePlan(options, limit);
      const target = join(tensaHome, 'versions', build.version);
      const existing = lstatSync(target, { throwIfNoEntry: false });
      const treeSha256 = treeDigest(stagingDir);
      if (existing && !replace) {
        if (!existing.isDirectory() || inspectInstalled(target, build.version, options).sha256 !== sha256 ||
            treeDigest(target) !== treeSha256) throw Error('Version already exists with a different digest');
      } else {
        atomicJson(join(stagingDir, metadata), { sha256, treeSha256, minSchemaVersion: limit });
        freezeVersionDir(stagingDir);
        if (!existing) moveVersion(stagingDir, target);
      }
      const result = await activate(options, target, build.version, database, existing && replace ? stagingDir : undefined);
      // The upgrade is already committed, so a cleanup problem must not turn it into a failure.
      const warnings = result.warnings || [];
      try {
        result.pruned = pruneSupersededReleases(tensaHome, { keep: [result.versionBackup, result.databaseBackup],
          pluginLinkPath: options.integrations.link, warnings, t: options.t });
      } catch {
        const { t } = options;
        warnings.push(t('旧版本清理未完成，已保留未检查的目录。'));
      }
      if (warnings.length) result.warnings = warnings;
      await accessibility(result, options);
      return result;
    } finally {
      if (existsSync(stagingDir)) removeStagingDir(stagingDir);
      removeStagingDir(work);
    }
  });
}

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const VERSION_ENTRY_RE = new RegExp(`^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+?)?(?:\\.(?:backup|failed)-${UUID})?$`);
const DB_SNAPSHOT_RE = new RegExp(`^pre-(?:upgrade|rollback)-${UUID}\\.db$`);
const KEEP_DB_SNAPSHOTS = 2;

/** Remove only files this updater created. Keeps current, previous, the newest snapshots and `keep`. */
export function pruneSupersededReleases(tensaHome, { keep = [], pluginLinkPath, warnings = [], env, home, t = createCliTranslator({ env, home }) } = {}) {
  const removed = [];
  const versions = join(tensaHome, 'versions');
  const kept = new Set(keep.filter(Boolean).map(path => resolve(path)));
  for (const link of ['current', 'previous']) {
    const path = join(tensaHome, link);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) kept.add(resolve(tensaHome, readlinkSync(path)));
  }
  if (pluginLinkPath && lstatSync(pluginLinkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const real = realpathSync(pluginLinkPath);
    const root = realpathSync(versions);
    if (real.startsWith(root + '/')) kept.add(join(versions, real.slice(root.length + 1).split('/')[0]));
  }
  const drop = path => {
    try { removeStagingDir(path); removed.push(path); } catch { /* Retried after the next upgrade. */ }
  };
  if (lstatSync(versions, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(versions, { withFileTypes: true })) {
      const path = join(versions, entry.name);
      if (!entry.isDirectory() || kept.has(path) || !VERSION_ENTRY_RE.test(entry.name)) continue;
      try {
        const file = join(path, metadata);
        const names = readdirSync(path);
        if (!names.length) {
          rmdirSync(path);
          removed.push(path);
          continue;
        }
        if (lstatSync(join(path, '.git'), { throwIfNoEntry: false }) || !lstatSync(file).isFile()) throw Error();
        const record = readJson(file);
        schemaLimit(record.minSchemaVersion);
        const metadataOnly = names.length === 1 && names[0] === metadata;
        const hasTree = record.treeSha256 !== undefined;
        const verifiedTree = typeof record.treeSha256 === 'string' && /^[a-f0-9]{64}$/.test(record.treeSha256) &&
          record.treeSha256 === treeDigest(path);
        if (typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256) ||
            (hasTree ? !verifiedTree : !metadataOnly)) throw Error();
        drop(path);
      } catch { warnings.push(t`已保留无法验证归属的版本目录 ${path}`); }
    }
  }
  const snapshots = readdirSync(tensaHome, { withFileTypes: true })
    .filter(entry => entry.isFile() && DB_SNAPSHOT_RE.test(entry.name))
    .map(entry => join(tensaHome, entry.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const path of snapshots.slice(KEEP_DB_SNAPSHOTS)) if (!kept.has(path)) drop(path);
  return removed;
}

export async function rollbackRelease(options = {}) {
  options = releaseOptions(options);
  const { tensaHome, toVersion, dryRun, t } = options;
  const versions = join(tensaHome, 'versions');
  const pending = dryRun && pendingDryRun(tensaHome, 'rollback', options);
  if (pending) return pending;
  function failure(code, message) {
    const installedVersions = existsSync(versions) ? readdirSync(versions, { withFileTypes: true })
      .filter(entry => {
        try { return entry.isDirectory() && releaseVersion(entry.name); } catch { return false; }
      }).map(entry => entry.name).sort() : [];
    return { ok: false, action: 'rollback', dryRun: !!dryRun, code, message, installedVersions };
  }
  async function rollback() {
    const previous = join(tensaHome, 'previous');
    if (!toVersion && !lstatSync(previous, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return failure('no-previous-version', t('没有上一版本，可用 --to 指定已安装版本。'));
    }
    const target = toVersion ? join(versions, releaseVersion(toVersion.replace(/^v/, '')))
      : resolve(tensaHome, readlinkSync(previous));
    if (dirname(target) !== versions || !lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
      return failure('version-not-installed', t('目标版本未安装。'));
    }
    const version = releaseVersion(basename(target));
    const current = join(tensaHome, 'current');
    if (existsSync(current) && realpathSync(current) === realpathSync(target)) {
      return failure('already-current', t('当前已在使用该版本。'));
    }
    try { checkInstalledEntry(options, target); }
    catch (error) {
      if (error.code === 'managed-runtime-required') return failure(error.code, error.message);
      throw error;
    }
    const record = existsSync(join(target, metadata)) ? readJson(join(target, metadata)) : null;
    const limit = schemaLimit(record?.minSchemaVersion);
    inspectInstalled(target, version, options);
    const database = databasePlan(options, limit);
    if (dryRun) return { ok: true, action: 'rollback', dryRun: true, version };
    const result = await activate(options, target, version, database);
    await accessibility(result, options);
    return result;
  }
  return dryRun ? rollback() : withLock(options, rollback);
}
