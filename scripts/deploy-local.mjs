#!/usr/bin/env node
// Deploys this checkout to the service on this Mac: test, package, switch, run real tasks, and put the
// previous build back when anything is not proven to work.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { formatCliError } from '../src/cli/errors.mjs';
import { acquireUpgradeLock, atomicJson } from '../src/cli/transaction.mjs';
import { runningAppVersion } from '../src/backends/gemini-desktop/desktop-preflight.mjs';
import { DEFAULT_LAUNCH_LABEL, getTensaHomeDir } from '../src/shared/constants.mjs';
import { acceptInstalled, cleanHostEnv, formatStep, installedStateDb } from './live-acceptance.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const KEEP = 3;
// Longer than the 60 minute limit of a Gemini task, so the way back always gets its turn.
const BUSY_LIMIT_MS = 70 * 60_000, BUSY_POLL_MS = 15_000;
const fail = (code, message, extra) => { throw Object.assign(Error(message), { code, ...extra }); };
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

export function createStore(dir) {
  const path = join(dir, 'state.json');
  return {
    dir,
    read() {
      try { return JSON.parse(readFileSync(path, 'utf8')); }
      catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
    },
    write(state) { atomicJson(path, state); },
    archive(record) { return join(dir, `${record.sha256}.tar.gz`); },
    usable(record) {
      return Boolean(record?.sha256) && existsSync(this.archive(record)) && sha256(this.archive(record)) === record.sha256;
    },
    add(pkg) {
      if (!this.usable(pkg)) copyFileSync(pkg.file, this.archive(pkg));
      if (!this.usable(pkg)) fail('archive-mismatch', '保存的安装包与刚打的包不一致。');
    },
    prune(state) {
      const keep = new Set([state.pending, state.current, ...(state.history || [])].filter(Boolean).map(r => basename(this.archive(r))));
      for (const name of readdirSync(dir)) if (/^[a-f0-9]{64}\.tar\.gz$/.test(name) && !keep.has(name)) rmSync(join(dir, name));
    }
  };
}

// The installer runs as a separate command, so only its printed message is left. That text is translated.
const printed = (err, code) => String(err?.message).includes(formatCliError({ code }));
const isBusy = err => printed(err, 'service-busy') ||
  /busy|owner\.lock|owner-lock-unavailable|already in progress/i.test(`${err?.code} ${err?.message}`);
const isConflict = err => printed(err, 'file-conflict') || /File conflict/.test(err?.message);

async function isLive(deps, record) {
  const live = await deps.live();
  return live.sha256 === record.sha256 && live.buildId === record.buildId;
}

/**
 * Installs one archive and confirms that exactly this archive answers. Waits while tasks are running.
 * A killed upgrade can leave managed files half written, which looks like a user edit. Only the way
 * back may repair those, and the installer keeps a backup of every file it replaces.
 */
async function switchTo(deps, record, { repair = false } = {}) {
  let force = false;
  const deadline = deps.clock() + BUSY_LIMIT_MS;
  for (let told = false; ; told = true) {
    try { await deps.install(deps.store.archive(record), { force }); break; }
    catch (err) {
      if (repair && !force && isConflict(err)) {
        deps.log(`${err.message.trim().split('\n').pop()}\n先备份再恢复这些文件。`);
        force = true;
        continue;
      }
      if (!isBusy(err) || deps.clock() >= deadline) throw err;
      if (!told) deps.log('正式服务还有任务在运行，等它们结束…');
      await deps.sleep(BUSY_POLL_MS);
    }
  }
  if (!await isLive(deps, record)) fail('wrong-build', `切换后运行的不是 ${record.buildId}。`);
}

