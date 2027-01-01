import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { runCli } from '../bin/tensa.mjs';
import { formatCliError, CliError } from '../src/cli/errors.mjs';
import {
  formatBundleSummary,
  formatDoctorResult,
  formatHelp,
  formatInstallResult,
  formatRollbackResult,
  formatStatusResult,
  formatUninstallResult,
  formatUnsupportedPlatform,
  formatUpdateCheckResult,
  formatUpgradeResult
} from '../src/cli/format.mjs';
import { runWait } from '../src/cli/wait.mjs';
import { createDesktopNotifier } from '../src/core/notifications.mjs';
import { createCliTranslator, getCliLocale } from '../src/i18n/cli.mjs';
import { resolveCliLocale, resolveNotificationLocale } from '../src/i18n/locale.mjs';
import { parseAppleLanguages, readSettingsUiLanguage, readMacPreferredLanguages } from '../src/i18n/system-locale.mjs';
import { explainFailure, failureHint } from '../src/shared/failure-guide.mjs';
import { formatNetworkErrorCliLines, localizedNetworkCopy, NetworkError } from '../src/shared/network-error.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const HAS_CJK = /[\u4e00-\u9fff]/;

function tempDir(t, prefix = 'tensa-i18n-cli-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStream() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); return true; },
    read() { return buf; }
  };
}

