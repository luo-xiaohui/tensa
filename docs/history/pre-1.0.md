# Pre-1.0 Beta Development History (`v0.1.0` → `v7.25.0`)

> This archive preserves the pre-open-source beta evolution of **Tensa** (formerly `agy-subagents`).
> Public releases start cleanly at **`v1.0.0`** (`RELEASE_EPOCH = 1`). The internal SQLite schema version (`CURRENT_SCHEMA_VERSION = 8`) continues monotonically across the `7.25.x → 1.0.0` migration.

## v7.25.0 (2026-12-21)
使用 Node.js 24 原生重写 `mac-agent-host` 并合入核心守护进程，彻底消除外部 Python 依赖，补齐 L1/L2/L3 分层安装解耦、首跑体验引导、运行时排空重连/文件预算/流式缓存与 Gemini 桌面端高并发稳定性修复。

- **feat**: 原生安全底座与轻量 MCP 桥（`dist/peercred.node` 导出 `hostsysAbi=1`，本地回环 Streamable HTTP + HMAC 验身 + `dist/mac-agent-bridge.mjs`）。
- **feat**: 18 项宿主机工具 Node.js 24 全量内化并统一敏感路径黑名单与权限矩阵至 `src/shared/host-contract.mjs`。
- **feat**: 核心守护双轨控制器、条件常驻 LaunchAgent 与两阶段 KeepAlive 升级握手。
- **fix**: 后台残留进程回收与进程组身份校验、12h 会话过期恢复、全仓隐私清扫与安全加固。
- **improve**: L1/L2/L3 分层安装、`--doctor --strict`、单后端自动回退、只读试跑、Gemini MCP 三步就绪态、503 排空重连、文件扫描与编辑预算、流式渲染缓存及高并发输入/虚拟化列表修复。

## v7.24.0 (2026-12-20)
上线 Codex 切号自动感知与实时无副作用额度同步，根治多开并发解析失败以及驱动安全、三端 UI 一致性与文档隐私清扫问题。

## v7.23.0 (2026-12-20)
Swift 原生驱动支持纯后台图片粘贴与已授权目录连接/解绑，抽离独立共享桌面运行时 `DesktopRuntime`，将 `cua-driver` 降级为可选增强。

## v7.22.0 (2026-12-20)
Swift 原生驱动支持后台模型切换与可见侧栏多会话导航，补齐安全状态机与单层混合回退收口。

## v7.21.0 (2026-12-20)
Swift 原生驱动实现固定标识签名、原生后台启动、微秒级死锁保护与按操作路由。

## v7.20.0 (2026-12-20)
Gemini 桌面端启动与网络护栏全面可配置化，默认空值即直启 `/Applications/Gemini.app`。

## v7.19.0 (2026-12-20)
建立 `cua-driver` 特征契约适配层与 `verify:cua` 一键升级验证脚本，修复 `0.77.0` 兼容缺陷并补齐原生独立找窗与安全护栏。

## v7.18.0 (2026-12-20)
全链路稳定性大加固：根治 Gemini 断连误判与 Claude 握手超时，打通 Worktree 防误删与自动瘦身清理闭环。

## v7.17.0 (2026-12-20)
上线跨宿主主对话原生归因与嵌入式工作台、主代理全权管理 Worktree 闭环、macOS 原生可点击通知、四后端统一超时与环境隔离及跨会话用量洞察。

## v7.16.1 (2026-12-20)
精简网页标题与透明三点三角图标，修复点击历史会话后列表跳底问题，控制台侧栏升级为简洁时间流与紧凑底栏。

## v7.16.0 (2026-12-20)
上线双向结构化提问卡、上下文溢出交接与一键跨家族复核、MCP 结构化输出与背压保护。

## v7.15.0 (2026-12-19)
上线主动额度预警与冷却持久化、限额挂起跨号摘要续跑与到点提醒、MCP 运行中插话与只读 Diff 预检。

## v7.14.0 (2026-12-19)
多条队列/立即切入与限额冷却保护、实验性原生插话与 `agy` ACP 探测、Gemini 混合驱动与诊断清理中心上线，三大核心模块完成无环拆分。

## v7.13.0 (2026-12-13)
原生页恢复会话与设置双视图并新增独立工作台归属，统一四端主对话流轨迹与三宿主内置子代理观测，升级零子进程 `peercred` 凭证校验与 SQLite v8 索引。

## v7.12.0 (2026-12-12)
统一版本与构建指纹元数据，设置页可查看历史更新记录与前后端一致性提示。

## v7.11.0 (2026-12-12)
Gemini 桌面端交付结果核对任务标识与输出文件内容，减少非必要签名缺失提醒。

## v7.10.1 (2026-12-12)
Gemini 桌面端发送图片前再次确认附件芯片与上传状态，续聊保留已有草稿。

## v0.1.0 (2026-12-07)
初始原型发布：建立单实例 Sidecar 守护进程、`node:sqlite` 单写者存储、6 个 `subagent_*` MCP 编排原语及双端控制台底座。