/** An unfinished deployment means an unproven build may be live. Put the accepted one back first. */
export async function recover(deps) {
  deps.assertOwned();
  const state = deps.store.read();
  if (!state.pending) return false;
  if (!deps.store.usable(state.current)) fail('no-rollback-archive', '上次部署没有完成，而且找不到可换回的安装包。请先手动确认服务状态。');
  deps.log(`上次部署没有完成，先换回 ${state.current.buildId}。`);
  // The installer may outlive a killed deployment and still switch versions. Let it finish first.
  const interrupted = await deps.settleInstaller();
  if (interrupted || !await isLive(deps, state.current)) await switchTo(deps, state.current, { repair: true });
  deps.store.write({ ...state, pending: null });
  return true;
}

export async function deploy(deps) {
  const { store, log } = deps;
  await recover(deps);
  const before = deps.source();
  if (before.dirty) fail('dirty-worktree', '有未提交的改动。请先提交，部署的内容必须能对应到一个提交。');
  const state = store.read();
  if (!store.usable(state.current)) fail('no-rollback-archive', '没有可换回的安装包，不能部署。');
  if (!await isLive(deps, state.current)) {
    fail('live-drifted', `正在运行的不是上次验收的 ${state.current.buildId}，可能被别的方式升级过。确认后可用 rollback 换回它。`);
  }
  if (state.current.commit === before.commit) return { ok: true, unchanged: true, buildId: state.current.buildId };

  log(`打包 ${before.commit.slice(0, 7)}…`);
  const pkg = { ...await deps.package(), commit: before.commit };
  // An older build cannot open a newer database, so the automatic way back would be gone.
  if (state.current.schema !== pkg.schema) {
    fail('schema-change', `数据库结构从 ${state.current.schema} 变为 ${pkg.schema}，不能自动换回。请按发布流程单独升级。`);
  }
  log('运行完整测试…');
  await deps.test();
  const after = deps.source();
  if (after.dirty || after.commit !== before.commit) fail('source-changed', '测试期间代码变了，请重新部署。');
  if (sha256(pkg.file) !== pkg.sha256) fail('archive-mismatch', '测试期间安装包变了，请重新部署。');

  store.add(pkg);
  const record = { sha256: pkg.sha256, buildId: pkg.buildId, version: pkg.version, schema: pkg.schema, commit: pkg.commit };
  store.write({ ...state, pending: record });
  let failure, acceptance, next;
  try {
    log(`切换到 ${pkg.buildId}…`);
    await switchTo(deps, record);
    const { epoch } = await deps.live();
    const gemini = deps.geminiVersion();
    log('真实运行：新任务、续聊、贴图、连接文件夹…');
    acceptance = await deps.accept();
    if (!acceptance.ok) fail('acceptance-failed', acceptance.timedOut ? '真实运行超时，没有等到全部结果。' : '真实运行没有通过。', { acceptance });
    // The epoch grows with every start, so a detour through another version is visible too.
    if (!await isLive(deps, record) || (await deps.live()).epoch !== epoch) fail('live-changed', '验收期间服务重启过或换过版本，结果不能算数。');
    next = { current: { ...record, acceptedAt: deps.now(), gemini, steps: acceptance.steps },
      history: [state.current, ...(state.history || [])].slice(0, KEEP - 1), pending: null };
    store.write(next);
  } catch (err) { failure = err; }

  const saved = failure && next ? store.read() : null;
  if (saved && !saved.pending && saved.current?.commit === record.commit && saved.current.sha256 === record.sha256) {
    log(`部署已完成，但保存记录时有警告：${failure.message}`);
    failure = null;
  }
  if (failure) {
    log(`${failure.message} 正在换回 ${state.current.buildId}…`);
    try {
      if (!await isLive(deps, state.current)) await switchTo(deps, state.current, { repair: true });
      store.write({ ...state, pending: null, lastFailure: { ...record, code: failure.code || 'failed', at: deps.now(), steps: failure.acceptance?.steps } });
    } catch (err) {
      // `pending` stays, so the next run starts with the recovery.
      fail('rollback-failed', `换回失败：${err.message}`, { cause: failure });
    }
    failure.rolledBack = true;
    throw failure;
  }
  try { store.prune(next); } catch (err) { log(`旧安装包没有清理干净：${err.message}`); }
  return { ok: true, buildId: pkg.buildId, steps: acceptance.steps };
}

