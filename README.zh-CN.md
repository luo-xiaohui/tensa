# Tensa

**本地优先的多后端外部子智能体编排底座**，支持 **Antigravity**、**Claude Code**、**OpenAI Codex** 与 **Claude Desktop**。

[English](README.md) · [更新日志](CHANGELOG.md) · [安全说明](SECURITY.md) · [贡献指南](CONTRIBUTING.md)

Tensa 基于 `node:sqlite` 运行单实例本地守护进程（`tensad`），通过 6 个精简 MCP 原语（Antigravity 插件内为 `tensa_core`，独立宿主中注册为 `tensa`）连接主智能体，并提供 Antigravity 原生嵌入式视图与独立离线网页工作台——让主智能体能够以提示词缓存复用与零轮询原生唤醒的方式，将编码实现、跨模型盲审、Git Worktree 隔离实验与并行调研委派给 **Claude Code**、**OpenAI Codex**、**Gemini 桌面端** 和 **Antigravity CLI**。

---

## 核心特性

- **六大精简 MCP 原语**（Antigravity 为 `tensa_core` / 独立宿主为 `tensa`）：`subagent_list`、`subagent_run`、`subagent_wait`、`subagent_fork`、`subagent_read`、`subagent_abort`；支持续接原地改权限、分叉溯源（`分叉自`）、运行中排队/插话，以及主代理闭环管理 Git Worktree（`worktree_apply` / `worktree_cleanup`）。
- **四大本地执行后端**：
  - **Claude Code（`claude`）**：OS Seatbelt + 故障封闭 `PreToolUse` 钩子守卫、1 小时原生提示词缓存、适配 Opus/Sonnet 5.6、支持 `resume` 原地切换权限与 `subagent_fork`。
  - **OpenAI Codex（`codex`）**：原生沙箱、多图输入（`--image`）、支持 `resume` 原地切换权限与 `subagent_fork`，以及切号自动感知与 5h/7d 实时额度同步。
  - **Gemini 桌面端（`gemini-desktop`）**：零 Python 内置 Node.js 24 MCP 主机（18 项宿主机工具 + 原生 `hostsysAbi=1`）、Swift 原生纯后台 AX 驱动（发消息、切模型、侧栏导航、后台贴图、目录挂解）、`cua-driver` 完全可选，以及冷启动死锁自愈。
  - **Antigravity CLI（`agy`）**：四档权限隔离与 ACP 能力自动探测。
- **Git Worktree 隔离工作流**：将并行或高风险改动隔离在 `~/Library/Application Support/Tensa/worktrees/<sessionId>/`（`agy` 后端单独位于 `~/.local/share/tensa/worktrees/<sessionId>/`，均支持 `head` 与 `snapshot` 基线），提供只读合并冲突预检，审阅后一键合入并清理。
- **版本化热更新与原子回滚**：提供 macOS 一键安装脚本 `install.sh`、双架构（`arm64` / `x64`）预编译发版包、单次读取 SHA-256 防篡改校验、不可变只读版本目录、五阶段原子事务切换及一键 `tensa rollback`。
- **结构化脱敏诊断包**：`tensa doctor --bundle` 使用纯 JS `ustar` 生成 `0600` 诊断包（tar 头零系统用户名/组名、结构化 NDJSON 与请求头/Cookie/PEM/路径全值脱敏、原子防覆写），排除数据库、提示词、源码与密钥盐值（日志仍可能包含脱敏后的普通报错信息，分享前请先检查）。

---

## 环境要求

- **macOS 14.0+**（`arm64` 或 `x64`）：支持完整守护进程、原生 Swift/C 辅助组件与 LaunchAgent 托管。
- **Node.js `>= 24.2.0`**（依赖内置 `node:sqlite` 与 `import.meta.main`）。
- 本机至少安装一个受支持的执行后端（`claude`、`codex`、`Gemini.app` 或 `agy`）。

> **非 macOS 平台**：桌面托管守护进程安装目前仅支持 macOS。**Linux** 支持纯 JS 构建（`npm run build:js`）、可移植测试（`npm run test:portable`）以及非 macOS CLI 命令（`tensa status`、`tensa doctor`、`tensa update-check`，其中更新检查会写入本地缓存）。**Windows** 目前为实验性支持。

---

## 快速开始（macOS）

### 1. 一键安装版本化发行版与 `tensa` CLI

```sh
curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
```

安装脚本会自动校验发布清单与 `checksums.sha256`、落盘冻结到 `~/.local/share/tensa/versions/<ver>`、原子更新 `~/.local/share/tensa/current`，并创建 `~/.local/bin/tensa` 软链。

若 `~/.local/bin` 尚未加入 `PATH`，将其添加到 `~/.zshrc`：

```sh
export PATH="$HOME/.local/bin:$PATH"
```

### 2. 注册宿主配置并启动本地守护进程

```sh
# 注册 Claude Code 与 OpenAI Codex 的 MCP 配置及 LaunchAgent
tensa install --claude --codex

# 或仅启动后台守护进程（配合独立网页工作台使用）
tensa install --service-only

# 可选：部署零 Python 内置 Gemini.app MCP 桥接并打印配置，
# 将输出的字段填入 Gemini.app 设置中的 Custom Local MCP
tensa install --gemini-host
```

