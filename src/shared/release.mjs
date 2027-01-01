export const PLUGIN_VERSION = '1.5.1';
export const RELEASE_EPOCH = 1;
// All bundles from one build share this source fingerprint. Direct source runs have no build ID.
export const BUILD_ID = typeof __SUBAGENTS_BUILD_ID__ === 'string' ? __SUBAGENTS_BUILD_ID__ : null;
export const RELEASES = [
  {
    "version": "1.5.1",
    "date": "2027-01-01",
    "summary": "修好 Claude Code 明明已登录却提示未登录的问题；回答子代理提问时只留一个输入框，首次安装会问你要不要自动叫醒 Claude。",
    "en": {
      "summary": "Claude Code is no longer reported as signed out when it is signed in. Questions have a single input, and the setup list asks about waking Claude.",
      "items": [
        { "type": "fix", "text": "The installer and tensa doctor no longer say that Claude Code is signed out when it is signed in. Tasks were never affected." },
        { "type": "feat", "text": "After a first install the setup list asks whether Claude should be woken when its subagents are done. It stays off until you click Turn on." },
        { "type": "improve", "text": "While a session waits for your answer, the question has the only input. Use the message box brings the other one back." },
        { "type": "improve", "text": "The home page says where a new session will show up, filters and the usage page write Antigravity in full, and the notification choices are shorter." }
      ]
    },
    "items": [
      {
        "type": "fix",
        "text": "安装结尾和 tensa doctor 不再把已登录的 Claude Code 说成未登录。派任务一直不受影响。"
      },
      {
        "type": "feat",
        "text": "首次安装后的清单会问你，要不要在子代理做完后自动叫醒 Claude。点了“打开”才生效。"
      },
      {
        "type": "improve",
        "text": "会话等你答复时，只留提问卡里的输入框。想写长一点，点“改用输入框”。"
      },
      {
        "type": "improve",
        "text": "首页写明新会话会显示在哪里，筛选和用量页写 Antigravity 全名，“什么时候通知”的选项也更短。"
      }
    ]
  },
  {
    "version": "1.5.0",
    "date": "2027-01-01",
    "summary": "新 Mac 不用先装 Node，一条命令装好就能试跑；界面、命令行和通知支持英文；会话有了“⋯”菜单和归档列表，Gemini 也能看额度。",
    "en": {
      "summary": "A new Mac needs no Node: one command installs Tensa and a sample runs in one click. English everywhere, a menu on every session, an archive list, and the quota of Gemini.",
      "items": [
        { "type": "feat", "text": "No Node needed: the installer brings Apple-notarized Node of its own, and an interrupted install resumes when you run it again. Existing installs keep their Node." },
        { "type": "feat", "text": "After a first install the home page shows a short setup list and runs a read-only sample in one click. Without a separate Codex, the one inside the ChatGPT app is used." },
        { "type": "feat", "text": "English everywhere: the workbench, all panels, the command line, the installer and notifications. Change it under Settings → Defaults → Language. Existing installs stay in Chinese." },
        { "type": "feat", "text": "Every session in the workbench has a ⋯ menu (or right click): pin, rename, fork, copy the working directory, archive and delete. Deleting takes two clicks, cannot be undone and keeps the usage statistics." },
        { "type": "feat", "text": "Sessions of the Antigravity CLI can be forked too. The fork keeps the permission of its parent." },
        { "type": "feat", "text": "Archived sessions have their own list, under the filter button next to the search, with search and restore. Archiving can be undone for six seconds." },
        { "type": "feat", "text": "Gemini Desktop shows what is left of its five-hour and weekly quota, also while it works. Gemini comes forward for a second or two before a task or when you refresh." },
        { "type": "feat", "text": "The panel is easy to find again: an optional button above the message box in Claude, and + → More tools → Tensa in Codex." },
        { "type": "improve", "text": "Under “This chat”, the panel in Claude and Codex also lists what runs in your other chats." },
        { "type": "improve", "text": "Settings are lined up and fit a 300 px panel. The overview in Antigravity no longer carries the context ring and the stop button; both are in the session." },
        { "type": "improve", "text": "The overview and sessions open faster. The command line has shorter help, and its errors name the next command." },
        { "type": "fix", "text": "Gemini is found when it is full screen, on another desktop, or under the pointer, and it recovers from a freeze without a launcher." },
        { "type": "fix", "text": "Claude in the desktop app can end its turn again and is woken when the work is done, also when a queued follow-up could not start." },
        { "type": "fix", "text": "“Finished” shows the real total, the history always starts with the newest 60, and archiving a session leaves it." },
        { "type": "fix", "text": "Settings changed in two windows are merged, and a lost reply no longer causes a second fork or trial run." }
      ]
    },
    "items": [
      {
        "type": "feat",
        "text": "安装不用先装 Node：脚本自带苹果公证过的官方 Node，装到一半断了再跑一遍就能接着装。老用户升级仍用原来的 Node。"
      },
      {
        "type": "feat",
        "text": "首次安装后，首页有一份简短的上手清单，还能一键试跑一个只读示例。没单独装 Codex 时，可以用 ChatGPT 桌面应用自带的那份。"
      },
      {
        "type": "feat",
        "text": "支持英文：工作台、各端侧栏、命令行、安装脚本和通知都能切换，在“设置 → 默认策略 → 语言”里改，立刻生效。已有安装保持中文。"
      },
      {
        "type": "feat",
        "text": "工作台的每条会话有了“⋯”菜单（也可以右键）：置顶、重命名、分叉、复制工作目录、归档和删除。删除要点两次，不能恢复，用量统计会保留。"
      },
      {
        "type": "feat",
        "text": "Antigravity CLI 的会话也能分叉了，权限沿用原会话。"
      },
      {
        "type": "feat",
        "text": "已归档的会话有单独的列表，在搜索框旁的筛选里打开，能搜索和恢复。归档后 6 秒内可以撤销。"
      },
      {
        "type": "feat",
        "text": "Gemini 桌面端也显示 5 小时和 7 天的剩余额度，任务运行中也会更新。派任务前或手动刷新时，Gemini 会到前台一两秒。"
      },
      {
        "type": "feat",
        "text": "面板关掉后更好找回：Claude 输入框上方多了可选的打开按钮，Codex 在“＋ → 更多工具 → Tensa”里打开。"
      },
      {
        "type": "improve",
        "text": "Claude 和 Codex 侧栏的“本对话”下面，会列出其他对话正在运行的任务。"
      },
      {
        "type": "improve",
        "text": "设置页文字和按钮对齐，300 像素宽的侧栏也放得下。Antigravity 概览去掉了上下文圈和停止按钮，进会话里看。"
      },
      {
        "type": "improve",
        "text": "概览和会话打开更快。命令行帮助更短，报错会写下一步该运行什么。"
      },
      {
        "type": "fix",
        "text": "Gemini 全屏、在别的桌面，或鼠标停在它的按钮上时，不再误报找不到窗口。没有启动器也能从卡死中恢复。"
      },
      {
        "type": "fix",
        "text": "Claude 桌面应用派完任务可以直接结束这一轮，做完后再被叫醒。排队的追问没能开始时，也会叫醒它并说明原因。"
      },
      {
        "type": "fix",
        "text": "“已结束”显示真实总数，历史每次都从最新的 60 条开始。归档后不再停在原来的会话。"
      },
      {
        "type": "fix",
        "text": "两个窗口同时改设置会合并。丢了回执也不会重复分叉或重复试跑。"
      }
    ]
  },
  {
    "version": "1.4.0",
    "date": "2026-12-31",
    "summary": "侧栏能直接操作，额度用完切号后自动继续，子任务做完能叫醒 Claude、提醒 Codex；新增任务模板，并修复一轮全面审查查出的问题。",
    "en": {
      "summary": "Full panel controls in Claude and Codex, auto-resume after switching accounts, Claude wake-up and Codex reminders, task templates, and fixes from a multi-agent review.",
      "items": [
        { "type": "feat", "text": "The panels in Claude and Codex now support full task actions: switching accounts, changing models, answering questions, steering, handing off, applying changes, and starting new tasks. Settings stay read-only in panels." },
        { "type": "feat", "text": "Added “Auto-wake Claude on completion” (Settings → Defaults, off by default): Claude can stop after delegating and resume automatically once subagents finish, batching concurrent completions." },
        { "type": "feat", "text": "Added “Notify Codex during work” (Settings → Defaults, off by default): Codex receives finished run IDs, statuses, and retrieval instructions after its next tool call. Trust it once in Codex with /hooks." },
        { "type": "feat", "text": "Click “Switch account” on a quota banner to auto-resume that task once you switch accounts (Claude, Codex, Gemini, and Antigravity CLI). When Neon hits its limit, you can continue with Helium in the same chat." },
        { "type": "feat", "text": "Remaining quota is now shown for Claude and Antigravity CLI as well, with thin quota bars in the overview, panels, and home page." },
        { "type": "feat", "text": "Added task templates on the home page (including built-in “Cross-review”) to save and reuse backend, model, permission, and instructions, plus post-task verification commands in the new task form." },
        { "type": "feat", "text": "First-time online installs now connect detected clients automatically and report sign-in status, apps to reopen, and a suggested first check." },
        { "type": "improve", "text": "Quieter UI across all views: status uses a spinner, check mark, or exclamation mark; quota exhaustion fits on one line; usage tables are sortable; archiving requires a second click." },
        { "type": "improve", "text": "Gemini Desktop retries once automatically if it cannot read the window before anything is typed, and delivery reminders name the exact tool to use." },
        { "type": "fix", "text": "Switching host chats no longer leaves the panel on the previous chat’s session or carries over an unfinished draft." },
        { "type": "fix", "text": "Fixed duplicate task dispatches when a template refresh overlapped submission." },
        { "type": "fix", "text": "Fixed Neon and Helium cooldowns clearing each other and estimated reset times overwriting exact ones." },
        { "type": "fix", "text": "Fixed stale Codex quota readings, busy Macs being misreported as signed out, and active runs being marked silent." },
        { "type": "fix", "text": "Fixed partial upgrades getting stuck instead of rolling back cleanly." }
      ]
    },
    "items": [
      {
        "type": "feat",
        "text": "Claude 和 Codex 侧栏里现在能直接操作：切号后继续、换模型、回答提问、插话、换后端接手、应用改动、新建任务都不用再去工作台。设置在侧栏里只能看，改动仍在工作台。"
      },
      {
        "type": "feat",
        "text": "新增“做完后自动叫醒 Claude”（设置 → 默认策略，默认关闭）：Claude 派完任务可以先停下，子任务做完会自动接着干，差不多同时完成的只叫醒一次。"
      },
      {
        "type": "feat",
        "text": "新增“工作中提醒 Codex”（同一处，默认关闭）：子任务做完后，Codex 下次用完工具时会收到任务编号、状态和取回方法。首次要在 Codex 里用 /hooks 确认信任。"
      },
      {
        "type": "feat",
        "text": "额度用完时点“去切号”，换好账号后这个任务会自动继续，Claude、Codex、Gemini 和 Antigravity CLI 都支持。Neon 用完时可以直接换 Helium 继续。"
      },
      {
        "type": "feat",
        "text": "Claude 和 Antigravity CLI 也能显示剩余额度了。概览、侧栏和主页都有额度条，点哪家就跳到哪家的设置。"
      },
      {
        "type": "feat",
        "text": "任务模板：主页的“模板”菜单能存下后端、模型、权限和一段说明，下次一点就填好；自带“跨家审查”。新建任务时还能填写做完后要跑的验收命令。"
      },
      {
        "type": "feat",
        "text": "首次在线安装会自动接入检测到的应用，并说明 Claude、Codex 是否已登录、要重开哪些应用、先试什么。"
      },
      {
        "type": "improve",
        "text": "界面统一成更安静的样子：状态只用转圈、对勾和感叹号，额度用完只占一行，重连只在顶栏提示。用量表的表头可以排序，图表铺满所选时间。归档都要点两次确认。"
      },
      {
        "type": "improve",
        "text": "Gemini 桌面端在还没输入任何内容前读不到窗口时，会自己重试一次；提醒交付时会写明用哪个工具。"
      },
      {
        "type": "fix",
        "text": "切换对话时，侧栏不再停在上一个对话的子任务，没写完的新任务也不会带到另一个对话。"
      },
      {
        "type": "fix",
        "text": "任务已提交成功但界面没反应、再点一次就重复派发的问题。"
      },
      {
        "type": "fix",
        "text": "Neon 和 Helium 都在冷却时，一个恢复不再把另一个的冷却也清掉；精确的重置时间不再被估算值覆盖。"
      },
      {
        "type": "fix",
        "text": "Codex 额度显示旧数据、忙碌的电脑被误报为未登录、正在运行的任务被误报“静默”。"
      },
      {
        "type": "fix",
        "text": "升级中途失败时能完整退回，不再卡在半途。"
      }
    ]
  },
  {
    "version": "1.3.4",
    "date": "2026-12-30",
    "summary": "同时跑多个 Gemini 桌面端任务时，每个任务都能看到执行步骤；修好“记忆隔离＋带图”的任务，并修掉一轮逐模块检查查出的 33 处小问题。",
    "en": {
      "summary": "See steps from parallel Gemini Desktop tasks, fix memory-isolated runs with images, and resolve 33 smaller issues from a module-by-module review.",
      "items": [
        { "type": "feat", "text": "Added “Cycle through parallel tasks” in Gemini Desktop settings (off by default): periodically visits each running chat every 10–600 seconds to sync its steps into the timeline while you are not using Gemini." },
        { "type": "improve", "text": "Each Gemini progress update now appears as its own timeline entry, and the status line notes the last reported step when live steps are not visible." },
        { "type": "fix", "text": "Typing right after Gemini opens a new chat no longer fails after a second; Tensa yields and retries once you pause." },
        { "type": "fix", "text": "Memory-isolated Gemini Desktop runs with images now work using private temporary copies without connecting any folder." },
        { "type": "fix", "text": "Improved secret redaction on long streamed lines and quoted cookies, and fixed misclassified Claude quota/sign-in errors and non-repo git errors." },
        { "type": "fix", "text": "Missing worktrees can now be cleaned up while keeping unmerged commits on their branch, and finished tasks stop counting as running immediately." },
        { "type": "fix", "text": "Polished hover corners, beta history spacing, usage range switches, keyboard focus outlines, damaged-settings recovery, and uninstall cleanup." }
      ]
    },
    "items": [
      {
        "type": "feat",
        "text": "新增「轮流查看并行任务的过程」（Gemini 桌面端设置，默认关闭）：有两个以上任务在跑时，定时逐个切到各自的对话，把执行步骤读进时间线，看完切回原来打开的对话。间隔可设 10–600 秒。正在派发或停止任务、有授权框等你点、或你正在用 Gemini 时不会切换。"
      },
      {
        "type": "improve",
        "text": "Gemini 主动报告的每条进度都会单独显示在时间线里，不再只留最后一条；暂时看不到步骤时，状态行会写明仍在运行，以及上次活动是多久以前。"
      },
      {
        "type": "fix",
        "text": "修复 Gemini 桌面端刚打开新对话、你恰好开始打字时，任务一秒左右就放弃的问题；现在会让出界面，等你停手后自动重试。"
      },
      {
        "type": "fix",
        "text": "修复开启记忆隔离的 Gemini 桌面端任务只要带图就失败的问题，现在用只含指定图片的私有临时副本看图，仍不连接任何文件夹。"
      },
      {
        "type": "fix",
        "text": "回复边生成边显示时，很长的一行里靠后的密码、带引号的 Cookie 现在也会遮住。"
      },
      {
        "type": "fix",
        "text": "报错更准确：Claude 额度用完或需要登录，不再显示成工具全部被拦截；更新信息损坏不再说成网络故障；对其他目录或克隆仓库的 git 命令失败，不再误报当前目录不是仓库。"
      },
      {
        "type": "fix",
        "text": "独立工作区的文件夹丢失后也能清理，还没合并的提交会留在原分支上；启动时不再顺带清掉不属于 Tensa 的工作区登记。"
      },
      {
        "type": "fix",
        "text": "任务一结束就不再算作运行中；插入指令与上一轮结束恰好同时发生时，不会提前唤醒主对话；同一条插入指令重发时不再报冲突。"
      },
      {
        "type": "fix",
        "text": "界面细节：会话里除最后一轮外，悬停底色的圆角不再被切掉；展开历史 Beta 版本后，第一条不再贴着标题；用量页切换时间范围时整栏不再左右跳动；粗蓝色的键盘焦点框改成细灰线。"
      },
      {
        "type": "fix",
        "text": "设置文件被删除或损坏时会自动恢复；没有安装时执行卸载会如实提示，安装记录损坏时也能卸载干净。"
      }
    ]
  },
  {
    "version": "1.3.3",
    "date": "2026-12-30",
    "summary": "修复首轮失败重试与新开预填丢失原对话归属和自动唤醒，新增 Gemini 桌面端键鼠活跃放锁退避重试与额度耗尽 30 秒切号唤醒缓冲，并全面打磨重试按钮文案、Overview 顶部统一展开/收起、可展开插话条、设置页更新排布及 KeepAlive 升级稳定性。",
    "en": {
      "summary": "Preserve chat ownership and wake-ups on retries, add lock-free backoff when you are typing during Gemini sends, add a 30-second quota-switch grace window, and polish recovery buttons.",
      "items": [
        { "type": "feat", "text": "When Gemini Desktop sees active keyboard or mouse input during a send, it releases the UI lock and backs off automatically (up to 75 seconds) across new tasks, replies, and image follow-ups." },
        { "type": "feat", "text": "Added a 30-second grace window before waking the main chat on quota pauses so switching accounts and resuming in place avoids wasting a main-agent turn." },
        { "type": "improve", "text": "Clearer recovery buttons (“Edit & retry”, “Change settings & retry”, “Escalate & retry”), top-right Overview expand/collapse, expandable steer pills, and cleaner Settings footer order." },
        { "type": "fix", "text": "Turn-1 retries and prefilled reruns now keep their original conversation link and wake-up behavior, and unsent Turn-1 failures skip unnecessary handoff summaries." },
        { "type": "fix", "text": "Hardened KeepAlive daemon upgrades against SQLite lock races and ensured busy-service refusals roll back cleanly." }
      ]
    },
    "items": [
      {
        "type": "feat",
        "text": "Gemini 桌面端直连文件夹遇到持续键鼠输入（input-busy）时，Swift 驱动将单次锁内等待缩短至 1.2s 并附带严格安全证据，JS 外层在释放 GUI 锁后自动退避重试（最多 8 次 / 总预算 75s），覆盖首轮、续聊与补图三路且支持实时进度显示与立即取消。"
      },
      {
        "type": "feat",
        "text": "新增纯额度耗尽 30 秒主代理唤醒缓冲：UI 仍即时提示额度耗尽，普通报错或完成保持 0 延迟唤醒；30 秒内切号并点继续自动原地接棒原批次，不白耗主对话上下文，跑完后一次性自动唤醒，并在额度横幅、续跑提示与主代理规则中明确说明。"
      },
      {
        "type": "fix",
        "text": "修复首轮发送前失败点击「编辑后重试」、底部换模型/换后端另开、以及「改配置重开 / 提权并重开」丢失原对话 conversationId 与主代理唤醒的问题；首轮未发出的失败支持跳过冗余交接摘要直接干净重发，原生端与网页控制台统一支持三态对话关联与唤醒门控。"
      },
      {
        "type": "improve",
        "text": "打磨四处高频交互：失败恢复按钮改为直观的「编辑后重试 / 改配置重开 / 提权并重开」；Overview 展开与收起统一移至顶部右上角；运行中插话条改用「插入已送达」系列标签并支持点击展开多行全文与拖选复制；设置页「每日自动检查更新」卡片调至版本号行上方并移除「立即生效」标签。"
      },
      {
        "type": "fix",
        "text": "修复 macOS KeepAlive 守护进程升级期间 100ms SQLite busy_timeout 抢锁竞态，并让 service-busy 拒升走干净回滚，避免留下待恢复事务锁死后续升级。"
      }
    ]
  },
  {
    "version": "1.3.2",
    "date": "2026-12-30",
    "summary": "紧急适配 Gemini 桌面端 Task 模式占位文案变更：即使输入框保持「Ask Gemini」，仍按已选中的 Task 模式按钮（chat-input-mode-assign）准确识别并派发新任务。",
    "en": {
      "summary": "Hotfix for Gemini Desktop keeping the “Ask Gemini” placeholder in Task mode.",
      "items": [
        { "type": "fix", "text": "Restored Gemini Desktop new-task dispatch when Task mode is selected but the input placeholder stays “Ask Gemini”, while still blocking Chat mode." }
      ]
    },
    "items": [
      {
        "type": "fix",
        "text": "修复 Gemini 桌面端（1.159.5.1849 服务端文案灰度）在已选中 Task 模式时输入框占位文案保持「Ask Gemini」导致新建任务超时报 tree-incomplete 或 composer-wrong-mode 的问题，并保持 Chat 模式显式选中或状态冲突时的 fail-closed 拦截。"
      }
    ]
  },
  {
    "version": "1.3.1",
    "date": "2026-12-29",
    "summary": "大幅简化 Gemini 桌面端本机工具连接体验（支持老用户零步继承与纯 AX 一键安全预填），将全部会话交接升级为清爽居中弹窗并静默自动压缩场景的提示条，统一收紧全局按钮左对齐排布，同时修复从 Customize 页面派发任务、后台独立空间切换会话重试与续跑感知。",
    "en": {
      "summary": "Simpler Gemini Desktop local tool setup with one-click prefill, calmer modal session handoffs, tighter left-aligned action bars, and more reliable Gemini recovery.",
      "items": [
        { "type": "feat", "text": "Existing Gemini local-tool setups carry over automatically; new setups get a one-click “Open Gemini and prefill” assistant that fills the connector form while leaving permissions and Connect to you." },
        { "type": "improve", "text": "Session handoffs now open in a centered modal dialog, and sessions with auto-compact enabled no longer show a yellow banner at 80%+ context." },
        { "type": "improve", "text": "Tightened action bars across Settings and diagnostics to a consistent left-aligned layout, and the Gemini Space control now shows when a task is running." },
        { "type": "fix", "text": "Fixed Gemini tasks failing when Gemini was left on Customize or Connectors pages, and added a safe retry for background chat switches." },
        { "type": "fix", "text": "Waiting for a session now reports when a newer turn has already resumed it from the UI." }
      ]
    },
    "items": [
      {
        "type": "feat",
        "text": "Gemini 桌面端本机工具新增老用户零步继承与安全 AX 一键预填助手：自动导航到 Customize → Connectors → + Custom（兼容冷启动 Discover、记忆 Connectors 与详情页），通过原生编辑器选区插入准确填入名称、简介与启动命令并点亮 Next，权限勾选、Always allow 与最终连接完全由用户本人确认，同时提供四态引导卡片与可折叠 3 步手动配置。"
      },
      {
        "type": "improve",
        "text": "会话交接全面升级为统一居中弹窗（彻底消除内嵌双层滚动），普通共享工作区自动隐藏无效的独立工作区继承单选与空统计，常规注意项收纳折叠；正常开启自动压缩的会话不再在 80%+ 弹出底部黄条打扰，保留上下文菜单主动触发入口。"
      },
      {
        "type": "improve",
        "text": "全局收紧十余处被左右拉散的操作按钮栏（含本机工具管理栏、健康页深度自检、Codex 历史整理栏、侧栏底部、隔离槽位确认栏、只读提示条与版本更新条），统一改为紧凑左对齐；健康页 Gemini 桌面空间按钮在任务执行中显示「任务中」状态与说明，空闲后自动刷新恢复。"
      },
      {
        "type": "fix",
        "text": "修复 Gemini 桌面端停留在 Customize / Connectors / 连接器详情页时派发任务报 composer-not-mounted 或 tree-incomplete 的问题（支持无弹窗无草稿时安全切回 New chat），并在后台独立空间续聊切会话时增加一次严格 fail-closed 补点，降低 selection-unconfirmed 偶发率。"
      },
      {
        "type": "fix",
        "text": "subagent_wait 在目标会话已有更新轮次（如切号后从 UI 点击继续）时自动附带 supersededBy 续跑摘要，便于主代理及时感知并无缝衔接后续唤醒。"
      }
    ]
  },
  {
    "version": "1.3.0",
    "date": "2026-12-29",
    "summary": "彻底移除外部 cua-driver 依赖并收敛为内置 Swift 原生单驱动架构，新增四端记忆隔离与盲审路径自动升级，同时加固 Gemini 桌面端离屏长历史巡检并修复授权误弹与验证卡片误报。",
    "en": {
      "summary": "Converged Gemini Desktop onto the built-in Swift native driver, added 4-backend memory isolation, hardened background sidebar patrol, and fixed false warnings.",
      "items": [
        { "type": "feat", "text": "Added memory isolation across Claude, Codex, Antigravity CLI, and Gemini Desktop, with automatic isolation for blind-review and isolated build folders." },
        { "type": "improve", "text": "Removed the external cua-driver dependency and converged Gemini Desktop onto the built-in macOS Swift driver; older settings migrate automatically." },
        { "type": "improve", "text": "Hardened offscreen Gemini sidebar scrolling to recheck foreground state before every step and restore scroll position afterward." },
        { "type": "fix", "text": "Fixed early Gemini prepare failures showing false folder-authorization prompts, and fixed planned or running verification cards showing premature warnings." },
        { "type": "fix", "text": "Improved cancellation process checks, Unicode chat title parsing, and pre-send failure evidence." }
      ]
    },
    "items": [
      {
        "type": "feat",
        "text": "新增四端记忆隔离策略（isolateMemory）：支持显式开启与盲审/独立构建目录自动升级（auto-path），按会话冻结并由分叉继承；CLI 后端执行硬隔离，Gemini 桌面端结合内置宿主 PathGuard 实施文件系统硬边界与云端软隔离。"
      },
      {
        "type": "improve",
        "text": "彻底移除外部 cua-driver 运行时与 Hybrid 代理层（净减约 1.14 万行代码），Gemini 桌面端收敛为内置 macOS Swift 原生单驱动，旧配置中的 auto / cua 自动无损迁移至 native，同时将原生辅助驱动安装要求与默认配置解耦。"
      },
      {
        "type": "improve",
        "text": "加固 Gemini 桌面端离屏长历史侧栏巡检：仅在后台安全执行有界滚动并在每步前重检前台状态、结束后恢复滚动位置，准确区分安全延迟与真实的会话切换失败（navigation-row-unavailable / selection-unconfirmed）。"
      },
      {
        "type": "fix",
        "text": "修复 Gemini 桌面端早期准备阶段失败时误报「未授权」并弹出文件夹授权卡片的问题，以及验证卡片处于「等待验证 / 运行中」时误报黄色「无法确认验证记录」警告并提前显示查看输出按钮的问题。"
      },
      {
        "type": "fix",
        "text": "补齐多处边界可靠性：取消任务双确认绑定进程与窗口身份并在强杀前同步重检 PID；支持含 Unicode 行分隔符的会话标题解析且禁止无标题会话参与兜底绑定；统一发送前拒绝的 before-send 证据并对齐历史常驻升级判定。"
      }
    ]
  },
  {
    "version": "1.2.0",
    "date": "2026-12-28",
    "summary": "工作台与 Antigravity 全页控制台全面统一，新增底部一体化切后端/模型/推理强度、独立验证命令与跨后端交接包、Codex 历史防污染分组、Gemini 独立桌面空间与一键接入引导。",
    "items": [
      {
        "type": "feat",
        "text": "会话底部新增一体化「后端 + 模型 + 推理强度」选择器，支持同会话切换模型（Codex / Claude）及跨后端无缝带交接上下文继续；菜单按触发按钮精准对齐，并将「唤醒主对话」收成发送键旁的紧凑铃铛图标。"
      },
      {
        "type": "feat",
        "text": "新增独立验证命令（verifyCommands，带 macOS Seatbelt 沙盒与真实执行证据）、跨后端结构化交接包与不可变快照衍生 Worktree，以及交叉审查防锚定与只读守卫。"
      },
      {
        "type": "feat",
        "text": "Gemini 桌面端新增双模式清晰对比（默认后台中转模式与可选直连文件夹模式）、零前台临时看图通道，以及「移到独立空间 / 召回桌面」跨 Space 隔离与一键切换。"
      },
      {
        "type": "feat",
        "text": "新增 Codex 历史防污染策略（默认归入 Tensa 分组，可选归档、临时会话或常规，并支持一键整理历史）与 Codex 看图支持；上线上下文压缩遥测与窗口来源追踪。"
      },
      {
        "type": "feat",
        "text": "新增跨宿主等待命令 tensa wait、可选 Claude Code 完成提醒钩子（tensa hook install/uninstall）、tensa install --auto 一键检测接入，以及统一 CLI 可执行文件发现。"
      },
      {
        "type": "improve",
        "text": "Antigravity 全页控制台与网页工作台统一壳层与导航；概览 2×2 后端健康卡片等高布局、Codex 5h/7d 额度条四列对齐、Antigravity 主题色与 Gemini 绿对齐，并支持代理环境下的版本检查与价格刷新。"
      },
      {
        "type": "fix",
        "text": "重构 Gemini 桌面端「投递未确认」实时恢复与回滚身份绑定机制：结合回执、宿主事件与只读快照三路确认投递，超时立即撤销临时凭证；已停止任务状态统一显示为「已停止」，并给出清晰的分步排查引导。"
      }
    ]
  },
  {
    "version": "1.1.1",
    "date": "2026-12-25",
    "summary": "Claude 和 Codex 里的侧栏打开更快、更省地方，任务运行时也能排队追问；停止、换号和连接文件夹更可靠。",
    "items": [
      {
        "type": "feat",
        "text": "Claude 和 Codex 侧栏里，任务运行时也能排队追问，可以撤回修改；停止任务会一并暂停排队，点「继续」再恢复。"
      },
      {
        "type": "feat",
        "text": "在 Gemini 桌面端切换账号后，旧账号的限额暂停自动解除，切回去会恢复。"
      },
      {
        "type": "feat",
        "text": "侧栏改成一行顶部，列表位置更靠上；会话里的诊断、分叉、改动等收进「⋯」菜单，「需处理」也能一键清除。"
      },
      {
        "type": "fix",
        "text": "会话列表不再等 Antigravity CLI 查询模型，侧栏和工作台打开明显变快。"
      },
      {
        "type": "fix",
        "text": "「静默」从任务最后一次活动算起，正常运行的任务和 Antigravity 内置子代理不再误报。"
      },
      {
        "type": "fix",
        "text": "停止后，还在路上的追问不会再自己发出去；回执丢失后重发不会发两次；追问按你当时看到的权限执行。"
      },
      {
        "type": "fix",
        "text": "Gemini 没有弹出授权框时，改用它自己的文件夹窗口完成授权；只有确认是同一个文件夹才会说已经选好。"
      },
      {
        "type": "fix",
        "text": "连接文件夹和贴图时，Gemini 停在前面的时间更短，你点一下别处把菜单关掉也不会让任务失败。"
      },
      {
        "type": "fix",
        "text": "Gemini 等你确认时会显示为等待，不再看起来像还在运行。"
      }
    ]
  },
  {
    "version": "1.1.0",
    "date": "2026-12-23",
    "summary": "新的主页、设置和用量页，Gemini 桌面端可以直接读写已授权的文件夹，失败原因说得清楚。",
    "items": [
      {
        "type": "feat",
        "text": "工作台有了主页：直接在这里写任务，选归属平台、后端、模型、推理强度、文件夹和权限。左侧会话栏常驻，会话按日期分组，点左上角 logo 随时回主页。"
      },
      {
        "type": "feat",
        "text": "Gemini 桌面端可以用自带的文件工具直接打开已授权的文件夹，图片就地查看；在设置里点一次就能请它授权，允许与否由你在 Gemini 的窗口里决定。"
      },
      {
        "type": "feat",
        "text": "任务失败时说明出了什么事、消息有没有发到 Gemini、下一步怎么办。检测到新版 Gemini 时会先只读检查一次窗口，认不出关键按钮就提醒。"
      },
      {
        "type": "feat",
        "text": "用量页把 Token 和费用放在最前面，列出缓存命中、新增输入、缓存写入和输出。后端没有上报费用时按公开单价折算，单价来自 models.dev，可以关闭自动更新。"
      },
      {
        "type": "feat",
        "text": "设置改为一次只看一栏，说明改成白话；后端颜色全站统一，成功提示几秒后自动消失，应用图标换成白底。"
      },
      {
        "type": "feat",
        "text": "Claude 桌面应用里的面板可以按「本对话」和「全部」筛选，打开先看会话列表，会话里有返回按钮。"
      },
      {
        "type": "fix",
        "text": "修复 Gemini 桌面端贴多张图时随机失败、上一轮没答完就放弃续聊、旧会话找不到，以及取消任务后输入框残留内容挡住后续任务。"
      },
      {
        "type": "fix",
        "text": "停止 Gemini 任务时只清除 Tensa 自己填入的文字，你改过的内容会保留；它等你确认时不再被自动回复。"
      },
      {
        "type": "fix",
        "text": "Gemini 桌面端下架了 Hydrogen，对应选项已移除。"
      }
    ]
  },
  {
    "version": "1.0.1",
    "date": "2026-12-22",
    "summary": "修复列表显示、脱敏、Git LFS 与安装问题，停止运行时暂停排队追问，并统一界面用词与可读性。",
    "items": [
      {
        "type": "feat",
        "text": "停止运行会同时暂停排队追问：内容保留并标为「已暂停」，点一次「继续」恢复整个队列；「立即切入」保持原行为。"
      },
      {
        "type": "feat",
        "text": "会话列表把最近 24 小时内需要登录、待补充输入和限额暂停的会话归入「需处理」，其余归入「已结束」，并可一键「全部清除」；登录失效时给出登录方法和重试按钮。"
      },
      {
        "type": "feat",
        "text": "新安装的默认权限上限改为「编辑与命令」，需要完全访问时可在设置里打开；已有设置不变。模型目录加入 Claude Haiku 5.5。"
      },
      {
        "type": "fix",
        "text": "修复网页工作台的编号列表全部显示为 1、嵌套列表被压平，以及按 Esc 关闭更新记录时连设置页一起退出。"
      },
      {
        "type": "fix",
        "text": "修复使用 Git LFS 的仓库无法创建 Worktree。LFS 文件本身的改动会被明确拒绝，避免写入未经 LFS 处理的内容。"
      },
      {
        "type": "fix",
        "text": "脱敏规则覆盖 DB_PASSWORD、clientSecret、Cookie 等带前缀或驼峰写法；Gemini 命令守卫检查反引号、双引号内的命令替换和针对主目录的 find 删除。"
      },
      {
        "type": "fix",
        "text": "命令行：upgrade 显示正确的 Tensa 版本并清理过期旧版本，doctor 列出需要更新的文件和修复命令，客户端配置为软链时可正常安装，并能找到通过 nvm、bun、volta、pnpm 安装的 Claude Code。"
      }
    ]
  },
  {
    "version": "1.0.0",
    "date": "2026-12-21",
    "summary": "Tensa v1.0.0 正式发布：本地优先的多智能体编排底座（Claude Code / Codex / Gemini Desktop / Antigravity），带来一键脚本安装、分阶段事务热升级与回滚、零 Python 原生宿主桥接、原地权限切换、分叉溯源与结构化脱敏诊断包。",
    "items": [
      {
        "type": "feat",
        "text": "全新品牌 Tensa 与 0 到 1 热更新体系：提供 macOS 一键安装脚本 install.sh 与 GitHub Releases 双架构预编译包（arm64/x64）、单次读取 SHA-256 防篡改校验、不可变 versions 冻结目录、五阶段原子切换事务与 tensa update-check / upgrade / rollback 一键升降级与回滚。"
      },
      {
        "type": "feat",
        "text": "全新 tensa CLI 与结构化脱敏诊断包：支持 install / status / doctor --strict / doctor --bundle / open / settings / uninstall；诊断包采用纯 JS ustar 编码（零登录名/组名元数据、全值凭证与 Cookie 脱敏、防覆写），排除数据库、提示词与代码，并对非 macOS 提供友好降级提示。"
      },
      {
        "type": "feat",
        "text": "全链路零 Python 原生底座与工作台升级：内置 Node.js 24 MCP 主机（18 项工具与原生系统加速模块）、Swift 原生双通道驱动与高并发优化、Claude Opus/Sonnet 5.6 适配、Codex/Claude 续接原地调整权限以及可点击的「分叉自」会话溯源。"
      },
      {
        "type": "fix",
        "text": "补齐 SQLite Schema 前向版本拦截、跨 Schema 升级自动快照恢复、无运行进程排他锁保护，以及 7.25.x 到 Tensa 1.0.0 两阶段无损本地迁移（含空库识别、中断续跑与旧版 Gemini 桥原址兼容；完整 7.x Beta 演进归档见 docs/history/pre-1.0.md）。"
      }
    ]
  },
  {
    "version": "7.25.0",
    "channel": "beta",
    "date": "2026-12-21",
    "summary": "使用 Node.js 24 原生重写 mac-agent-host 并合入核心守护进程，彻底消除外部 Python 依赖，同时落地分层安装解耦、首跑体验引导与高并发稳定性加固。",
    "items": [
      {
        "type": "feat",
        "text": "原生安全底座与 MCP 薄桥：扩展 dist/peercred.node 导出 hostsysAbi=1 原生文件系统与进程组检查能力，消除父目录软链替换竞态与僵尸进程误判；新增本地回环 Streamable HTTP 服务与轻量 Node 桥 dist/mac-agent-bridge.mjs（支持多版 MCP 协议与会话过期透明重连）。"
      },
      {
        "type": "feat",
        "text": "18 项宿主机工具 Node.js 24 全量内化：完整内置 fs_read（支持零依赖 PNG/JPEG/WebP/GIF 头解析）、fs_search（ripgrep 主路径与纯 Node 降级）、fs_write/fs_edit/fs_list、run_shell/job_*、mac_* 与 subagent_* 结构化交付，并将敏感路径黑名单与权限矩阵统一收敛。"
      },
      {
        "type": "feat",
        "text": "核心守护合入与平滑迁移：新增双轨宿主控制器（内置直连模式与旧外部桥平滑兼容）、条件常驻 LaunchAgent 与两阶段升级握手；自动检测存量外部配置避免双主冲突，并新增分层体检与三端一键复制接入配置。"
      },
      {
        "type": "fix",
        "text": "并发与生命周期加固：补齐后台残留进程回收与进程组身份校验防 PID 复用误杀、修复 12 小时会话过期 404 卡死、完善冷启动成员清理，并将 Swift 原生发送确认窗延长至 8 秒大幅降低偶发投递未知。"
      },
      {
        "type": "improve",
        "text": "首跑体验与性能优化：落地 L1/L2/L3 分层安装解耦与严格体检、单后端自动回退与只读试跑引导、Gemini MCP 三步就绪态；同时上线 503 排空退避重连、文件扫描与编辑预算、流式渲染缓存，并根治高并发下多类 Gemini 桌面端输入与列表异常。"
      }
    ]
  },
  {
    "version": "7.24.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "上线 Codex 切号自动感知与实时无副作用额度同步，根治多开并发解析失败以及驱动安全、三端 UI 一致性与文档隐私清扫问题。",
    "items": [
      {
        "type": "feat",
        "text": "Codex 切号自动感知与实时额度同步：新增脱敏账号指纹（0600 加盐 HMAC，绝不读邮箱或落盘凭证），目录级监听加节流兜底，按账号隔离冷却与在途任务归属，零模型调用直取新号实时 5h/7d 额度，并提供「刷新额度」快捷操作。"
      },
      {
        "type": "fix",
        "text": "根治多开并发与跨驱动关键缺陷：修复 Swift 新建任务轮询覆写有效界面树导致的失败回退，补齐发送前有界退避重试；修复混合驱动探测空窗回退，并加固附图续聊身份复核与中转目录丢回执保护。"
      },
      {
        "type": "fix",
        "text": "原生驱动与护栏全面收口：粘贴前复核菜单启用态、已连接目录按规范化路径全量比对、剪贴板租约状态机防迟到挂锁、死锁恢复严格校验 PID 归属、虚拟网卡按接口分段解析，并修复 Codex 分叉继承父会话旧额度的问题。"
      },
      {
        "type": "improve",
        "text": "三端 UI 与运维打磨：Overview 已清理 Worktree 归档会话支持扫把清扫、统一审批等待状态判定、侧栏未确认取消归入活跃态、设置页自检抽屉可控展开防轮询弹回，并全面清理文档中的个人路径。"
      }
    ]
  },
  {
    "version": "7.23.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "Swift 原生驱动支持纯后台图片粘贴与已授权目录连接/解绑，抽离独立共享桌面运行时，cua-driver 正式降级为完全可选增强（无 CUA 满血运行、0 警告）。",
    "items": [
      {
        "type": "feat",
        "text": "Swift 原生后台图片与目录驱动：新增 prepare / paste-image / detach-folder 子命令，采用辅助功能菜单纯后台毫秒级贴图与多层嵌套目录精确匹配，不抢焦点、不发全局按键，严格保证单次发送与单图单贴。"
      },
      {
        "type": "feat",
        "text": "独立共享桌面运行时与三段式视觉事务：新增 DesktopRuntime 与 NativeMediaTransaction（单锁准备、剪贴板租约逐图贴图、统一发送），保持严格界面变更状态记录与安全回落路径。"
      },
      {
        "type": "feat",
        "text": "cua-driver 正式可选化：未安装 CUA 时以纯原生驱动满血运行且 0 警告；已安装但离线或不兼容时自动平滑退回纯原生，不再阻塞整机调度。"
      },
      {
        "type": "fix",
        "text": "同步修复并发新建任务与长对话节点预算、深层菜单误触拦截、以及投递待核实状态误标「待补充输入」并常驻「需处理」分组的问题。"
      }
    ]
  },
  {
    "version": "7.22.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "Swift 原生驱动支持后台模型切换与可见侧栏多会话导航，补齐安全状态机与单层混合回退，并修复概览中已清理 Worktree 的子代理会话消失问题。",
    "items": [
      {
        "type": "feat",
        "text": "Swift 原生后台切模型：基于主窗口剪枝扫描唯一弹出层与精确匹配收起协议，新任务后台切换模型不激活窗口、绝不发送全局快捷键。"
      },
      {
        "type": "feat",
        "text": "Swift 原生可见侧栏多会话导航：引入四态选中判定、切会话源草稿保护与三重聚焦核验（含同名会话消歧），并新增带后台保护的会话检视能力。"
      },
      {
        "type": "fix",
        "text": "安全与状态收口：修复异常路径丢失界面变更标记的隐患，收窄辅助功能 IPC 错误分类，屏幕外会话准确返回不可见状态杜绝误判已停止。"
      },
      {
        "type": "fix",
        "text": "Overview 列表修复：已合入并清理 Worktree 的子代理会话保留在当前主对话概览与「全部历史」中不再消失。"
      }
    ]
  },
  {
    "version": "7.21.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "Swift 原生驱动实现固定标识签名、原生后台启动、微秒级死锁保护与按操作路由，并修复 Codex 额度超 30 分钟消失与 Overview 顶栏计数显示问题。",
    "items": [
      {
        "type": "feat",
        "text": "固定标识签名与防篡改收口：构建流程为原生辅助工具写入固定签名标识（消除临时标识漂移），补齐监听入口完整性校验，并在辅助功能未授权时明确提示授权步骤。"
      },
      {
        "type": "feat",
        "text": "原生后台启动与按操作路由：采用系统后台启动方式，升级微秒级进程启动时间归属校验与死锁重启后二次强制预检；未安装 CUA 时原生纯文本任务可直接运行。"
      },
      {
        "type": "fix",
        "text": "安全不变量加固：写入与停止前优先锁存界面变更态、收紧续聊标题身份核验、显式原生模式绝不静默回退，以及思考流持锁期间禁用自动展开。"
      },
      {
        "type": "fix",
        "text": "Overview 体验修复：未过重置时间的 Codex 额度胶囊不再因 30 分钟未采样而消失；顶栏运行角标在 0 运行时保持克制隐藏。"
      }
    ]
  },
  {
    "version": "7.20.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "Gemini 桌面端启动与网络护栏全面可配置化，默认开箱直启 /Applications/Gemini.app，同时保留可选的自定义启动器、虚拟网卡前缀与时区校验。",
    "items": [
      {
        "type": "feat",
        "text": "新增 platforms.gemini-desktop.launchGuards 可选配置（自定义启动器路径、虚拟网卡前缀、时区文件），默认空值即直启 /Applications/Gemini.app；启用自定义启动器后严格拒绝绕过，配置变更即时生效。"
      },
      {
        "type": "improve",
        "text": "全面解除启动预检与恢复模块中的个人路径硬编码，支持按自定义应用动态识别进程并按需启用网络与时区校验。"
      },
      {
        "type": "improve",
        "text": "设置页 Gemini 桌面端卡片新增折叠区「启动与网络护栏（可选）」，深度自检项按实际启用项动态展示。"
      }
    ]
  },
  {
    "version": "7.19.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "建立 cua-driver 特征契约适配层与一键升级验证脚本 verify:cua，修复 0.77.0 兼容性问题，补齐原生独立找窗与防错发安全护栏，并升级三端诊断展示。",
    "items": [
      {
        "type": "feat",
        "text": "新增 cua-compat.mjs 特征契约与分层探活层：通过状态、健康报告与按二进制缓存的工具描述校验完成零 GUI 冒烟（不拉起离线服务、不因缺录屏权限误报），并在版本错配或工具弃用时精准提示。"
      },
      {
        "type": "feat",
        "text": "新增 npm run verify:cua（支持 --live / --strict / --json），可在升级 cua-driver 后快速完成离线契约、守护冒烟与可选单次只读活窗验证。"
      },
      {
        "type": "fix",
        "text": "修复 cua-driver 0.77.0 兼容性缺陷：精准识别拒绝与未知工具错误不再误判为投递未知，修复单键按键、粘贴菜单查询时机、窗口列表过滤、视觉超时及 64KB 脚本上限校验。"
      },
      {
        "type": "improve",
        "text": "原生驱动独立健壮化：Swift 新增只读窗口发现解除外部依赖，补齐界面变更故障封闭护栏、草稿未知态拦截、续聊模型双次复核与显式原生零外部调用保证。"
      },
      {
        "type": "improve",
        "text": "三端诊断体验升级：Gemini 深度自检改为动态分母并纳入可选 CUA 版本状态，CUA 不可用且原生就绪时给出清晰切换引导。"
      }
    ]
  },
  {
    "version": "7.18.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "全链路稳定性大加固：根治 Gemini 断连误判与 Claude 握手超时，打通 Worktree 防误删与自动瘦身清理闭环，修复核心队列、唤醒、统计边界与多项 UI 细节。",
    "items": [
      {
        "type": "fix",
        "text": "Gemini 桌面端加固：外部驱动离线不再丢弃错误输出或误判为投递未知（支持发送前退避重试与快速探活）；修复续聊聚焦错误、并行思考流固定窗口、剪贴板原错保留与中转锁隔离。"
      },
      {
        "type": "fix",
        "text": "Claude 握手预算升级为 45s–90s 负载自适应并支持发送前自动重试与新会话 ID 轮换；默认桌面通知补齐未确认取消与按后端去重的限额冷却提醒。"
      },
      {
        "type": "fix",
        "text": "Worktree 安全闭环：合入后自动清理改走非强制保护且不再将清理失败误报为合入失败；新增目标分支锁、盲删保护、主代理待处理 Worktree 摘要、归档拦截与孤儿分支清理。"
      },
      {
        "type": "improve",
        "text": "存储与备份自动瘦身：新增迁移备份与临时文件滚动清理、卸载还原备份保护、读文件工具输出入库截断、历史事件原地瘦身与增量数据库压缩，构建产物全面改为原子替换。"
      },
      {
        "type": "fix",
        "text": "核心状态机与统计修复：修复排队幂等回执、孤立槽位恢复、插话降级持久化、多宿主限流隔离、零退出码静默成功拦截，以及跨会话用量聚合与模型窗口对齐。"
      },
      {
        "type": "improve",
        "text": "UI 与交互打磨：Overview 扫把可清扫已停止异常项、历史异常项不再强压运行中任务、「其他对话」仅显示运行中与审批中项，默认额度展示剩余百分比并消除残余蓝色焦点框。"
      }
    ]
  },
  {
    "version": "7.17.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "上线跨宿主主对话原生归因与嵌入式工作台、主代理全权管理 Worktree 闭环、原生可点击桌面通知、四后端统一超时与环境隔离，以及跨会话用量与缓存洞察。",
    "items": [
      {
        "type": "feat",
        "text": "Claude.app（Code）与 ChatGPT.app（Codex）零 Hook 接入原生主对话归因与嵌入式工作台自动绑定（支持本对话与本宿主全部切换及可逆清扫）。"
      },
      {
        "type": "feat",
        "text": "主代理全权接管 Worktree 生命周期：subagent_run 新增 worktree_apply（支持 cleanupAfter）与 worktree_cleanup，保持 6 工具精简，移除列表中的「待审阅」打扰角标。"
      },
      {
        "type": "feat",
        "text": "新增四后端统一可配硬超时/空闲 Watchdog 与按后端代理/跨厂商 API 密钥隔离，并在设置页提供折叠配置入口。"
      },
      {
        "type": "feat",
        "text": "设置页新增懒加载「用量」洞察视图，按 7/30/90 天与全部汇总总 Token、缓存命中节省、按后端明细、每日趋势与高用量会话。"
      },
      {
        "type": "improve",
        "text": "重构 macOS 原生可点击桌面通知（默认仅提醒需人工介入的阻塞项，点击直达对应主对话，设置页支持开关与测试）；独立网页控制台默认 90% 满屏缩放。"
      },
      {
        "type": "fix",
        "text": "修复 Gemini 桌面端发送前遇瞬态辅助功能错误被误判挂死的缺陷（按阶段隔离重试并保留草稿保护），排除系统投递错误误弹提问卡。"
      }
    ]
  },
  {
    "version": "7.16.1",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "精简网页标题与透明三点三角图标，修复点击历史会话后列表跳底问题，并将控制台侧栏升级为简洁时间流 + 行内可点主对话标签与紧凑固定底栏。",
    "items": [
      {
        "type": "improve",
        "text": "控制台左侧会话列表回归简洁时间流（进行中 / 已完成），移除多余分组开关；会话行内显示所属主对话小标签，点击可一键只看该主对话并支持顶部芯片随时清除。"
      },
      {
        "type": "fix",
        "text": "修复点击历史会话标记已读后掉到列表最底端的排序跳动问题，已完成列表改按更新时间稳定倒序。"
      },
      {
        "type": "fix",
        "text": "修复侧栏列表较短时中段出现大块空白与按钮漂浮的问题，底部收纳为单行紧凑操作栏；同步精简网页标签页标题并更换透明三角图标。"
      }
    ]
  },
  {
    "version": "7.16.0",
    "channel": "beta",
    "date": "2026-12-20",
    "summary": "上线双向结构化提问卡、上下文溢出交接与一键跨家族复核、MCP 结构化输出与背压保护；支持 Overview 可逆临时清扫、控制台按主对话归组，并统一打磨双端细节。",
    "items": [
      {
        "type": "feat",
        "text": "新增子代理双向结构化提问卡（单选/多选/自由补充，严格隔离安全审批，支持发送回复或填入草稿）、高上下文占用交接草稿，以及「用另一模型复核」一键跨家族只读评审入口。"
      },
      {
        "type": "feat",
        "text": "Overview 列表清扫升级为非破坏性高水位临时收起，支持「已收起 N / 仅看当前」一键展开历史记录，彻底修复切换主对话时旧会话短暂闪回的问题。"
      },
      {
        "type": "feat",
        "text": "全屏与网页端历史侧栏默认按真实主对话标题归组折叠，并精简移除冗余状态筛选条，保留后端筛选与来源筛选。"
      },
      {
        "type": "improve",
        "text": "全部 6 个 MCP 工具新增 structuredContent 与防爆栈背压保护，subagent_read(prompt) 支持 UTF-16 安全分页。"
      },
      {
        "type": "fix",
        "text": "网页控制台顶部运行计数对齐原生呼吸蓝点与数字样式，修复顶栏后端蓝点光晕左侧裁切，并消除搜索框与首条会话的双层蓝框。"
      }
    ]
  },
  {
    "version": "7.15.0",
    "channel": "beta",
    "date": "2026-12-19",
    "summary": "上线主动额度预警与冷却持久化、限额挂起带摘要另开与到点提醒、MCP 运行中插话与只读 Diff 预检、宽屏并排 Diff 及双端运维筛选升级。",
    "items": [
      {
        "type": "feat",
        "text": "新增主动额度探测（Codex App Server / Rollout 双路 5h/7d 实时窗口与 85% 预警）、冷却状态持久化，以及 Overview 轻量只读额度胶囊与派前红绿灯。"
      },
      {
        "type": "feat",
        "text": "引入限额挂起终态、冷却条「到点提醒我」（仅发桌面通知，不自动续跑）及可编辑「带摘要另开」内联交接草稿。"
      },
      {
        "type": "feat",
        "text": "MCP 开放运行中排队与非中断插话及 Worktree 只读冲突预检，上线 macOS 桌面介入通知、宽屏并排 Diff、目录选择器、静默提示与全键盘搜索。"
      },
      {
        "type": "improve",
        "text": "全屏历史侧栏新增后端/状态筛选工具栏，Web 控制台顶栏补齐运行计数徽标；数据库迁移前自动生成 0600 快照，Claude/Codex CLI 支持动态 PATH 免重启寻址。"
      },
      {
        "type": "fix",
        "text": "修复 Gemini 模型选择器与并行同目录过程遥测、清理漏扫兄弟 Worktree、Codex 空成功拦截及多项状态一致性与热升级回滚边界。"
      }
    ]
  },
  {
    "version": "7.14.0",
    "channel": "beta",
    "date": "2026-12-19",
    "summary": "多条队列/立即切入与限额冷却保护、实验性原生插话与 agy ACP 探测、Gemini 混合驱动与诊断清理中心上线，核心大文件完成无环拆分。",
    "items": [
      {
        "type": "feat",
        "text": "运行中支持多条待发队列与单条立即切入、编辑及撤回，单事务原子接力主控唤醒并拦截撞限额后的盲目连派。"
      },
      {
        "type": "feat",
        "text": "设置页新增「诊断与清理」中心，支持版本与有效权限检视、Gemini 深度自检以及 Worktree 与历史备份手动安全清理。"
      },
      {
        "type": "feat",
        "text": "新增实验性 Codex 原生不中断插话开关与 agy ACP 能力探测，支持跨目录上传截图自动安全暂存及空闲自动热升级。"
      },
      {
        "type": "improve",
        "text": "Gemini 桌面端升级混合驱动（原生读取/停止与辅助写入），加入三态防重贴与单次前台升级保护。"
      },
      {
        "type": "improve",
        "text": "补全宿主原生子代理与 agy CLI 详细过程时间线、规划里程碑及主代理自主调度指导。"
      },
      {
        "type": "refactor",
        "text": "将核心协调器、Gemini 驱动与工作台视图三大模块拆分为严格无环子模块，提升长期可维护性。"
      }
    ]
  },
  {
    "version": "7.13.0",
    "channel": "beta",
    "date": "2026-12-13",
    "summary": "原生页恢复会话与设置双视图并新增独立工作台归属，统一四端主对话流轨迹与三宿主内置子代理观测，优化流式传输、缓存冻结与底层连接性能。",
    "items": [
      {
        "type": "feat",
        "text": "Antigravity 原生 /subagents 页面恢复会话与设置双视图，新增独立「工作台」归属筛选与双端统一新建会话弹窗。"
      },
      {
        "type": "feat",
        "text": "支持只读观测 Antigravity、Claude Code、Codex 三宿主内置子代理，并统一四端主对话流过程轨迹。"
      },
      {
        "type": "improve",
        "text": "升级零子进程 peercred 凭证校验、SQLite v8 索引与流式内存 LRU，消除侧栏高频闪屏与滚动条遮挡。"
      },
      {
        "type": "fix",
        "text": "补齐脱敏与环境卫生护栏、实时上下文与生成速度统计，对齐原生面板与独立网页控制台布局。"
      }
    ]
  },
  {
    "version": "7.12.0",
    "channel": "beta",
    "date": "2026-12-12",
    "summary": "设置页可查看版本和更新记录，界面与后台不一致时会提示。",
    "items": [
      {
        "type": "feat",
        "text": "统一插件版本与构建指纹元数据，设置页可查看当前版本、构建号与历史更新记录，前后端不一致时自动提示。"
      },
      {
        "type": "improve",
        "text": "统一品牌标识、多宿主配置入口与本机目录选择交互。"
      }
    ]
  },
  {
    "version": "7.11.0",
    "channel": "beta",
    "date": "2026-12-12",
    "summary": "Gemini 交付结果时会核对当前任务和文件内容，减少签名缺失提醒。",
    "items": [
      {
        "type": "improve",
        "text": "Gemini 桌面端交付结果前核对当前任务标识与输出文件内容，降低多任务串台与空交付风险。"
      },
      {
        "type": "fix",
        "text": "减少非必要的签名缺失提醒，提升长任务完成态与待审批状态识别准确度。"
      }
    ]
  },
  {
    "version": "7.10.1",
    "channel": "beta",
    "date": "2026-12-12",
    "summary": "Gemini 发送图片前会再次确认附件，续聊时保留已有草稿。",
    "items": [
      {
        "type": "fix",
        "text": "Gemini 桌面端发送图片前再次确认附件芯片与上传状态，避免漏图或空发。"
      },
      {
        "type": "improve",
        "text": "会话切换与续聊过程中保留未发送草稿与引用内容。"
      }
    ]
  },
  {
    "version": "0.1.0",
    "channel": "beta",
    "date": "2026-12-07",
    "summary": "独立外部子代理插件首发，建立单实例守护进程、SQLite 单写者存储、6 个 MCP 编排原语及双端控制台底座。",
    "items": [
      {
        "type": "feat",
        "text": "上线独立单实例 Sidecar 守护进程、node:sqlite 单写者数据库与 subagent_* 六大 MCP 编排原语。"
      },
      {
        "type": "feat",
        "text": "接入 Claude Code、OpenAI Codex 与 Gemini Desktop 后端，支持 Git Worktree 隔离审阅与零轮询原生唤醒。"
      }
    ]
  }
];
