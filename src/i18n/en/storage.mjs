export const contexts = {
  '清理状态': {
    '处理中…': 'Working…'
  },
  '磁盘清理': {
    '独立工作区': 'Worktrees'
  }
};

export const messages = {
  '会话运行中，无法清理': 'Session is running. Can’t clean up.',
  '槽位隔离保护中，无法清理': 'Protected by slot isolation. Can’t clean up.',
  '存在未合并改动，需确认强制清理': 'Has unmerged changes. Confirm force cleanup.',
  '目录状态异常或冲突，已跳过': 'Skipped due to folder error or conflict.',
  '受保护的日常或主库文件，已跳过': 'Skipped protected database or daily backup.',
  '路径超出允许范围，已拦截': 'Blocked path outside the allowed directory.',
  '已有清理任务正在执行，请稍后重试': 'Another cleanup is running. Try again later.',
  '超出单次批量清理数量上限': 'Exceeds the batch cleanup limit.',
  '未知原因': 'Unknown reason',
  '将永久删除 {0} 项，{1}': { count: 0, one: 'Permanently delete {0} item ({1})', other: 'Permanently delete {0} items ({1})' },
  '包含未合并改动，确认强制清理': 'Includes unmerged changes. Force delete.',
  '我确认放弃未合并改动': 'Discard unmerged changes',
  '全选安全项': 'Select safe',
  '取消选择': 'Clear selection',
  '清理所选（{0}）': 'Clean up selected ({0})',
  '暂无可清理项': 'Nothing to clean up',
  '每次最多选择 {0} 项': { count: 0, one: 'Select up to {0} item at a time', other: 'Select up to {0} items at a time' },
  '选择 {0}': 'Select {0}',
  '清理': 'Clean up',
  '当前暂无可统计占用': 'No storage usage recorded yet',
  '超过 7 天的日常备份会自动清理；独立工作区和升级前的旧备份要手动清理。原项目目录不受影响，但强制清理独立工作区会丢掉其中未合并的改动。': 'Daily backups older than 7 days are removed automatically. Clean up worktrees and pre-upgrade backups yourself. Your original project folder is never touched, but force-cleaning a worktree discards its unmerged changes.',
  '显示后台最近一次统计。清理列表和操作在工作台。': 'Showing the last background scan. Open Workbench to review and clean up items.',
  '收起清理列表': 'Hide cleanup list',
  '展开清理列表': 'Show cleanup list',
  '重新统计': 'Rescan',
  '统计于 {0}': 'Scanned at {0}',
  '升级前的旧备份': 'Pre-upgrade backups'
};
