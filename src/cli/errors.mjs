import { createCliTranslator } from '../i18n/cli.mjs';
import { msg } from '../i18n/core.mjs';
import { redactText } from '../shared/redact.mjs';

export class CliError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    Object.assign(this, { code }, details);
  }
}

const advice = {
  'runtime-missing': msg('找不到原来的 Node。请恢复这个文件后重试。'),
  'config-changed': msg('应用正在修改配置。请退出应用后重新安装。'),
  'upgrade-locked': msg('另一次安装正在进行。请等它结束后重试。'),
  'unmanaged-client-entry': msg('客户端已有手动配置或修改过的 Tensa 项。请先检查 tensa doctor。'),
  'file-conflict': msg('目标文件已存在或被修改。请用 tensa doctor 检查归属并备份冲突文件。'),
  'service-busy': msg('服务正在处理任务。请运行 tensa status，等待空闲后重试。'),
  'service-unloaded': msg('服务尚未加载。请运行 tensa install。'),
  'service-not-installed': msg('尚未安装服务。请运行 tensa install --auto。'),
  'plugin-conflict': msg('Antigravity 插件路径已被占用。请运行 ls -ld ~/.gemini/config/plugins/tensa 检查目录或链接，确认并备份后手动移走。'),
  'permission-denied': msg('文件访问权限不足。请用 ls -ld 检查目标路径的所有者和权限。'),
  'peer-denied': msg('服务拒绝了当前进程的身份。请用安装服务的用户运行 tensa status。'),
  'invalid-manifest': msg('安装清单损坏或格式无效。请运行 tensa doctor 检查清单。'),
  'build-missing': msg('安装包缺少必要组件。请重新运行 sh install.sh。')
};

export function formatCliError(err, { command, debug, env = process.env, home, stderr = process.stderr, t = createCliTranslator({ env, home }) } = {}) {
  if (debug || env.TENSA_DEBUG === '1') {
    // Keep frame locations only. Error messages may include config contents or credentials.
    const frames = String(err?.stack || '').split('\n').filter(s => /^\s+at /.test(s))
      .map(s => {
        const location = /([\w.-]+\.[cm]?js:\d+:\d+)\)?$/.exec(s);
        return '    at ' + (location?.[1] ?? '<redacted>');
      });
    stderr.write(['Error', ...frames].join('\n') + '\n');
  }
  const code = ['EACCES', 'EPERM'].includes(err?.code) ? 'permission-denied' : err?.code;
  if (code === 'config-json-invalid') {
    let next = t('请先修复该文件的 JSON 语法，再运行 tensa doctor 检查。');
    if (err.client === 'claudeHook') next = t('请修复后运行 tensa hook status --claude。');
    else if (err.client === 'codexHook') next = t('请修复后运行 tensa hook status --codex。');
    else if (['claude', 'claude-desktop'].includes(err.client)) {
      next = t`请先修复语法，或运行 tensa install --${err.client} --force 备份并重建。`;
    }
    return t`${err.client} JSON 配置文件格式无效（第 ${err.line} 行，第 ${err.column} 列）${err.configPath || ''}。${next}`;
  }
  if (Object.hasOwn(advice, code)) {
    const path = err?.configPath || err?.path;
    return t.render(advice[code]) + (path ? ' ' + path : '');
  }
  if (err instanceof SyntaxError) return t('配置文件格式无效。请运行 tensa doctor。');
  return redactText(String(err?.message || t`${command || 'Tensa'} 执行失败，请运行 tensa doctor。`).split('\n')[0]);
}