test('CLI locale precedence: TENSA_LANG > settings.json > LC_ALL > LC_MESSAGES > LANG > AppleLanguages > en', t => {
  const home = tempDir(t);
  const dataDir = join(home, 'data');
  const settingsPath = join(dataDir, 'state', 'settings.json');
  mkdirSync(dirname(settingsPath), { recursive: true });

  // 1. TENSA_LANG overrides everything
  writeFileSync(settingsPath, JSON.stringify({ global: { uiLanguage: 'zh-CN' } }));
  assert.equal(getCliLocale({
    env: { TENSA_LANG: 'en', TENSA_DATA_DIR: dataDir, LC_ALL: 'zh_CN.UTF-8' },
    home,
    systemLanguages: ['zh-Hans-CN']
  }).language, 'en');

  // 2. Explicit settings.json overrides LC_ALL / LC_MESSAGES / LANG
  writeFileSync(settingsPath, JSON.stringify({ global: { uiLanguage: 'zh-CN' } }));
  assert.equal(getCliLocale({
    env: { TENSA_DATA_DIR: dataDir, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' },
    home,
    systemLanguages: ['en-US']
  }).language, 'zh');

  writeFileSync(settingsPath, JSON.stringify({ global: { uiLanguage: 'en' } }));
  assert.equal(getCliLocale({
    env: { TENSA_DATA_DIR: dataDir, LC_ALL: 'zh_CN.UTF-8', LANG: 'zh_CN.UTF-8' },
    home,
    systemLanguages: ['zh-Hans-CN']
  }).language, 'en');

  // 3. <=1.4.0 settings.json without uiLanguage defaults to zh-CN
  writeFileSync(settingsPath, JSON.stringify({ global: { maxConcurrent: 4 } }));
  assert.equal(readSettingsUiLanguage({ env: { TENSA_DATA_DIR: dataDir }, home }), 'zh-CN');
  assert.equal(getCliLocale({
    env: { TENSA_DATA_DIR: dataDir, LANG: 'en_US.UTF-8' },
    home,
    systemLanguages: ['en-US']
  }).language, 'zh');

  // 4. settings.json with uiLanguage: 'auto' falls through to LC_ALL > LC_MESSAGES > LANG
  writeFileSync(settingsPath, JSON.stringify({ global: { uiLanguage: 'auto' } }));
  assert.equal(getCliLocale({
    env: { TENSA_DATA_DIR: dataDir, LC_ALL: 'zh_CN.UTF-8', LC_MESSAGES: 'en_US.UTF-8', LANG: 'en_US.UTF-8' },
    home,
    systemLanguages: ['en-US']
  }).language, 'zh');
  assert.equal(getCliLocale({
    env: { TENSA_DATA_DIR: dataDir, LC_ALL: '', LC_MESSAGES: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' },
    home,
    systemLanguages: ['en-US']
  }).language, 'zh');
  assert.equal(getCliLocale({
    env: { TENSA_DATA_DIR: dataDir, LANG: 'zh_CN.UTF-8' },
    home,
    systemLanguages: ['en-US']
  }).language, 'zh');

  // 5. Unreadable / malformed settings.json is skipped cleanly
  writeFileSync(settingsPath, '{not valid json');
  assert.equal(readSettingsUiLanguage({ env: { TENSA_DATA_DIR: dataDir }, home }), undefined);
  assert.equal(getCliLocale({
    env: { TENSA_DATA_DIR: dataDir, LANG: 'en_US.UTF-8' },
    home,
    systemLanguages: ['zh-Hans-CN']
  }).language, 'en');

  // 6. When env is C / POSIX / empty, fall back to macOS AppleLanguages, then en
  assert.equal(resolveCliLocale({ LC_ALL: 'C', LANG: 'C.UTF-8' }, { systemLanguages: ['zh-Hans-CN', 'en-US'] }).language, 'zh');
  assert.equal(resolveCliLocale({ LANG: 'POSIX' }, { systemLanguages: ['en-US', 'zh-Hans-CN'] }).language, 'en');
  assert.equal(resolveCliLocale({}, { systemLanguages: [] }).language, 'en');
  assert.deepEqual(parseAppleLanguages('(\n    "zh-Hans-CN",\n    "en-US"\n)\n'), ['zh-Hans-CN', 'en-US']);
});

test('CLI formatters render clean English with zero CJK and preserve Chinese verbatim', () => {
  const en = { locale: 'en', color: false, env: { TENSA_LANG: 'en' } };
  const zh = { locale: 'zh-CN', color: false, env: { TENSA_LANG: 'zh-CN' } };

  const helpEn = formatHelp(en);
  const helpZh = formatHelp(zh);
  assert.doesNotMatch(helpEn, HAS_CJK);
  assert.match(helpEn, /Usage:/);
  assert.match(helpEn, /Commands:/);
  assert.match(helpEn, /Exit codes:/);
  assert.match(helpEn, /Workbench/);
  assert.match(helpZh, /用法:/);
  assert.match(helpZh, /子命令:/);

  const installReport = {
    cliPath: '/Users/dev/.local/bin/tensa',
    binDir: '/Users/dev/.local/bin',
    pathConfigured: true,
    clients: ['claude', 'codex'],
    serviceLoaded: true,
    changes: ['/Users/dev/.claude.json'],
    warnings: ['sample warning'],
    restartApps: ['claude', 'claude-desktop'],
    loginChecks: { claude: { loggedIn: true }, codex: { loggedIn: false, fix: 'codex login' }, 'gemini-desktop': { hasLoginRecord: false } }
  };
  const installEn = formatInstallResult(installReport, en);
  const installZh = formatInstallResult(installReport, zh);
  assert.doesNotMatch(installEn, HAS_CJK);
  assert.match(installEn, /Tensa installed/);
  assert.match(installEn, /Claude Desktop/);
  assert.match(installZh, /Tensa 安装已完成/);

  const doctorReport = {
    source: 'managed',
    registrationRoot: '/Users/dev/.local/share/tensa/current',
    platform: 'darwin',
    platformSupported: true,
    version: 'v24.15.0',
    clients: ['claude'],
    serviceState: { status: 'healthy', detail: 'ok' },
    runtime: { pluginVersion: '1.4.0', buildId: 'abc', ownerEpoch: 1, sidecar: true, nativePanel: true, nativeWake: false },
    paths: { claude: '/usr/local/bin/claude' },
    configs: { claude: { registered: true }, claudeHook: { registered: true, wakes: true } },
    checks: [{ id: 'L1', required: true, status: 'ok', detail: 'ok' }],
    missing: ['/tmp/missing-file'],
    recentOutcomes: {
      days: 7,
      backends: { codex: { runs: 3, completed: 2, faults: 1, stopped: 1, external: 0, refused: 0, manualIsolationReleases: 1, unconfirmedStops: 0, completedWithoutBinding: 0, codes: {} } }
    }
  };
  const doctorEn = formatDoctorResult(doctorReport, en);
  const doctorZh = formatDoctorResult(doctorReport, zh);
  assert.doesNotMatch(doctorEn, HAS_CJK);
  assert.match(doctorEn, /Tensa doctor/);
  assert.match(doctorEn, /1 manual isolation release/);
  assert.match(doctorZh, /Tensa 诊断报告/);

  const statusEn = formatStatusResult({ platform: 'linux', platformSupported: false, status: 'unsupported-platform', supportedScope: ['doctor', 'status'] }, en);
  const statusZh = formatStatusResult({ platform: 'linux', platformSupported: false, status: 'unsupported-platform', supportedScope: ['doctor', 'status'] }, zh);
  assert.doesNotMatch(statusEn, HAS_CJK);
  assert.match(statusEn, /Tensa status/);
  assert.match(statusZh, /Tensa 运行状态/);

  const upEn = formatUpgradeResult({ ok: true, version: '1.5.0', pruned: ['1.0.0'], backupDir: '/tmp/bak' }, en);
  const rbEn = formatRollbackResult({ ok: true, version: '1.4.0', backupDir: '/tmp/bak' }, en);
  const unEn = formatUninstallResult({ installed: true, kept: ['/tmp/data'] }, en);
  const bunEn = formatBundleSummary({ path: '/tmp/diag.tar.gz', sizeBytes: 1234, mode: '0600', files: ['doctor.json'], redactionCounts: { apiKey: 1 } }, en);
  const unsupEn = formatUnsupportedPlatform({ action: 'install', platform: 'linux' }, en);
  const updEn = formatUpdateCheckResult({ ok: true, updateAvailable: true, currentVersion: '1.4.0', latestVersion: '1.5.0' }, en);
  for (const out of [upEn, rbEn, unEn, bunEn, unsupEn, updEn]) {
    assert.doesNotMatch(out, HAS_CJK, `Unexpected CJK in English output:\n${out}`);
  }

  const errEn = formatCliError(new CliError('service-busy', 'busy'), { env: { TENSA_LANG: 'en' } });
  const errZh = formatCliError(new CliError('service-busy', 'busy'), { env: { TENSA_LANG: 'zh-CN' } });
  assert.doesNotMatch(errEn, HAS_CJK);
  assert.match(errEn, /Service is busy/);
  assert.match(errZh, /服务正在处理任务/);
});

test('CLI --json output and exit codes remain invariant across zh-CN and en', async t => {
  const home = tempDir(t);
  const baseDeps = {
    home,
    platform: 'linux',
    version: '1.4.0',
    buildId: 'testbuild'
  };
  for (const argv of [
    ['status', '--json'],
    ['--version', '--json'],
    ['install', '--json']
  ]) {
    const outZh = makeStream(), errZh = makeStream();
    const outEn = makeStream(), errEn = makeStream();
    const rZh = await runCli(argv, { ...baseDeps, env: { TENSA_LANG: 'zh-CN' }, stdout: outZh, stderr: errZh });
    const rEn = await runCli(argv, { ...baseDeps, env: { TENSA_LANG: 'en' }, stdout: outEn, stderr: errEn });
    assert.equal(rZh.exitCode, rEn.exitCode);
    assert.deepEqual(JSON.parse(outZh.read()), JSON.parse(outEn.read()));
  }

  // wait --help and invalid-arguments
  const wHelpEn = makeStream();
  const wRes = await runWait(['--help'], { stdout: wHelpEn, stderr: makeStream(), env: { TENSA_LANG: 'en' } });
  assert.equal(wRes.exitCode, 0);
  assert.doesNotMatch(wHelpEn.read(), HAS_CJK);
  assert.match(wHelpEn.read(), /Exit codes:/);

  const wJsonZh = makeStream(), wJsonEn = makeStream();
  const rWZh = await runWait(['--json'], { stdout: wJsonZh, stderr: makeStream(), env: { TENSA_LANG: 'zh-CN' } });
  const rWEn = await runWait(['--json'], { stdout: wJsonEn, stderr: makeStream(), env: { TENSA_LANG: 'en' } });
  assert.equal(rWZh.exitCode, 2);
  assert.equal(rWEn.exitCode, 2);
  assert.deepEqual(JSON.parse(wJsonZh.read()), JSON.parse(wJsonEn.read()));
});

test('Desktop notifications follow settings.json uiLanguage, <=1.4.0 default, and macOS AppleLanguages on auto', () => {
  // <=1.4.0 settings without uiLanguage -> zh-CN
  assert.equal(resolveNotificationLocale({ global: { desktopNotifications: 'all' } }, ['en-US']).language, 'zh');
  // auto -> systemLanguages
  assert.equal(resolveNotificationLocale({ global: { uiLanguage: 'auto' } }, ['zh-Hans-CN']).language, 'zh');
  assert.equal(resolveNotificationLocale({ global: { uiLanguage: 'auto' } }, ['en-US']).language, 'en');

  const sentEn = [];
  const notifEn = createDesktopNotifier({
    settingsStore: { get: () => ({ global: { desktopNotifications: 'all', uiLanguage: 'en' } }) },
    send: (title, body) => sentEn.push({ title, body })
  });
  notifEn.notify({ status: 'paused_quota', backend: 'codex', sessionId: 's1', title: 'Job A' });
  notifEn.notify({ status: 'cancel_unconfirmed', backend: 'codex', sessionId: 's2', title: 'Job B' });
  notifEn.notify({ status: 'quota_reset_reminder', backend: 'codex', sessionId: 's3', title: 'codex' });
  notifEn.finish({ status: 'completed', backend: 'claude', sessionId: 's4', title: 'Job C' });
  assert.deepEqual(sentEn.map(x => x.body), [
    'Quota cooldown started',
    'Stop timed out. Clear it in Overview.',
    'Quota should be back. You can resume the task.',
    'Task completed'
  ]);
  assert.equal(sentEn[3].title, 'Tensa · Job C');
  for (const item of sentEn) {
    assert.doesNotMatch(item.title + item.body, HAS_CJK);
  }

  const sentZh = [];
  const notifZh = createDesktopNotifier({
    settingsStore: { get: () => ({ global: { desktopNotifications: 'all', uiLanguage: 'zh-CN' } }) },
    send: (title, body) => sentZh.push({ title, body })
  });
  notifZh.notify({ status: 'paused_quota', backend: 'codex', sessionId: 's1', title: 'Job A' });
  notifZh.finish({ status: 'completed', backend: 'claude', sessionId: 's4', title: 'Job C' });
  assert.equal(sentZh[0].body, '已进入限额冷却');
  assert.equal(sentZh[1].title, 'Tensa · Job C');
  assert.equal(sentZh[1].body, '任务已完成');
});

test('Shared network-error and failure-guide modules localize cleanly in English and stay verbatim in Chinese', () => {
  const tEn = createCliTranslator('en');
  const err = new NetworkError({ code: 'connect-failed', resource: 'manifest', targetHost: 'github.com', causeCode: 'ECONNREFUSED' });
  assert.match(err.summary, /[\u4e00-\u9fff]/);
  const enCopy = localizedNetworkCopy(err, tEn);
  assert.doesNotMatch(enCopy.summary + ' ' + enCopy.hint, HAS_CJK);
  const cliLines = formatNetworkErrorCliLines(err, { command: 'upgrade', t: tEn });
  assert.doesNotMatch(cliLines.join('\n'), HAS_CJK);
  assert.match(cliLines.join('\n'), /--from/);

  assert.match(failureHint('agy-not-found'), /命令行工具/);
  const hintEn = failureHint('agy-not-found', '', undefined, tEn);
  assert.doesNotMatch(hintEn, HAS_CJK);
  const expEn = explainFailure({ status: 'paused_quota', backend: 'gemini-desktop', errorCode: 'quota-exceeded' }, null, tEn);
  assert.doesNotMatch(expEn.what + ' ' + expEn.next, HAS_CJK);
});

test('install.sh passes POSIX sh & bash syntax checks and switches help/errors between zh-CN and en', t => {
  const script = join(ROOT, 'install.sh');
  execFileSync('/bin/sh', ['-n', script]);
  execFileSync('/bin/bash', ['-n', script]);

  const home = tempDir(t, 'tensa-sh-i18n-');
  const dataDir = join(home, 'data');
  const settingsPath = join(dataDir, 'state', 'settings.json');
  mkdirSync(dirname(settingsPath), { recursive: true });

  const runSh = (env, ...args) => spawnSync('/bin/sh', [script, ...args], {
    env: { HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin', ...env },
    encoding: 'utf8'
  });

  const helpEn = runSh({ TENSA_LANG: 'en' }, '--help');
  assert.equal(helpEn.status, 0);
  assert.doesNotMatch(helpEn.stdout, HAS_CJK);
  assert.match(helpEn.stdout, /Tensa installer/);

  const helpZh = runSh({ TENSA_LANG: 'zh-CN' }, '--help');
  assert.equal(helpZh.status, 0);
  assert.match(helpZh.stdout, /Tensa 安装脚本/);

  const badEn = runSh({ TENSA_LANG: 'en' }, '--not-a-flag');
  assert.equal(badEn.status, 2);
  assert.doesNotMatch(badEn.stderr, HAS_CJK);
  assert.match(badEn.stderr, /Unknown option/);

  const badZh = runSh({ TENSA_LANG: 'zh-CN' }, '--not-a-flag');
  assert.equal(badZh.status, 2);
  assert.match(badZh.stderr, /未知参数/);

  // settings.json precedence in install.sh (<=1.4.0 without uiLanguage -> zh-CN, explicit en -> en)
  writeFileSync(settingsPath, JSON.stringify({ global: { maxConcurrent: 4 } }));
  const helpLegacy = runSh({ TENSA_DATA_DIR: dataDir, LANG: 'en_US.UTF-8' }, '--help');
  assert.equal(helpLegacy.status, 0);
  assert.match(helpLegacy.stdout, /Tensa 安装脚本/);

  writeFileSync(settingsPath, JSON.stringify({ global: { uiLanguage: 'en' } }));
  const helpSettingsEn = runSh({ TENSA_DATA_DIR: dataDir, LANG: 'zh_CN.UTF-8' }, '--help');
  assert.equal(helpSettingsEn.status, 0);
  assert.doesNotMatch(helpSettingsEn.stdout, HAS_CJK);
});

test('JSON argument and rollback failures have stable codes in both languages', async t => {
  const home = tempDir(t);
  for (const TENSA_LANG of ['en', 'zh-CN']) {
    for (const args of [['status','--bad'], ['--version','x'], ['help','x'], ['unknown'], ['wait'], ['rollback','--dry-run']]) {
      const stdout = makeStream();
      const result = await runCli([...args, '--json'], { home, platform: 'darwin', env: { TENSA_LANG }, stdout });
      const rollback = args[0] === 'rollback';
      assert.equal(result.exitCode, rollback ? 1 : 2);
      assert.equal(JSON.parse(stdout.read()).code, rollback ? 'no-previous-version' : 'invalid-arguments');
    }
  }
});

test('English update checks localize serialized network failures and platform advice', async t => {
  const home = tempDir(t);
  const stdout = makeStream(), stderr = makeStream();
  const deps = { home, stdout, stderr, env: { TENSA_LANG: 'en' }, platform: 'linux' };
  const network = new NetworkError({ code: 'dns-failed', targetHost: 'github.com', causeCode: 'ENOTFOUND' }).network;
  await runCli(['update-check'], { ...deps, checkForUpdates: async () => ({ ok: false, network }) });
  await runCli(['install'], deps);
  assert.match(stdout.read(), /github\.com.*ENOTFOUND/);
  assert.match(stdout.read(), /HTTPS_PROXY/);
  assert.match(stderr.read(), /macOS/);
  assert.doesNotMatch(stdout.read() + stderr.read(), HAS_CJK);
});

test('language selection reads settings once and only probes macOS as a last resort', async t => {
  const home = tempDir(t);
  const env = { TENSA_DATA_DIR: home, LANG: 'en_US' };
  const settingsPath = join(home, 'state/settings.json');
  mkdirSync(dirname(settingsPath));
  writeFileSync(settingsPath, JSON.stringify({ global: { uiLanguage: 'en' } }));
  let reads = 0, probes = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === settingsPath) reads++;
    return read(path, ...args);
  });
  t.mock.method(childProcess, 'execFileSync', () => { probes++; throw Error('offline'); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const invoke = (argv, extra = {}) => runCli(argv, { env: { ...env, ...extra }, platform: 'darwin', home, stdout: makeStream(), stderr: makeStream() });
  await invoke(['--version', '--json']);
  await invoke(['help'], { TENSA_LANG: 'en' });
  assert.deepEqual([reads, probes], [0, 0]);
  await invoke(['help']);
  await invoke(['wait','--json']);
  await invoke(['rollback','--dry-run','--json']);
  assert.deepEqual([reads, probes], [3, 0]);
  writeFileSync(settingsPath, JSON.stringify({ global: { uiLanguage: 'auto' } }));
  await invoke(['help']);
  createDesktopNotifier({ settingsStore: { get: () => ({ global: { uiLanguage: 'en' } }) }, send() {} })
    .notify({ status: 'auth_required' });
  assert.deepEqual([reads, probes], [4, 0]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  readMacPreferredLanguages({ platform: 'darwin', forceRefresh: true });
  for (const ms of [100, 60000]) {
    t.mock.timers.tick(ms);
    getCliLocale({ env: { ...env, LANG: 'C' }, platform: 'darwin' });
  }
  assert.equal(probes, 2);
});