/** Returns to the accepted build when something else is running, otherwise to the one before it. */
export async function rollback(deps) {
  if (await recover(deps)) return { ok: true, buildId: deps.store.read().current.buildId };
  const state = deps.store.read();
  if (deps.store.usable(state.current) && !await isLive(deps, state.current)) {
    deps.store.write({ ...state, pending: state.current });
    await switchTo(deps, state.current);
    deps.store.write({ ...state, pending: null });
    return { ok: true, buildId: state.current.buildId };
  }
  const [target, ...rest] = state.history || [];
  if (!deps.store.usable(target)) fail('no-rollback-archive', '没有更早的安装包可以换回。');
  deps.store.write({ ...state, pending: target });
  await switchTo(deps, target);
  deps.store.write({ current: target, history: rest, pending: null });
  return { ok: true, buildId: target.buildId };
}

/** Registers the archive that is already installed as the one to fall back to. Used once. */
export async function adopt(deps) {
  deps.assertOwned();
  const state = deps.store.read();
  if (state.current || state.pending) fail('already-adopted', '已经登记过基准版本。');
  const pkg = await deps.packaged();
  if (!await isLive(deps, pkg)) fail('wrong-build', `正在运行的不是 ${pkg.buildId} 这个安装包，不能登记为基准。`);
  deps.store.add(pkg);
  const { sha256: digest, buildId, version, schema } = pkg;
  // The archive does not say which commit it came from, so the next deployment always runs in full.
  deps.store.write({ current: { sha256: digest, buildId, version, schema, commit: null }, history: [], pending: null });
  return { ok: true, buildId };
}