### 3. 运行体检并打开工作台

```sh
tensa doctor
tensa open
```

---

## 系统架构

```mermaid
flowchart LR
  Hosts["宿主客户端：Antigravity / Claude Code / Codex / Claude Desktop"] -->|stdio MCP| Proxy["dist/mcp-server.mjs (tensa_core / tensa)"]
  Proxy -->|UDS + peercred.node| Daemon["tensad（单实例守护进程）"]
  Daemon --> DB["node:sqlite 单写者工作线程"]
  Daemon --> UI["原生 React 视图 & 离线网页工作台"]
  Daemon --> Claude["Claude Code CLI"]
  Daemon --> Codex["OpenAI Codex CLI"]
  Daemon --> Agy["Antigravity CLI"]
  Daemon --> Gemini["Gemini.app（Swift AX 驱动 + 内置 MCP 主机）"]
```

- **单实例守护进程（`tensad`）**：由 macOS `LaunchAgent`（`io.tensa.daemon`）按需拉起，通过 `0600` Unix Domain Socket 通信并借助内核对端凭证（`dist/peercred.node`）严格鉴权。
- **单写者 SQLite**：WAL 模式持久化于 `~/Library/Application Support/Tensa/state/state.db`，内置前向 Schema 版本硬拦截门禁，防止旧版本破坏高版本数据库。
- **非可信输出隔离**：经 MCP 返回的所有子代理输出、报错、状态行与 Diff 均包裹在逐次生成的随机密码学信封（`<<<SUBAGENT_OUTPUT_BEGIN:<hex>>>> ... <<<SUBAGENT_OUTPUT_END:<hex>>>>`）中。

---

## MCP 工具（Antigravity 为 `tensa_core` / 独立宿主为 `tensa`）

> 在 Antigravity 插件体系下服务名为 `tensa_core`；通过 `tensa install` 写入 Claude Code、OpenAI Codex 或 Claude Desktop 配置时，MCP 服务注册名为 `tensa`。

| 工具 | 用途 |
| :--- | :--- |
| `subagent_list` | 游标分页列出会话，支持中英文混合搜索、提示词缓存命中率、唤醒状态及可选后端实时探活（`probe: true`）。 |
| `subagent_run` | 启动新会话、续接已有 `sessionId`、运行中排队/插话（`enqueue` / `steer`），或通过 `worktree_apply` / `worktree_cleanup` 闭环管理 Git Worktree。 |
| `subagent_wait` | 等待一个或多个 `runIds`（`mode: "all" \| "any"`），在 Antigravity 下自动挂载单次聚合免轮询唤醒。 |
| `subagent_fork` | 从已完成的 `claude` 或 `codex` 会话热分叉出独立分支，复用提示词缓存前缀并展示「分叉自」溯源。 |
| `subagent_read` | 分页读取 `output`、`steps`、`tool`、`diff`（附只读合并冲突预检）或脱敏后的 `prompt`。 |
| `subagent_abort` | 幂等中止运行中任务并如实返回状态（`cancelling`、`interrupted` 或 `cancel_unconfirmed`）。 |

---

## `tensa` 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `tensa install [--claude] [--codex] [--claude-desktop] [--gemini-host] [--service-only] [--dry-run]` | 注册宿主 MCP 配置与 LaunchAgent（`--service-only` 与 `--claude`/`--codex`/`--claude-desktop` 互斥；`--dry-run` 只读零写入）。 |
| `tensa status [--json]` | 只读查看守护进程与 LaunchAgent 状态，不唤醒休眠服务。 |
| `tensa doctor [--strict] [--gemini-host] [--bundle [path]] [--json]` | 执行 L1/L2/L3 分层体检，或导出 `0600` 结构化脱敏诊断包（分享前请先检查）。 |
| `tensa update-check [--force] [--json]` | 检查 GitHub Releases 新版本（写入本地 24h 缓存与 ETag，`--force` 跳过 TTL）。 |
| `tensa upgrade [--version <ver\|latest> \| --from <tarball> --sha256 <hex>] [--force] [--dry-run]` | 无参数时执行本地重新注册；传入 `--version latest`（或指定版本 / `--from`）执行带 SHA-256 校验与健康检查自动回滚的事务升级。 |
| `tensa rollback [--to <ver>] [--restore-db-backup <db>] [--dry-run]` | 原子回滚到上一版本或指定已安装版本，附带 Schema 降级门禁。 |
| `tensa open` / `tensa settings` | 打开本地网页工作台或设置页。 |
| `tensa uninstall [--force]` | 安全卸载托管配置、LaunchAgent 与归属 Tensa 的 CLI 软链（绝不误删外部同名文件）。 |

---

## 从源码构建

```sh
git clone https://github.com/luo-xiaohui/tensa.git
cd tensa
npm ci
npm run build -- --require-gemini-native   # macOS 完整构建（JS + C/ObjC + Swift）
npm test                                   # 全量测试
npm run smoke:release                      # 真实打包并在隔离目录执行发版冒烟
```

Linux 平台（纯 JS 构建与可移植测试；Windows 目前为实验性支持）：

```sh
npm ci
npm run build:js
npm run test:portable
```

---

## 开源协议

[MIT](LICENSE)
