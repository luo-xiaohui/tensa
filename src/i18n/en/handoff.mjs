export const contexts = {
  '交接说明': {
    '独立工作区': 'worktree'
  }
};

export const messages = {
  '缺少可用的源目录，请核对原会话，避免使用旧独立工作区。': 'No source folder is available. Check the original session instead of using an old worktree.',
  '缺少原后端，请核对原会话。': 'The original backend is missing. Check the original session.',
  '新开会话交接失败': 'Couldn’t start handoff session',
  '自动整理已关闭，上下文已达 {0}，建议带摘要开新会话': 'Auto-compact is off and context is at {0}. Hand off to a new session with a summary.',
  '关闭本轮交接提醒': 'Dismiss handoff reminder',
  '第 {0} 轮交接': 'Hand off turn {0}',
  '交接前注意（{0} 项）': { count: 0, one: 'Before you hand off ({0} note)', other: 'Before you hand off ({0} notes)' },
  '交接草稿': 'Handoff draft',
  '更多配置': 'More options',
  '开始新会话': 'Start new session',
  '将创建新的独立工作区，未合并的改动保留在原目录。': 'A new worktree will be created. Unmerged changes stay in the original folder.',
  '正在生成交接草稿…': 'Generating handoff draft…',
  '目标后端 · {0}': 'Target backend · {0}',
  '原后端': 'Original backend',
  '原任务是否停止仍待确认，请先核实。': 'Confirm whether the original task has stopped first.',
  '原任务仍在运行，请等它结束后再继承改动。': 'Wait for the original task to finish before inheriting changes.',
  'Gemini 桌面端只能带摘要继续。': 'Gemini Desktop only supports summary handoffs.',
  '这一轮没有可安全继承的独立工作区。': 'No worktree is available to inherit from this turn.',
  '缺少改动记录，请重新打开交接面板。': 'Change record missing. Reopen the handoff dialog.',
  '验证待执行': 'Verification pending',
  '验证通过': 'Verification passed',
  '验证进行中': 'Verification running',
  '验证已跳过': 'Verification skipped',
  '验证权限不足': 'Verification blocked by permissions',
  '正在读取交接信息…': 'Loading handoff details…',
  '{0} 个文件改动': { count: 0, one: '{0} file changed', other: '{0} files changed' },
  '仅带摘要时，新会话看不到原独立工作区中未合并的改动。': 'With a summary only, the new session won’t see unmerged changes from the original worktree.',
  '文件已变化，请重新验证。': 'Files changed. Run verification again.',
  '可能包含其他任务的改动，请先核对。': 'May include changes from other tasks. Review before continuing.',
  '验证记录不完整，请重新验证。': 'Verification record is incomplete. Run verification again.',
  '原工作区有暂存的改动，请核对将要继承的内容。': 'The original worktree has staged changes. Check what will carry over.',
  '记录不完整，请对照原任务补齐内容。': 'Record is incomplete. Check the original task for missing details.',
  '摘要只含文字，请另行补充图片。': 'The summary is text only. Attach images separately.',
  '部分内容已隐藏，请核对原任务。': 'Some details are hidden. Review the original task.',
  '原任务有注意事项，请对照原记录审阅草稿。': 'The original task has warnings. Review the draft against the source.',
  '目标后端': 'Target backend',
  'Gemini 桌面端': 'Gemini Desktop',
  '仅带摘要继续': 'Summary only',
  '继承未合并改动（独立工作区）': 'Inherit unmerged changes (worktree)'
};