function run(command, args, { env = cleanHostEnv(), inherit = false, timeout = 0 } = {}) {
  const res = spawnSync(command, args, { cwd: ROOT, env, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    fail('command-failed', `${basename(command)} ${args[0]} 失败（退出码 ${res.status}）。\n${(res.stderr || res.stdout || '').trim().slice(-2000)}`);
  }
  return res.stdout || '';
}

export { runningAppVersion };

/** The plugin link and the registered service must both be the managed installation. */
export function assertOwnedInstall({ home = homedir(), tensaHome = getTensaHomeDir(home) } = {}) {
  const plugin = join(home, '.gemini/config/plugins/tensa'), current = join(tensaHome, 'current');
  if (!lstatSync(plugin, { throwIfNoEntry: false })?.isSymbolicLink() || resolve(dirname(plugin), readlinkSync(plugin)) !== current) {
    fail('plugin-not-linked', `插件目录没有指向 ${current}，不能用这条命令。请先完成一次性切换。`);
  }
  const plist = join(home, 'Library/LaunchAgents', `${DEFAULT_LAUNCH_LABEL}.plist`);
  if (!existsSync(plist) || !readFileSync(plist, 'utf8').includes(`<string>${join(current, 'sidecars/core/main.mjs')}</string>`)) {
    fail('service-not-managed', '后台服务不是由托管目录提供的，不能用这条命令。');
  }
}

export function realDeps({ home = homedir() } = {}) {
  const tensaHome = getTensaHomeDir(home);
  const cli = join(ROOT, 'bin/tensa.mjs'), out = join(ROOT, 'release/local');
  const dir = join(tensaHome, 'local-deploy');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  function packaged() {
    const manifest = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8'));
    const asset = Object.values(manifest.assets)[0];
    return { file: join(out, asset.file), sha256: asset.sha256, buildId: manifest.buildId, version: manifest.version, schema: manifest.minSchemaVersion };
  }
  return {
    store: createStore(dir),
    log: text => console.log(text),
    now: () => new Date().toISOString(),
    clock: Date.now,
    sleep: ms => new Promise(done => setTimeout(done, ms)),
    assertOwned: () => assertOwnedInstall({ home, tensaHome }),
    source: () => ({ commit: run('git', ['rev-parse', 'HEAD']).trim(), dirty: Boolean(run('git', ['status', '--porcelain']).trim()) }),
    packaged,
    package() {
      rmSync(out, { recursive: true, force: true });
      run(process.execPath, ['scripts/build.mjs', '--require-gemini-native']);
      run(process.execPath, ['scripts/package-release.mjs', '--out', out]);
      return packaged();
    },
    test() {
      const files = readdirSync(join(ROOT, 'tests')).filter(name => name.endsWith('.test.mjs')).map(name => 'tests/' + name);
      run(process.execPath, ['--test', '--test-concurrency=4', '--test-reporter=dot', ...files], { timeout: 20 * 60_000 });
      run(process.execPath, ['scripts/smoke-release.mjs', '--tarball', packaged().file], { timeout: 5 * 60_000 });
    },
    async settleInstaller() {
      for (let release; !release; ) {
        try { release = acquireUpgradeLock(tensaHome); release(); }
        catch (err) {
          if (err.code !== 'upgrade-locked') throw err;
          await new Promise(done => setTimeout(done, 1000));
        }
      }
      return existsSync(join(tensaHome, 'transaction.json'));
    },
    install(file, { force = false } = {}) {
      const version = JSON.parse(run('/usr/bin/tar', ['-xOzf', file, 'package.json'])).version;
      const plist = readFileSync(join(home, 'Library/LaunchAgents', `${DEFAULT_LAUNCH_LABEL}.plist`), 'utf8');
      run(process.execPath, [cli, 'upgrade', '--from', file, '--sha256', basename(file).split('.')[0],
        // Local builds usually keep the version number. User-edited files are still never overwritten.
        ...(existsSync(join(tensaHome, 'versions', version)) ? [force ? '--force' : '--replace-version'] : []),
        ...(/<key>KeepAlive<\/key>\s*<true\s*\/>/.test(plist) ? ['--gemini-host'] : [])], { timeout: 120_000 });
    },
    live() {
      let digest = '';
      try { digest = JSON.parse(readFileSync(join(tensaHome, 'current/.tensa-release.json'), 'utf8')).sha256; } catch {}
      const { health } = JSON.parse(run(process.execPath, [cli, 'status', '--json']));
      return { sha256: digest, buildId: health?.buildId ?? '', epoch: health?.ownerEpoch ?? null };
    },
    accept: () => acceptInstalled({ stateDb: installedStateDb(home), log: step => console.log(formatStep(step)) }),
    geminiVersion() {
      try {
        const [app] = run('/usr/bin/lsappinfo', ['find', 'bundleid=com.google.GeminiMacOS']).trim().split('\n');
        return app ? runningAppVersion(run('/usr/bin/lsappinfo', ['info', app])) : null;
      } catch { return null; }
    }
  };
}

if (import.meta.main) {
  const [action = 'deploy', ...extra] = process.argv.slice(2);
  if (extra.length || !['deploy', 'rollback', 'adopt', 'status'].includes(action)) {
    console.error('用法：npm run deploy:local [-- rollback | adopt | status]');
    process.exit(64);
  }
  const deps = realDeps();
  if (action === 'status') console.log(JSON.stringify(deps.store.read(), null, 2));
  else {
    let release;
    try {
      release = acquireUpgradeLock(deps.store.dir);
      const result = await { deploy, rollback, adopt }[action](deps);
      console.log(result.unchanged ? `内容没有变化，仍在运行 ${result.buildId}。` : `完成，正在运行 ${result.buildId}。`);
    } catch (err) {
      console.error(`未完成：${err.message}${err.rolledBack ? '\n已换回原来的版本。' : ''}`);
      process.exitCode = 1;
    } finally { release?.(); }
  }
}
