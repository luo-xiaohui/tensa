import { accessSync, constants, existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createCliTranslator } from '../i18n/cli.mjs';
import { getPluginRoot, getTensaHomeDir } from '../shared/constants.mjs';

function canonical(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function resolveInstallLayout({ home = homedir(), pluginRoot = getPluginRoot(), tensaHome = getTensaHomeDir(home), env = process.env, t = createCliTranslator({ env, home }) } = {}) {
  const current = join(tensaHome, 'current');
  const realRoot = canonical(pluginRoot);
  const managed = dirname(realRoot) === canonical(join(tensaHome, 'versions')) ||
    (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink() && realRoot === canonical(current));
  const development = !lstatSync(pluginRoot, { throwIfNoEntry: false })?.isSymbolicLink() &&
    (existsSync(join(realRoot, '.git')) || existsSync(join(realRoot, 'src/cli/manager.mjs')));
  const source = managed ? 'managed' : development ? 'development' : 'unmanaged';
  const registrationRoot = managed ? current : resolve(pluginRoot);
  const installHint = source === 'unmanaged' ? t('当前为直接解包目录。请使用 install.sh 安装到托管目录，避免移动或清理目录导致服务失效。') : null;
  return { source, registrationRoot, installHint };
}

export function assertPluginUpgradeable(home = homedir(), pluginLinkPath, { env = process.env, t } = {}) {
  const path = pluginLinkPath || join(home, '.gemini/config/plugins/tensa');
  if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && existsSync(join(path, '.git'))) {
    t ??= createCliTranslator({ env, home });
    throw Object.assign(Error(t`请先备份并移走 Git 工作区 ${path}，再使用 install.sh 将插件切换为指向 ~/.local/share/tensa/current 的托管软链。`),
      { code: 'plugin-git-checkout' });
  }
}

export function inspectCliPath({ home = homedir(), env = process.env } = {}) {
  const binDir = join(home, '.local/bin');
  const cliPath = join(binDir, 'tensa');
  const dirs = typeof env.PATH === 'string' ? env.PATH.split(delimiter).map(dir => resolve(dir)) : [];
  const index = dirs.findIndex(dir => canonical(dir) === canonical(binDir));
  const candidates = index < 0 ? dirs : dirs.slice(0, index);
  const shadowedBy = candidates.map(dir => join(dir, 'tensa')).find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  }) ?? null;
  return { pathConfigured: index >= 0, cliPath, binDir, shadowedBy,
    shellHint: index < 0 || shadowedBy ? 'export PATH="$HOME/.local/bin:$PATH"' : null };
}

export function ownsCliLink(path, tensaHome, registrationRoot) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  const dest = resolve(dirname(path), readlinkSync(path));
  const root = dirname(dirname(dest));
  return dest === join(root, 'bin/tensa.mjs') && (
    root === resolve(tensaHome, 'current') || dirname(root) === resolve(tensaHome, 'versions') ||
    (registrationRoot && canonical(root) === canonical(registrationRoot)));
}

export function pendingDryRun(tensaHome, action, { env = process.env, home, t } = {}) {
  if (lstatSync(join(tensaHome, 'transaction.json'), { throwIfNoEntry: false })) {
    t ??= createCliTranslator({ env, home });
    return { ok: false, action, dryRun: true, code: 'pending-transaction', recoveryRequired: true,
      exitCode: 1, message: t('存在未决事务，请先执行正式升级或回滚以恢复。') };
  }
}

export function installedCommand({ home = homedir(), registrationRoot = getPluginRoot() } = {}) {
  const link = join(home, '.local/bin/tensa');
  const script = join(registrationRoot, 'bin/tensa.mjs');
  if (ownsCliLink(link, getTensaHomeDir(home), registrationRoot) && canonical(link) === canonical(script))
    return '~/.local/bin/tensa';
  return "'" + script.replaceAll("'", "'\\''") + "'";
}

export function shouldOpenWorkbench({ first, isTTY, open, noOpen, env, graphical = () => {
  try { return statSync('/dev/console').uid === process.getuid() && process.getuid() !== 0; }
  catch { return false; }
} }) {
  if (noOpen) return false;
  if (open) return true;
  if (!first || !isTTY) return false;
  const automation = ['CI', 'SSH_CONNECTION', 'SSH_TTY', 'SSH_CLIENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
    'CODEX_CI', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'GEMINI_CLI', 'AGENT', 'CURSOR_AGENT',
    'TENSA_SUBAGENT_RUN_ID', 'AGY_SUBAGENT_RUN_ID', 'ANTIGRAVITY_AGENTAPI_EXE', 'AGY_SIDECAR_ID'];
  return !automation.some(key => env[key]) && graphical();
}
