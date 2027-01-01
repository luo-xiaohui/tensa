const toolBadge = {
  '权限被拒绝': 'Permission denied',
  '命令超时被终止': 'Timed out',
  '完成': 'Done',
  '状态未知': 'Unknown',
  '无匹配 (exit 1)': 'No matches (exit 1)',
  '有差异 (exit 1)': 'Differences found (exit 1)',
  '条件为假 (exit 1)': 'False (exit 1)',
  '后台运行': 'Running in background',
  '参数无效': 'Invalid arguments',
  '未返回结果': 'No result',
  '执行中': 'Running',
  '异常': 'Error',
  '已拒绝': 'Denied',
  '已拦截': 'Blocked',
  '超时': 'Timed out',
};
const toolDiagnostic = {
  '命令执行超过单次超时上限被终止': 'Command stopped after reaching its time limit.',
  '当前工作目录不是 Git 仓库': 'The working directory is outside a Git repository.',
  '沙盒阻止了 Git 锁文件或元数据写入（只读场景应注入 GIT_OPTIONAL_LOCKS=0）': 'The sandbox blocked writes to Git locks or metadata. Set GIT_OPTIONAL_LOCKS=0 for read-only operations.',
  '命令触发了操作系统沙盒或只读文件系统限制': 'The OS sandbox or read-only file system blocked this command.'
};
const toolAction = {
  '调用': 'Call', '联网': 'Browse', '写入': 'Write', '编辑': 'Edit', '搜索': 'Search',
  '列出': 'List', '读取': 'Read', '命令': 'Run', '派发': 'Run task', '续聊': 'Resume'
};
export const groups = {
  toolAction: Object.keys(toolAction), toolBadge: [...Object.keys(toolBadge), '已取消', '已中止'], toolDiagnostic: Object.keys(toolDiagnostic),
  permission: ['只读', '编辑代码', '编辑与命令', '完全访问'],
  thinking: ['步骤', '进行中', '过程', '思考']
};
export const messages = {
  ...toolAction, ...toolBadge, ...toolDiagnostic,
  '只读': 'Read-only', '编辑代码': 'Edit files', '编辑与命令': 'Edit & run', '完全访问': 'Full access',
  '非 Git 仓库 (exit {0})': 'Outside Git repository (exit {0})',
  '沙盒限制 (exit {0})': 'Sandbox restriction (exit {0})',
  '退出码 {0}': 'Exit {0}',
  '退出 {0}': 'Exit {0}',
  '{0} 处': { count: 0, one: '{0} match', other: '{0} matches' },
  '（{0}）': ' ({0})',
  '工具调用': 'Tool calls'
};
