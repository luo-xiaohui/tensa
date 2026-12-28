import { redactText } from '../shared/redact.mjs';

export class CliError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    Object.assign(this, { code }, details);
  }
}

const advice = {
  'unmanaged-client-entry': '客户端已有手动配置或修改过的 Tensa 项。请先检查 tensa doctor。',
  'file-conflict': '目标文件已存在或被修改。请用 tensa doctor 检查归属并备份冲突文件。',
  'service-busy': '服务正在处理任务。请运行 tensa status，等待空闲后重试。',
  'service-unloaded': '服务尚未加载。请运行 tensa install。',
  'service-not-installed': '尚未安装服务。请运行 tensa install --auto。',
  'plugin-conflict': 'Antigravity 插件路径已被占用。请运行 ls -ld ~/.gemini/config/plugins/tensa 检查目录或链接，确认并备份后手动移走。',
  'permission-denied': '文件访问权限不足。请用 ls -ld 检查目标路径的所有者和权限。',
  'peer-denied': '服务拒绝了当前进程的身份。请用安装服务的用户运行 tensa status。',
  'invalid-manifest': '安装清单损坏或格式无效。请运行 tensa doctor 检查清单。',
  'build-missing': '安装包缺少必要组件。请重新运行 sh install.sh。'
};

export function formatCliError(err, { command, debug, env = process.env, stderr = process.stderr } = {}) {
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
    const next = err.client === 'claudeHook' ? '请修复后运行 tensa hook status --claude。'
      : `请先修复语法，或运行 tensa install --${err.client} --force 备份并重建。`;
    return `${err.client} JSON 配置文件格式无效（第 ${err.line} 行，第 ${err.column} 列）${err.configPath || ''}。${next}`;
  }
  if (Object.hasOwn(advice, code)) {
    const path = err?.configPath || err?.path;
    return advice[code] + (path ? ' ' + path : '');
  }
  if (err instanceof SyntaxError) return '配置文件格式无效。请运行 tensa doctor。';
  return redactText(String(err?.message || `${command || 'Tensa'} 执行失败，请运行 tensa doctor。`).split('\n')[0]);
}
