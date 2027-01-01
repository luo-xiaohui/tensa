<div align="center">

<img src="assets/logo.svg" width="72" alt="">

# Tensa

让 Claude 把活派给 Codex，做了什么都看得见。

在 Claude Code、Claude 桌面应用、Codex 和 Antigravity 里都能用，可以把任务派给你电脑上的 Claude Code、Codex、Gemini 桌面应用或 Antigravity CLI。

[English](README.md) · [更新日志](CHANGELOG.md) · [安全说明](SECURITY.md) · [参与开发](CONTRIBUTING.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-CN/session-dark.webp">
  <img src="docs/images/zh-CN/session.webp" alt="Claude 派给 Codex 的一次代码审查：左边是会话列表，右边能看到每一步操作和最后的结论">
</picture>

## 它是做什么的

Claude Code、Codex、Antigravity 都能派子代理，但只能派自己家的。装上 Tensa 以后，它们可以把任务交给你电脑上别家的代理：Claude Code、Codex、Gemini 桌面应用，或者 Antigravity CLI。

你还是在原来的应用里说话。比如对 Claude 说：

> 让 Codex 只读审查 `src/auth`，再让 Gemini 对照 `shots/` 里的设计稿看一遍结算页。两边的结果你先核对，确认有问题的再改。

Claude 会派出两个任务，等结果回来，核对后动手改。两个子代理读了哪些文件、跑了什么命令、怎么得出结论，都能在旁边的面板里一步步看。

## 安装

### 开始前需要准备什么

- 一台 **macOS 14 或更新版本**的 Mac（Apple 芯片和 Intel 都可以）。
- **一个你平时对话的应用**：Claude Code、Claude 桌面应用、Codex、Antigravity，或者直接用 Tensa 自带的浏览器工作台。
- **至少一个能干活的子代理**：Claude Code、Codex、Gemini 桌面应用或 Antigravity CLI。如果你已经装了 **ChatGPT 桌面应用**，里面自带 Codex，可以直接用来干活；如果你只有 **Claude 桌面应用**，它只负责和你对话，还需要再装一个能干活的代理（比如 Claude Code 或 Codex）。
- **不需要提前装 Node.js**：Tensa 会自带一份官方 Node 24.24.0（下载约 28 MB），装在 `~/.local/share/tensa/runtime/bin/node`，不会改动你电脑上原来的 Node.js。

### 方式一：让代理帮我装

把下面这句话直接发给**能在本机执行命令的代理**（例如 Claude Code、Codex 或 Antigravity）：

> 请按 https://github.com/luo-xiaohui/tensa/blob/main/README.zh-CN.md#安装 的步骤帮我安装 Tensa，装完后帮我运行 `~/.local/bin/tensa open` 打开工作台；登录和系统授权留给我自己点。

普通的网页聊天窗口或没有本机执行能力的对话应用没法替你跑安装脚本，请用下面的“我自己装”。

### 方式二：我自己装

打开终端，复制运行这一行命令：

```sh
curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
```

### 装完后会发生什么

首次在终端装完后，Tensa 会自动接上你电脑上检测到的应用并打开工作台；末尾如果列出了需要重开的应用，重开一下即可。打开工作台后，首页的清单会告诉你还差哪一步（比如登录、授权，或点一次只读试跑确认跑通）。就算电脑上暂时没装其他应用，安装也会完成，工作台里会直接说明还缺什么。

### 使用 Gemini 桌面应用

1. 打开 Tensa 工作台，在引导清单或设置里点 **前往授权**，系统会直接打开“系统设置 → 隐私与安全性 → 辅助功能”。在列表里打开 Tensa 后台进程对应的开关；如果列表里还没有，点工作台里的 **在访达中显示** 并拖进列表，切回工作台会自动重新检查。
2. 可选：让 Gemini 自己打开项目文件夹。在工作台进入 **设置 → 后端配置 → Gemini Desktop**，选“直连文件夹模式（可选）”，在“可以访问的文件夹”里点授权，再到 Gemini 弹出的框里点 Allow。不做这一步，文件和图片由 Tensa 在后台转交。
3. 想让 Gemini 能执行本机命令，在 **设置 → 后端配置 → Gemini Desktop → 本机工具** 里按提示一键预填，或运行 `~/.local/bin/tensa install --gemini-host` 按提示填进 Gemini 设置里的 Custom Local MCP。

## 为什么这样做

**不做新的主代理。** Tensa 没有自己的模型，也不接管你的对话。计划、判断和最后动手改代码，仍然是主代理的事。Tensa 只加了六个工具，让它能叫到外援。哪天不想用了，卸载就行，原来的应用不受影响。

**用你已经装好的东西。** 后端就是你本机上登录过的那几个应用。Tensa 不要 API Key，不替你转发请求。各家额度各算各的，一家快用完了，可以把活派给另一家。

**让不同厂商的模型互相检查。** 模型检查自己写的代码时，容易把同一个错误再放过去一次。换一家来看，常常能看出别的问题。主代理可以把任务交叉派给 Claude、Codex、Gemini 和 Antigravity，也可以直接在会话底部输入框切换后端继续。

**不知道就说不知道。** 任务派出去却没有回音时，Tensa 会写明“结果不确定”，不会当作成功，也不会自己再派一遍。失败时会告诉你发生了什么、消息到底有没有发出去、下一步怎么办。

**东西都留在本机。** 会话、日志和数据库都在你的电脑上，没有账号，也不收集使用数据。Tensa 自己只有两处会联网：每天到 GitHub 看一次有没有新版本，打开用量页时到 models.dev 更新模型单价。两处都能在设置里关掉。

## Gemini 桌面应用也能当子代理

Gemini 的 macOS 应用没有给别的程序用的接口。Tensa 通过 macOS 的“辅助功能”在后台操作它：开新对话、选模型、发消息、贴图、读回复。平时它不会跳到前台，你可以继续用电脑。

- 用的是 Gemini 桌面应用自己的额度，和 Antigravity CLI 分开算。Tensa 从 Gemini 设置的 **Usage limits** 页读取 5 小时和 7 天额度。派新任务、续聊或点击「刷新额度」时，如果设置窗口没开，Tensa 会打开一次：Gemini 到前面闪一下，之后窗口留在后面，后台读取不会打扰你。
- 授权一次文件夹，Gemini 就能直接打开项目里的文件和图片。没授权也能用，图片会改成粘贴发送。
- 需要执行命令时，走 Tensa 内置的本机工具，同样受任务权限约束。
- Gemini 正在回答别的问题时，续聊和补图最多等它两分钟，不会打断。
- Gemini 更新以后，Tensa 会先看一眼输入框、模型按钮这些位置还认不认得，不认得就提醒你。

有两点要先知道。一是 Google 没有给这个应用提供自动操作的官方途径，通过辅助功能操作它可能不符合服务条款，用不用请自己看过条款再定。不用的话关掉这个后端就行，另外三个不受影响。

二是 Gemini 自带的文件工具既能读也能写，Tensa 拦不住。所以只读任务默认不让它碰文件夹，改用 Tensa 自己的只读工具。你可以在设置里放开，放开后 Tensa 会在任务结束时检查 Git 仓库有没有被改动。

## 能接哪些应用

在这些应用里派任务：

| 主代理 | 界面 | 子代理做完以后 |
| :--- | :--- | :--- |
| Antigravity | 右侧概览里的列表，加一个完整页面 | 自动叫醒主对话 |
| Claude Code、Claude 桌面应用 | 桌面应用里有可以展开的面板 | 可以自动叫醒主对话（在设置里打开） |
| Codex | 桌面应用里有面板，侧栏里随时能打开 | 主代理等结果，拿到后继续 |
| 浏览器工作台 | `~/.local/bin/tensa open` | 自己派、自己看 |

任务可以派给：

| 子代理 | 看图 | 联网检索 | 续聊 | 分叉会话 | 独立工作区 | Token 统计 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Claude Code | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Codex（含 ChatGPT 桌面应用自带版本） | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Gemini 桌面应用 | ✓ | ✓ | ✓ | | | |
| Antigravity CLI | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

**看图**：Codex 和 Gemini 会把图片附在消息里。Claude Code 和 Antigravity CLI 是自己打开工作目录里的图片，任务里写明文件名就行。

**联网检索**：Claude Code、Codex 和 Antigravity CLI 默认关闭，只能在只读任务里打开，免得网页里的内容影响到能改文件的代理。Gemini 自带联网，需要时会自己搜，Tensa 没法直接关掉。

## 界面

按 `⌘ 空格` 搜索「Tensa」，或运行 `~/.local/bin/tensa open` 打开工作台。你可以在这里直接派任务，选哪家的代理、哪个模型、在哪个目录、给多大权限：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-CN/home-dark.webp">
  <img src="docs/images/zh-CN/home.webp" alt="工作台主页：中间是任务输入框，下面选目录和权限，左边是按日期分组的会话">
</picture>

用量页列出每个后端、每个模型用了多少 Token、折合多少钱。Claude 的费用以它自己上报的为准，其他后端按公开的 API 单价折算。用订阅登录的不会按这个数扣费，它只适合用来比较。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-CN/usage-dark.webp">
  <img src="docs/images/zh-CN/usage.webp" alt="用量页：Token、费用、运行次数和总耗时，下面是每天的柱状图">
</picture>

<table>
<tr>
<td width="320">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-CN/panel-dark.webp">
  <img src="docs/images/zh-CN/panel.webp" width="300" alt="Claude 桌面应用里的 Tensa 面板">
</picture>
</td>
<td valign="top">

在 Claude 和 Codex 的桌面应用里不用离开对话。说一句“列出子代理”，面板就会出现在对话里，还可以展开到侧边。关掉以后想再打开：在 Codex 里点侧栏的“＋”→“更多工具”→ Tensa，固定住以后一点就开；在 Claude 里再说一次“列出子代理”，面板会重新出现在对话最底下；也可以在输入框上方装一个按钮：

```bash
claude plugin marketplace add ~/.local/share/tensa/current/assets/claude-panel
claude plugin install tensa-panel@tensa
```

用过 Tensa 的对话里会出现这个按钮。想让它不经过模型直接打开，就在 Claude Code 的权限规则里允许 `mcp__tensa__subagent_list`，这个工具只能列出子代理。不加这条规则时，Claude 可能会先问你，或者自己去调用。

默认只列当前对话派出的任务，点“全部”能看到其他对话的。点进任意一个，可以看过程、接着追问，或者停掉它。

</td>
</tr>
</table>

截图里的项目和数据是为演示编的。

界面、命令行和安装脚本都有中文和英文。新安装跟随系统语言，从旧版升级上来的保持中文。想换就到“设置 → 默认策略 → 语言”，命令行和安装脚本也可以用 `TENSA_LANG` 指定。

## 权限和隔离

每个任务都有一个权限，不会超过你在设置里定的上限：

| 权限 | 能做什么 |
| :--- | :--- |
| 只读 | 看文件、回答问题 |
| 编辑代码 | 改工作目录里的文件，不跑命令（Codex 没有这一档） |
| 编辑与命令 | 改文件，也能跑测试、构建 |
| 完全访问 | 不限于当前目录。需要你自己把上限调到这一档 |

想让子代理放手改，又不想弄乱手上的代码，可以让它在独立工作区（Git Worktree）里做。做完先看改动，再决定合并还是丢掉。有冲突会提前告诉你。

各家怎么执行这些限制并不一样：Claude 和 Codex 有系统级沙箱，Antigravity CLI 靠它自己的权限设置，Gemini 桌面应用主要靠约定和事后检查。处理不放心的代码时，请优先用前两个。细节见[安全说明](SECURITY.md)。

## 进阶安装、钩子与卸载

### 手动选择应用、离线安装与网络代理

- **安装脚本会保持干净**：`install.sh` 不会改动 `~/.zshrc` 或其他 shell 配置文件，也不依赖外部 `node` 在 `PATH` 里。安装中断后直接重跑命令即可断点续装，不会重复接入已跳过的应用。
- **控制是否自动接入或打开工作台**：只装程序不接入应用，运行 `curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh -s -- --skip-setup`；不自动打开工作台可加 `--no-open`（代理或 CI 环境下默认也不会自动弹开）。之后随时运行 `~/.local/bin/tensa install --auto` 接入新装的应用。
- **只接指定应用**：在 `~/.local/bin/tensa install` 后组合 `--claude`、`--codex`、`--claude-desktop`、`--antigravity`；只用浏览器工作台加 `--service-only`。如果 Antigravity 插件路径已被占用，先检查归属再决定是否移走。
- **国内网络、代理与离线安装**：下载安装包和内置 Node 时会自动遵循 `HTTPS_PROXY`、`HTTP_PROXY` 和 `ALL_PROXY`。如果官方 Node 源连不上，会自动尝试同校验值的备用镜像；仍不可达时会优先复用本机已有的 Node 24.2+，或给出离线安装说明。你也可以用 `NODE_BIN=/path/to/node` 指定已有 Node，或从 Release 页面下载安装脚本和安装包离线安装：把 Node 官方的 `node-v24.24.0-darwin-arm64.tar.xz`（Intel 用 `x64`）放在安装包旁边，再运行 `sh install.sh --tarball <安装包> --sha256 <校验值> --auto`。
- **已有老用户升级**：以前装过 Tensa 的电脑重跑安装脚本或升级时，会沿用原来的 Node 运行环境。注意：使用自带 Node 安装的版本不能回滚到 `1.4.0` 及更早版本。

### 钩子与脚本等待

- **让 Claude 自己接着干**：在“设置 → 默认策略”里打开“做完后自动叫醒 Claude”，或运行 `~/.local/bin/tensa hook install --claude`。之后 Claude 派完任务可以先停下，做完了会自动醒来继续，差不多同时完成的几个任务只叫醒一次。它会在 `~/.claude/settings.json` 里加两条钩子，运行 `~/.local/bin/tensa hook uninstall --claude` 就还原。`claude -p` 这种一次性运行结束就退出，叫不醒，仍会等结果。已经开着的对话要重新打开才生效。
- **工作中提醒 Codex**：在“设置 → 默认策略”里打开“工作中提醒 Codex”，或运行 `~/.local/bin/tensa hook install --codex`，首次在 Codex 里用 `/hooks` 确认信任。子任务做完后，Codex 下次用完工具时会收到任务编号、状态和取回方法。空闲时叫不醒，仍需用 `subagent_wait` 等结果。关掉开关或运行 `~/.local/bin/tensa hook uninstall --codex` 会从 `$CODEX_HOME/hooks.json`（默认 `~/.codex/hooks.json`）里去掉这条钩子。
- **脚本等待**：写脚本时用 `~/.local/bin/tensa wait <runId...> --watch --json` 等待任务完成。

### 卸载与数据清理

运行 `~/.local/bin/tensa uninstall` 会删除：

- 后台服务配置（`~/Library/LaunchAgents/io.tensa.daemon.plist`）
- 写入 Claude Code、Codex、Claude 桌面应用和 Antigravity 的 Tensa 接入项与技能文件（仅移除 Tensa 自己的条目，不改动你的其他配置）
- Tensa 安装的 Claude / Codex 钩子（还原原配置文件）
- `~/Applications/Tensa.app` 以及属于 Tensa 的 `~/.local/bin/tensa` 命令链接

为防止误删记录，`tensa uninstall` **会保留**下面两个目录：

1. **程序与内置 Node 目录**：`~/.local/share/tensa`（已安装版本与自带 Node 运行时，约 120 MB）
2. **会话与数据目录**：`~/Library/Application Support/Tensa`（会话历史、SQLite 数据库、设置与备份）

如果确认不再需要这些文件，可以手动删掉（也可以只删其中一个）：

```sh
rm -rf ~/.local/share/tensa ~/Library/Application\ Support/Tensa
```

## 常用命令

不需要配置环境变量，直接运行 `~/.local/bin/tensa` 即可；如果你自己把 `~/.local/bin` 加进了 `PATH`，也可以直接输入 `tensa`。

| 命令 | 用途 |
| :--- | :--- |
| `~/.local/bin/tensa open` | 打开工作台 |
| `~/.local/bin/tensa settings` | 打开设置 |
| `~/.local/bin/tensa status` | 看后台服务是否在运行，不会把它叫醒 |
| `~/.local/bin/tensa doctor` | 检查安装、权限和后端，并列出近 7 天的失败 |
| `~/.local/bin/tensa upgrade --version latest` | 升级。新版本起不来会自动换回旧版 |
| `~/.local/bin/tensa rollback` | 换回上一个版本 |
| `~/.local/bin/tensa uninstall` | 卸载，并列出保留了哪些数据 |

<details>
<summary>全部参数</summary>

| 命令 | 参数 |
| :--- | :--- |
| `install` | `--auto`、`--claude`、`--codex`、`--claude-desktop`、`--antigravity`、`--gemini-host`、`--no-gemini-host`、`--service-only`、`--claude-hook`、`--no-claude-hook`、`--claude-stop-hook`、`--open`、`--no-open`、`--force`、`--dry-run`、`--json` |
| `wait` | `<runId...>`、`--watch`、`--mode all/any`、`--timeout <毫秒>`、`--json` |
| `hook` | `install / status / uninstall`、`--claude [--stop-hook]`、`--codex`、`--dry-run`、`--json` |
| `doctor` | `--strict`、`--gemini-host`、`--bundle [路径]`、`--json` |
| `update-check` | `--force`、`--json` |
| `upgrade` | `--version <版本\|latest>`，或 `--from <安装包> --sha256 <校验值>`；`--force`、`--gemini-host`、`--dry-run`、`--json` |
| `rollback` | `--to <版本>`、`--restore-db-backup <备份>`、`--gemini-host`、`--dry-run`、`--json` |
| `status` | `--json` |
| `uninstall` | `--force`、`--json` |

`~/.local/bin/tensa doctor --bundle` 会生成一份诊断包，方便提问题时附上。里面不含数据库、提示词和源码，密钥和个人路径会被抹掉。日志里仍可能有普通的报错文字，发出去之前请自己看一眼。

</details>

## 工作原理

```mermaid
flowchart LR
  A["Claude Code / Codex / Antigravity"] -->|MCP| D["Tensa 后台服务"]
  B["浏览器工作台"] --> D
  D --> C1["Claude Code"]
  D --> C2["Codex"]
  D --> C3["Gemini 桌面应用"]
  D --> C4["Antigravity CLI"]
  D --- S[("本机 SQLite")]
```

主代理通过六个本地工具把任务交给本机的 Tensa 后台服务。服务由 macOS 按需启动，只接受本机当前用户的连接，会话存在 `~/Library/Application Support/Tensa`。子代理的回复交还给主代理时会标明“这是外部内容”，避免里面夹带的文字被当成指令。

<details>
<summary>六个 MCP 工具</summary>

| 工具 | 用途 |
| :--- | :--- |
| `subagent_run` | 派新任务、续聊、排队或中途插话，也用来合并和清理独立工作区 |
| `subagent_wait` | 等一个或几个任务结束 |
| `subagent_list` | 列出会话，查看各后端能不能用、还剩多少额度 |
| `subagent_read` | 分页读取输出、步骤、单次工具调用、改动，或当时的提示词 |
| `subagent_fork` | 从已完成的 Claude、Codex 或 Antigravity CLI 会话分出一个新会话 |
| `subagent_abort` | 停止任务 |

在 Antigravity 里服务名是 `tensa_core`，其他应用里是 `tensa`。

</details>

## 已知限制

- 后台服务只支持 macOS。Linux 上能构建、跑部分测试，也能用 `status`、`doctor` 和 `update-check`。Windows 还在试验。
- Gemini 桌面应用大改界面时，Tensa 可能暂时用不了，要等更新。发现不对时它会提醒你。
- Gemini 桌面应用不提供 Token 数，所以用量页里它只有次数和耗时。
- 费用没有计入长上下文加价，可能比实际略低。

## 从源码构建

```sh
git clone https://github.com/luo-xiaohui/tensa.git
cd tensa
npm ci
npm run build -- --require-gemini-native
npm test
```

Linux 上用 `npm run build:js` 和 `npm run test:portable`。提交改动前请看[参与开发](CONTRIBUTING.md)。

## 名字的由来

Tensa 来自 *tensegrity*（张拉整体）——一种靠连续张力把彼此独立的刚性杆件拉成整体的结构，杆件之间并不直接焊死，受力却由整体共同分担。这里的思路也一样：不取代、也不揉合你本机装好的各个代理，只用六个轻量工具把它们连起来，让不同厂商的模型各自独立运行、互相检查、分摊额度。

## 致谢

模型单价来自 [models.dev](https://models.dev)。用量页的统计方式参考了 [CC Switch](https://github.com/farion1231/cc-switch)。

[MIT 许可](LICENSE)
