# Changelog

All notable public releases of **Tensa** are documented in this file.
Pre-open-source beta history (`v0.1.0` → `v7.25.0`) is archived in [docs/history/pre-1.0.md](docs/history/pre-1.0.md).

## [Unreleased]

## [1.5.1] - 2027-01-01

Claude Code is no longer reported as signed out when it is signed in, and a few places in the interface say more clearly what they mean.

### Added
- **The setup list asks whether Claude should be woken when the work is done.** It is optional and stays off until you click **Turn on**, because it adds two hooks to `~/.claude/settings.json`.

### Changed
- **One place to answer.** While a session waits for an answer, the question card is the only input. **Use the message box** brings the other one back, and a draft that is already there stays in view.
- The home page says where a new session will show up (**Workbench only**, **Shown in Claude**) instead of naming a host. Filters, the model picker and the usage page write Antigravity in full.

### Fixed
- **`tensa doctor` and the end of the installer no longer say that Claude Code is signed out when it is signed in.** The check ran without `USER`, which Claude Code needs to find its login and which macOS gives the real service.
- **When to notify** in the settings no longer squeezes its label. The choices are shorter and explained below the label, and no control can take more than about 60% of a row.

## [1.5.0] - 2027-01-01

A new Mac needs no Node any more: one command installs Tensa and a sample runs in one click. Tensa speaks English, every session has a menu, the archive has a list of its own, and the quota of Gemini Desktop is shown. Also fixes what several rounds of review by several agents turned up.

### Added
- **Bundled official Node.js 24.24.0 runtime.** `install.sh` downloads and verifies (SHA-256) an Apple-notarized Node.js 24.24.0 runtime (~28 MB) into `~/.local/share/tensa/runtime/bin/node`, so new users no longer need to pre-install Node.js and existing Node installations on the Mac are left untouched. Existing Tensa users keep their current Node runtime on upgrade.
- **First-run onboarding checklist and one-click read-only trial.** The workbench home page shows a compact setup checklist (up to 4 rows) with a one-click read-only trial task and a **Grant access** button for Gemini Accessibility that opens System Settings directly and rechecks when you return.
- **ChatGPT desktop app bundled Codex fallback.** Tensa detects the `codex` CLI bundled inside `ChatGPT.app` as a subagent backend when no standalone `codex` is installed.
- **Crash-resumable first install.** Rerunning `install.sh` after an interruption resumes without re-connecting skipped or uninstalled apps, checks writability before downloading, and cleans up temporary files on exit.
- **A menu on every session of the workbench**, behind the three dots that appear under the pointer or with a right click: pin, rename, fork, copy the working directory, archive and delete. Deleting takes a second click, cannot be undone, keeps the usage statistics and leaves your files and the history of each app alone. Sessions that run, wait in a queue or still have a worktree are not deleted.
- **Forking an Antigravity CLI session.** `subagent_fork` and the session menu now work for agy as well. The fork is copied through the ACP interface of agy, without a model call, and then runs under the same settings and sandbox as any other run. It keeps the permission of its parent, and it needs an agy whose ACP offers `session/fork` (seen in 1.6.7).
- **Archived sessions have a list of their own**, chosen under the filter button next to the search, with search, filters and **Restore**. Archiving can be undone for six seconds.
- **The panel in Claude and Codex also lists what runs in your other chats**, in a group of its own under **This chat**. Opening one keeps the panel on this chat.
- **Gemini Desktop shows its five-hour and weekly quota.** Before a new task or follow-up, or when you click **Refresh quota**, Tensa opens Gemini Settings if it is closed. Gemini comes forward for a moment, then the window stays in the background, where later checks read it without a change of focus. While you use the settings yourself they are left alone.
- **English and Simplified Chinese everywhere**: the workbench, the panels in Claude, Codex and Antigravity, the command line, the installer and notifications. Switch it under **Settings → Defaults → Language**; open pages change at once and keep unsaved input. New installs follow the system language. Installs that already exist stay in Chinese until the language is switched. The command line also obeys `TENSA_LANG`. Titles, prompts, replies, paths and commands are never translated.
- **The README exists in both languages** with screenshots of each.
- **The panel can be opened from the side panel of any Codex conversation**: **+ → More tools → Tensa**. It no longer takes scrolling back to its card. Restart Codex once after the update.
- **An optional button in Claude** above the message box brings the panel to the end of the conversation, also while Claude is working. With the permission rule from the README it takes no model request. The press itself leaves only the panel in view.

### Changed
- **Works without editing `PATH` or `~/.zshrc`.** The `tensa` launcher locates its own Node runtime, and copyable commands in the UI now use `~/.local/bin/tensa` (via `status.cliCommand`) when owned by Tensa or the shell-quoted entry path otherwise. First interactive installs also open the workbench automatically (controllable with `--open` / `--no-open`) and print a 3–5 line summary.
- **Managed-Node rollback guard.** Installations using the bundled Node runtime refuse rolling back to `<= 1.4.0` releases that predate the self-locating launcher.
- **The overview in Antigravity is down to the name, the status and the model.** The ring for the context and the stop button are in the session.
- **The settings fit into a 300 px panel.** The six sections are a small grid instead of a row that ran out of the panel, there is one way back, and the quota bars stand two by two.
- **The settings are lined up.** On every page text starts on one line, and states, buttons and folding arrows sit on the right. The boxes inside the Gemini card are plain rows now.
- **"Finished" stays in the side list** when all finished sessions are put away, with the switch for the history next to it.
- **Lists and sessions open faster.** The overview query takes 11 ms instead of 39 on a database with a few hundred sessions. The two interface bundles are about 107 KB smaller each.
- Icon buttons show their name at once in a light bubble above them. The details of a quota bar wait until the pointer has rested there for a second. Purple is gone. File names in tables no longer break in the middle.
- Chinese texts call subagents 子代理 throughout.
- Three quota bars stand in one row in a narrow panel. Only four take two rows.
- The panel starts in the chosen language instead of showing the language of the host for a moment.
- A panel without any session no longer shows a box for follow-ups.
- Command line: shorter help, errors that say what to run next, and `tensa wait` prints the status of every run when it times out. If it never got a status, it says so.

### Fixed
- **Claude in the desktop app can end its turn again.** Its conversations share one connection that does not say which of them is calling, so Tensa told Claude to wait although the hook would have woken it.
- **A follow-up that could not start**, for example because the backend was out of quota, now wakes Claude with the reason instead of leaving it waiting.
- **The panel refreshes quota readings every 10 minutes**, including Codex.
- **The quota of Gemini is read while Gemini works.** Both the timer and **Refresh quota** used to wait for the last task to end, which with long tasks left the figures an hour old.
- **Gemini recovers from a freeze without a launcher.** It used to ask for one in the settings. A launcher is optional everywhere, and Gemini is also found in `~/Applications`.
- **A full-screen Gemini, or one on another desktop, is found** while its settings window is open, also when it is busy with several tasks. Tasks failed with "the main window cannot be seen", and the self-check blamed the accessibility permission.
- **Local tools that are not available** no longer show a tick.
- **Archiving a session leaves it**, back to the home page or the list. An archived one says **Restore** in words.
- **Pictures given to Claude or Antigravity CLI** with `images` were dropped without a word. The task now names the files, and both open them.
- **The button in Claude opens the panel on this chat again, and faster.** The press was not recognised as coming from this chat, which cost most of a second and left only the list of all chats. Old quotas are asked for a few seconds later, when the panel is there.
- **The scroll bar of the panel in Claude and Codex** no longer covers the times and marks on the right.
- **Load more sessions** no longer shows in the panel when only put-away sessions are left. They are under **Show history**.
- **The history opens with its newest 60 sessions every time.** What was loaded beyond that is dropped when it is folded away or another list is shown.
- **"Finished" counts all finished sessions**, not only those loaded so far.
- **Settings changed in two windows** are merged. Only when both changed the same value does Tensa ask.
- **A lost reply** no longer creates a second fork or trial run after the page was reloaded, and a refused dispatch during a cooldown is no longer shown as unconfirmed.
- **A quota pause that the main agent already continued** in the same session no longer wakes it.
- **"Not all Gemini windows are visible" while the window was right there.** The small label that macOS shows when the pointer rests on a toolbar button is a window too, and Tensa took it for a broken one. It is now recognized. Should the list still be incomplete before anything was sent, Tensa tries once more.
- When Gemini may already hold a pasted picture that was not sent, the message says so.
- The banner that offers to fill in an unsent message is now kept per conversation.
- Storage cleanup states plainly that a forced cleanup of a worktree discards its unmerged changes.

## [1.4.0] - 2026-12-31

The panels in Claude and Codex can now do what the workbench does, a paused task goes on after an account switch, and finished subagents can wake Claude or remind Codex. Includes the fixes of a full review by several agents.

### Added
- **The panel in Claude and Codex does what the workbench does.** Switching the account, going on with the other Gemini model, answering a question, steering, handing over, applying changes, new tasks with templates and the usage page all work there. Settings can be read; changing them stays in the workbench. This goes through a channel of its own (`panel_action`) that the host is asked to keep from the model; it only reaches sessions of that host and cannot change permissions.
- **Codex hears about finished subagents while it works.** With `tensa hook install --codex` or the switch **工作中提醒 Codex** (off by default), a `PostToolUse` hook names the runs that are done, their status and how to fetch them. It never starts a turn, sends no results, stays silent in subagents and leaves other hooks alone. Codex asks once to trust it (`/hooks`).
- **What is left of every account** as a thin bar with the reset time, in the overview, the panels and on the home page. The bar takes the colour of the backend under the pointer, the label opens above it at once, and a click opens that backend in the settings.
- **The columns of the usage tables sort**, and the chart covers the whole range that was chosen.
- **Gemini tries once more by itself** when it could not read the window before anything was typed or sent.
- **Templates for giving out work.** The home page has a **模板** menu that saves the current backend, model, permission and an instruction, and fills them in again. `subagent_run` takes `template`, and `subagent_list` names the ones there are. **跨家审查** (`cross-review`) comes with Tensa: a read-only review by another model family than the main agent, with findings in a fixed form.
- **Verify commands and uncommitted changes in the new task form.** Commands to run after the task can be entered there. With an isolated worktree on a dirty repository the form asks whether to take the uncommitted changes along.
- **The first online install connects the apps it finds** and says at the end whether Claude and Codex are signed in, which apps to reopen and what to try first. Repeat installs, offline packages and CI behave as before.
- **Claude goes on by itself when its subagents are done.** With `tensa hook install --claude` or the switch **做完后自动叫醒 Claude**, Claude can end its turn after it gave out work. Runs that finish close together start one new turn: at once when all are done or one failed, and at most a minute after the first while others still run. Results that were already read, runs Claude cancelled itself and quota pauses that were retried wake nobody. `subagent_run`, `subagent_fork` and `subagent_wait` report `wakeArmed: true` when this applies.
- **A paused task goes on after an account switch.** The quota banner has a **去切号** button. For Codex, Claude and Antigravity CLI it opens CC Switch, for Gemini it brings the app to the front. It remembers this one task for two hours and continues it once the account has changed. Other paused tasks stay as they are. The new account must have quota left, except for Gemini, which does not tell. Gemini starts a new conversation, because the old one belongs to the old account. While a task waits like this, it does not wake the main conversation.
- **The remaining quota of Claude and Antigravity CLI** is shown like that of Codex, with a button to ask again. It comes from their own free commands (`claude -p "/usage"`, `agy usage`), after each run and every 15 minutes while somebody looks.
- **Neon and Helium have separate quotas.** Gemini Desktop limits each model on its own, but Tensa paused the whole backend. Now only the limited model is paused, Helium can still be used, and the banner offers **换 Helium 继续** in the same conversation.

### Changed
- **One quiet look for all pages.** A turning ring, a tick and an exclamation mark replace the coloured labels, selections are grey, and a used up quota is one line instead of two boxes.
- Archiving is called the same everywhere and asks for a second click. The panels no longer offer it; the workbench does.
- A lost connection shows once, in the top bar, and no longer pushes the list down. The title of a Codex thought is small text instead of a headline.

### Fixed
- **Switching the host conversation** left the panel on a session of the previous one and carried an unfinished task over. Drafts are now kept per conversation.
- **A task could be given out twice** because a refresh of the templates during the request hid that it had been accepted.
- **Two Gemini models in cooldown**: a success of one also cleared the other, and an estimated reset could replace an exact one.
- **An upgrade that failed half way** could get stuck or leave a hook that 1.3.4 cannot remove. Waking Claude is now part of the same transaction.
- A Gemini retry that ran out of time was reported as cancelled and lost the real reason.
- The read-only settings in a panel could crash on an old quota reading. A failed save now shows next to the button.
- **Gemini did the work but never delivered it.** The reminder now names the tools that can open the brief and hand in the result. A request to run on its remote computer is shown as such; tasks never need it.
- **The quota of Codex stayed old** because the check gave up after eight seconds. It now has twenty, and older figures say how old they are.
- **A busy task was called silent for minutes** in the workbench. The service is asked before anything says so.
- **A busy Mac no longer looks signed out.** When `claude`, `codex` or `agy --version` did not answer within four seconds, the settings page called the backend unavailable and asked to sign in. It now keeps the last answer and says the Mac is busy. The session list says it is still loading instead of being empty.
- With more than three finished runs, the hint on the next message listed three and marked all of them as told. It now marks only what it lists.
- Results returned by `subagent_run` with `waitMs` no longer cause a hint.
- The error for a protected Gemini Desktop directory no longer suggests a worktree, which that backend does not support.
- `~/.claude/settings.json` may be a symlink.

## [1.3.4] - 2026-12-30

Makes the work of parallel Gemini Desktop tasks visible, lets memory-isolated runs see their pictures, and fixes 33 smaller defects found by a module-by-module review.

### Added
- **Steps of every parallel Gemini Desktop task**: Gemini draws only the conversation that is open, so background tasks showed no steps. The new setting **轮流查看并行任务的过程** (off by default) visits each running conversation in turn, every 10 to 600 seconds, and brings its list of steps into the timeline. It waits while a task is being dispatched, a question is open or the user is in Gemini, never queues for the interface lock, and returns to the conversation that was open before.
- Each accepted `subagent_progress` message appears in the timeline on its own, straight from the built-in host, instead of only the last one left in `progress.json`.

### Changed
- While Gemini works without a visible step, the status line says so and names the last reported step (`Gemini 仍在运行 · 2 分钟前：…`) instead of repeating a generic text.

### Fixed
- **Typing while a Gemini Desktop task is being sent**: when the user started to type just after the new chat had opened, the task failed after about a second with `input-busy`, although it said that it had waited several times. The switch to Task mode counted as a change that cannot be repeated. It now waits up to about a minute like any other send, also after a folder menu that the user closed by accident, and the message says what happened. While it waits, it goes on as soon as the user pauses for a second instead of looking at fixed times.
- **Interface details**: row highlights in all but the last round had their rounded corners cut off, the first entry stuck to the heading of the unfolded beta history, the range switch on the usage page jumped sideways with every click, and the thick blue keyboard focus frame is now a thin grey one.
- Late progress no longer replaces the status of a task that is being stopped.
- **33 smaller defects from a module-by-module review**, among them: `tensa uninstall` claimed success when nothing was installed and could not clean up a damaged installation; credentials late on a very long line could stay readable while a reply streamed; a quoted cookie value was not hidden; a usage limit or sign-in error was reported as refused tools; a missing worktree with unmerged commits could not be closed (its branch is now kept); a finished task kept counting as running until the next refresh; removed or damaged settings were not restored.
- **Memory-isolated Gemini Desktop runs with pictures**: `isolateMemory: true` switched off every picture route except clipboard paste, and every such run failed with `composer-cleanup-required` (`paste-unconfirmed`). Isolated runs now use the same private temporary copies as other runs, limited to the named pictures, and still connect no folder. The task brief names the copies as the only exception to host-only file access. `deploy:local` now checks an isolated picture task as a fifth live task.

## [1.3.3] - 2026-12-30

A workflow reliability and UX refinement release: preserves conversation ownership and parent wakeups across retry/reopen flows, adds lock-free backoff for Gemini Desktop `input-busy` pauses and a 30-second quota-switch wakeup grace window, polishes Overview, steer-pill, retry-button, and settings layouts, and hardens KeepAlive upgrades.

### Added
- **Lock-free Gemini Desktop `input-busy` backoff**: Shortened in-lock Swift input pause checks to 1.2s with explicit pre-send safety evidence (`inputBusyRetrySafe`) and added an outer lock-free backoff loop (`2/4/6/8/10s` × up to 8 retries / 75s budget) across new tasks, replies, and image follow-ups with live progress status, immediate abort support, and strict fail-closed side-effect checks.
- **30-second quota wakeup grace & seamless resume handoff**: Pure quota-paused batches (`paused_quota` / `quota-exceeded` / `backend-quota-cooldown` with no non-quota hard errors) now wait 30 seconds before waking the parent conversation while still surfacing immediately in UI and queries. Switching accounts and clicking Continue within 30 seconds hands the batch over in place without wasting a coordinator turn, then wakes the parent once the resumed run finishes; UI banners and agent rules/skills clarify this behavior.

### Changed
- **Clearer recovery labels, unified Overview header toggle, expandable steer pills, and settings footer order**: Renamed recovery buttons to **编辑后重试 / 改配置重开 / 提权并重开** with tooltips; consolidated Overview expand/collapse into the top-right header beside the broom icon; upgraded mid-run steer pills to **插入发送中 / 插入已送达 / 插入已排队 / 插入已拒绝 / 插入待核实** with click-to-expand multiline text (preserving drag-to-copy selection); moved **每日自动检查更新** above the version footer row in Settings and removed the redundant `立即生效` badge.

### Fixed
- **Preserved ownership & parent wakeup on fresh retries and prefilled reruns**: Added server-verified `sourceIntent: "inherit"` so Turn-1 pre-send retries, cross-model/cross-backend fresh dispatches, and prefilled/elevated reruns retain `conversationId`, `role`/`title`, memory isolation, and parent wakeup without tripping quota dedup locks; Turn-1 verified `not-sent` retries skip redundant handoff summaries; native and Web dialogs share consistent original/current/detached association and wakeup capability gating.
- **KeepAlive upgrade drain race & clean `service-busy` rollback**: Replaced SQLite's 100ms `busy_timeout` wait in `drainOwner` with 5ms polling and fast epoch-change detection, and ensured pre-transition `service-busy` refusals commit rollback cleanly without leaving a stuck `transaction.json`.

## [1.3.2] - 2026-12-30

A hotfix release restoring Gemini Desktop new-task dispatch after a server-side UI copy update.

### Fixed
- **Gemini Desktop Task-mode detection with unified composer placeholder**: Gemini Desktop (`1.159.5.1849`) began keeping the `"Ask Gemini"` composer placeholder even when Task mode (`chat-input-mode-assign`) is selected, causing new tasks to time out with `tree-incomplete` or fail with `composer-wrong-mode`. The native Swift driver now treats a uniquely selected `chat-input-mode-assign` toggle (with `chat-input-mode-ask` unselected) as authoritative Task-mode proof across `prepareNewTask`, `resolveComposer`, `newTaskGate`, `send`, `pasteImage`, and rollback checks while remaining fail-closed whenever Chat mode is selected or toggle state conflicts.

## [1.3.1] - 2026-12-29

A UX and reliability polish release: simplifies Gemini Desktop local tools setup with zero-step legacy bridge continuity and safe pure-AX connector prefill, redesigns session handoff into a calm modal dialog while silencing auto-compact banners, tightens left-aligned action bars across the UI, and hardens Gemini Customize-page recovery, background conversation switching, and wait continuity.

### Added
- **Gemini Desktop local tools zero-step legacy continuity & safe AX prefill assistant**: Upgrading users with an official legacy bridge inherit continuity automatically without reconfiguring. Fresh setups get a one-click pure-AX **打开 Gemini 并预填** assistant (zero clipboard, zero synthetic keystrokes) that navigates `Customize → Connectors → + Custom` (handling cold-start `Discover`, remembered `Connectors`, and connector details pages), fills Name, Description, and Command via native field-editor `AXSelectedText` insertion so `Next` enables reliably, and hands off all permission toggles, `Connect`, and `Always allow` confirmations to the user, backed by sanitized stage diagnostics in `daemon.log` and a collapsible 3-step manual fallback card.
- **Session continuation visibility on `subagent_wait`**: When a session has already moved to a newer turn (for example after switching accounts and clicking Continue in the UI), `subagent_wait` includes `supersededBy: { runId, status, turn }` so coordinating agents detect manual resumes immediately while preserving secondary wakeup notifications.

### Changed
- **Calm modal session handoff & reduced context banner noise**: Replaced inline `36vh` nested-scroll handoff panels across workspace, context, and quota flows with a unified centered modal dialog (`.asub-handoff-dialog`). Shared-workspace sessions hide unavailable worktree inheritance radios and empty stats, and routine notes fold into a collapsible summary. Sessions with auto-compaction enabled no longer show a noisy yellow banner at 80%+ context (keeping the manual **带摘要开新会话** entry in the context popover).
- **Consistent left-aligned action bars & busy Space indicator**: Replaced stretched `space-between` / auto-margin button rows across settings, diagnostics, Codex history actions, sidebar footer, isolated-slot confirmations, read-only bars, and update notices with compact left-aligned groups. The health card's Gemini Space control now indicates active tasks (`普通桌面 · 任务中`), explains why it is locked on hover, and auto-refreshes once idle.

### Fixed
- **Dispatching Gemini tasks from Customize / Connectors pages**: Added fail-closed `isSafeCustomizePage` guards and full-tree recovery scans so new tasks and conversation switches can safely leave clean `Customize`, `Connectors`, or connector details pages via `New chat` instead of failing with `composer-not-mounted` or `tree-incomplete`, while still blocking when `+ Custom` dialogs, drafts, or approvals are present.
- **Background Space conversation-switch resilience**: Added one strictly fail-closed retry (up to 5.5s total polling) in `focusConversation()` when a single background `AXPress` is dropped and the window remains verified on the original selection with no draft or dialog, curbing intermittent `selection-unconfirmed` failures.
- **Deterministic test timing**: Stabilized `tests/wave-u2-shell-nav.test.mjs` against 1ms clock-tick flakes on Intel x64 CI.

## [1.3.0] - 2026-12-29

A major architectural simplification and reliability release: completely removes external `cua-driver` runtime support to converge Gemini Desktop on the built-in macOS Swift Native single-driver stack, adds 4-client memory isolation (`isolateMemory`), hardens offscreen long-history sidebar patrol, and fixes false folder-authorization and verification-card warnings.

### Added
- **4-client memory isolation (`isolateMemory`)**: Added session-frozen memory isolation across Claude Code, OpenAI Codex, Antigravity CLI, and Gemini Desktop, with automatic symlink-safe `auto-path` upgrades for blind-review and isolated build directories (supporting Unicode path segments), fork inheritance, hard CLI memory controls, enforced `mac-agent-host` `PathGuard` filesystem boundaries for Gemini Desktop, and fail-closed compatibility checks against older daemon versions.

### Changed
- **Native single-driver convergence for Gemini Desktop**: Removed all external `cua-driver` runtime modules, Hybrid/Proxy wrappers, compatibility scripts, and UI driver selectors (~11,400 lines removed), extracting clean shared desktop modules (`desktop-async`, `desktop-preflight`, `ax-parsers`, `desktop-recovery`). Existing settings with `desktopDriver: "auto"` or `"cua"` migrate losslessly to `"native"`, and `install-policy` no longer forces the L3 native helper unless `--gemini-host` or resident `builtin` host mode is explicitly enabled.
- **Hardened offscreen long-history patrol**: Improved background sidebar scrolling and row lookup with `onlyWhenBackground` guards, foreground rechecks before every scroll and scroll-restore step, bounded passive observation and cooldowns, and clear distinction between safe deferrals and real navigation failures (`navigation-row-unavailable` / `selection-unconfirmed`).

### Fixed
- **False folder-authorization prompts on early prepare failures**: Early Gemini Desktop `prepare` refusals now leave folder authorization status as `unchecked` instead of defaulting to `not-authorized`, preventing spurious authorization cards in the UI while preserving `before-send` delivery evidence.
- **False warnings on planned/running verification cards**: Verification cards in `planned` or `running` states no longer render a yellow `无法确认验证记录` warning or a premature `查看输出` button, and card headers unify consistently on the latest summary.
- **Edge-case identity, cancellation, and upgrade guards**: Bound cancellation double-confirm checks to process and window identity with a synchronous PID recheck immediately before `SIGKILL`; handled Unicode line separators (`U+2028`/`U+2029`) and untitled sidebar rows without allowing untitled rows into fallback conversation binding; attached uniform `phase: "before-send", submitted: false` evidence across pre-send refusals; aligned `windowTimedOut` diagnostics; and preserved L3 resident-build requirements across legacy `--gemini-host` upgrades.

## [1.2.0] - 2026-12-28

A major workflow, reliability, and UX upgrade: unified composer backend/model switching, independent verification with macOS Seatbelt sandboxing, cross-backend handoff packages, Codex history anti-pollution, Gemini Desktop zero-foreground temp image viewing and independent Space isolation, unified Antigravity/Web shell, and one-command onboarding.

### Added
- **Unified bottom composer backend/model/effort switcher**: Switch models in-place (`codex` / `claude`) or seamlessly hand off to another backend with structured context directly from the session composer; permission, context, and speed popovers now anchor directly above their trigger buttons via shared `fitMenu()` with viewport collision guards, and the wake-parent toggle is compacted into a 30×30 bell icon next to the send button.
- **Independent verification & real-run evidence (`verifyCommands`)**: Run post-task verification commands inside a macOS Seatbelt read-only/workspace sandbox with structured pass/fail evidence attached to runs and rendered in the UI.
- **Cross-backend handoff packages & snapshot-derived worktrees**: Build structured handoff packages across backends and create immutable snapshot-derived Git worktrees (`worktreeBase: "snapshot"`), plus cross-review worktree visibility, anti-anchoring prompts, and read-only review guards.
- **Gemini Desktop dual-mode clarity, zero-foreground temp image view & Space isolation**: Clearly separate **后台中转模式（默认）** from **直连文件夹模式（可选）**, add zero-foreground temporary image viewing for quiet mode, and add one-click **移到独立空间 / 召回桌面** cross-Space isolation/recall on macOS (available in both Settings and the Gemini Desktop health card).
- **Codex history anti-pollution & vision**: Added `platforms.codex.historyMode` (default `section` grouping Tensa runs under a `Tensa` section via Codex `app-server`, plus `archive`, `ephemeral`, and `normal`, with one-click historical organization RPCs) and Codex image inspection support.
- **Context compaction telemetry & cross-host CLI workflow**: Added dual-track context window source and compaction telemetry; added `tensa wait <runId...> --watch --json`, optional Claude Code completion hooks (`tensa hook install/uninstall --claude`), `tensa install --auto` one-command onboarding, unified executable discovery, and Windows release forward-compatibility in manifest/CLI contracts.
- Outbound HTTPS requests from `tensa upgrade`, `tensa update-check`, background update checks, and model price refreshes now honor `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, and macOS system HTTP/HTTPS proxy settings (`scutil --proxy`) without sending loopback health checks through a proxy. Unsupported proxy schemes (such as SOCKS5 or PAC) and network failures report structured, redacted diagnostics instead of a bare `fetch failed`.
- Gemini Desktop failure records now persist structured, privacy-safe evidence (`attachmentCount`, `baselineAttachments`, `readComplete`, `stillUploading`, and `folderForegroundMs`) so paste failures clearly distinguish "never appeared", "incomplete read", and "still uploading", and folder-connected runs record measured foreground exposure time without storing filenames or prompt text.

### Changed
- **Unified Antigravity & Web workbench shell**: Removed the duplicate 58px top bar and repeated brand header in Antigravity full-page mode so Antigravity `/subagents` and the standalone Web workbench share one consistent single-sidebar layout; aligned 2×2 backend health cards to equal height, aligned Codex `5 小时` / `7 天` quota bars with a 4-column `subgrid`, unified Antigravity CLI accent color with Gemini green, and polished context/usage/terminology details across surfaces.
- `tensa doctor` recent outcome statistics now count `composer-unverified`, `window-thumbnail`, and `gemini-window-not-found` as program faults (while keeping user-action/retry advice unchanged and keeping confirmed user drafts under user causes), exclude legitimate refusals (such as invalid images, guardrail blocks, and worker-reported refusals) under a separate **正确拒绝** count, surface supplemental reliability alerts (manual isolation releases, unconfirmed stops, and completed sessions without a bound conversation ID), and list deployment acceptance runs separately from daily tasks.

### Fixed
- Hardened CLI drain handling, session guards, wake-transfer delivery, usage freshness, macOS focus restoration, and GitHub Actions Node 24 workflows.
- Hardened config diagnostics, secret redaction, updater rollback, and HTTP client handling: malformed TOML/JSON config errors now report sanitized line/column diagnostics without echoing neighboring file lines; URL userinfo (including username-only tokens), signed query parameters, and short Basic credentials are redacted consistently across shared redaction and `doctor --bundle`; same-version rollbacks avoid ESM import cache collisions; concurrent update checks coalesce with manual priority and unexpected `304` responses no longer poison update or pricing caches; UI pricing refresh timeout matches the daemon window; non-2xx health responses cancel/cap bodies; and non-`identity` `Content-Encoding` responses are explicitly rejected.
- Hardened Gemini Desktop rollback recovery, conversation identity binding, and cancellation guards: early-stop rollbacks on `New chat` now detour through an inactive sidebar conversation before clicking **New chat** so Gemini Desktop allocates a fresh conversation instead of reusing a rolled-back view-model; post-send identity binding uses Swift `sendIdentityProof` (checking window title, sidebar row title, and headings for foreign markers), persists negative proofs into `foreignIds`, disables unmarked fallback during post-abort probes, and tracks per-window rollback protection across transient window loss; `stopDecision` rejects pending/awaiting approvals on complete trees too; `confirmFocusGate` rejects mixed-session headings; historical attachment filtering preserves incomplete-snapshot protection; and `textWritten` without verified rollback suppresses unsafe auto-retry.
- Gemini Desktop now safely retries once (max 2 presses total) when clicking **New chat** returns an accessibility press failure, after observing briefly for a delayed switch and verifying a fresh, clean composer with no user draft, attachment, selection drift, or newly appeared folder.
- Gemini Desktop now waits briefly when the **New chat** page momentarily still shows a Stop button before concluding it is busy, and unions final pre-Send sidebar IDs so a preceding conversation appearing during the wait cannot be bound to the new task.
- Staged image verification errors no longer include the relative filename in persisted dispatch error text.
- Hardened Gemini Desktop against common UI faults covered by the 12-scenario fault-injection suite: zero-width whitespace cleanup with attachment/approval rechecks, cross-window approval dialog detection (bounded per-window budget, skipping `open-panel`, preserving `textWritten` on post-write interruption), excluding sent history attachments (`inHistory`) from pre-send attachment guards, filtering Tooltip windows without aborting cold-start polling, window-scoped leftover folder recovery even for text-only follow-up tasks, and preventing unsafe auto-retry (`retrySafe: false`) on protected or unconfirmed folder/menu states.
- Gemini Desktop early-stop cancellation now safely recognizes and clears this exact Turn-1 run's restored prompt both when Gemini rolls back to `New chat` and when Gemini settles on the rolled-back 0-heading `Assign a task` conversation (without ever touching user-edited drafts or Turn 2+ resume prompts, and preserving run-specific cancellation metadata across retries), and safely binds reused rolled-back conversation IDs via exact window-title + leading-marker `AXHeading` verification.
- Stopped/interrupted runs now emit and resolve a terminal `已停止` status line (also normalizing historical `正在中止运行…` entries in DB reads, live store updates, and overview tooltips), and Gemini Desktop `submission-unknown` / unconfirmed-delivery alerts now present clear step-by-step instructions naming Gemini Desktop without duplicating the headline or raw notice text (and explicitly noting that residual composer text alone does not prove non-delivery).
- Gemini Desktop `send-unknown` recovery now decouples confirmed delivery from conversation ID binding (`identityPending`) and verifies submission in real time across three signals—cryptographically run-token-authenticated `mac-agent-host` events (strictly isolating shared-workspace `telemetry` and same-run image follow-up rounds by `delivery_revision` + `nonce_verified`), outbox `DONE.json` / inline receipts, and read-only AX heading/sidebar snapshots (`verifyPaneSubmission`)—within a bounded, cancellable 45s live-verification + 135s late-delivery window (180s max). Confirmed runs enter normal delivery so the main agent receives results reliably while conversation IDs rebind asynchronously behind conditional SQLite guards; runs that remain unconfirmed after 180s reconcile receipts one final time and immediately revoke/drain `mac-agent-host` credentials instead of leaving 30-minute ghost leases.

## [1.1.1] - 2026-12-25

A faster and slimmer panel inside Claude and Codex with queued follow-ups, and stopping, switching accounts and connecting folders that can be relied on.

### Changed
- The worktree page of a session that Claude, Codex or Antigravity started is now called **改动** and is there to look at: the main agent checks and merges the changes. It says whether they are waiting, in conflict or merged, by whom, when and in which commit. Applying, merging or discarding by hand is behind **手动处理**. Merged changes can still be viewed after the worktree is gone. Sessions started in the workbench keep the old page.
- A session opened in the panel inside Claude and Codex has one slim header instead of two bars. It is the row from the list, so opening a session looks like the row moving to the top. Diagnostics, fork, changes and the panel buttons are in its **⋯** menu.
- The list in the panel inside Claude and Codex starts higher: one slim line with **本对话** and **全部**, a search icon and a **⋯** menu replaces two framed switches, two buttons and the search field. The list uses the full width.
- The settings summary in the panel inside Claude and Codex fits on one screen: one list with two lines per backend instead of four cards, the same colours and Chinese effort names as everywhere else, and one place for the other ways to open the settings. The release notes no longer break version numbers and labels over two lines.
- The tool that starts subagents is titled **派发或合并子智能体**, because merging a worktree goes through it too.
- The panel inside Claude is called **Tensa** and has the logo, instead of a letter and “Tensa 工作台 会话与设置”.
- The switch for cleared sessions reads **收起** and **显示历史** and no longer looks pressed. The broom is only there when it has something to clear.

### Added
- Follow-ups can be queued from the panel inside Claude and Codex while a task is running, as in the workbench. They are listed above the input, can be taken back for editing or dropped, and start when the current turn ends. The main agent can take one back too, with `operation: "enqueue_cancel"`. Stopping from the panel pauses what is queued, as in the workbench, until you press **继续**.
- Switching accounts in Gemini Desktop ends the quota pause of the old account by itself, as it already does for Codex. The pause comes back if you switch back before it is over. Tensa only reads which of Gemini's account slots is active, never names or tokens.
- The panel inside Claude and Codex has a broom on **需处理** too. It clears those sessions from the list like the one on the finished group, and a new run asks for attention again. The broom of the finished group no longer hides sessions that need attention.

### Fixed
- Stopping a session really stops it: a follow-up that was still on its way no longer starts afterwards, and the queue is paused in the same write that ends the task, so a restart cannot lose the pause. When a host still runs an older Tensa and the queue cannot be paused, the panel says so.
- A follow-up whose receipt got lost is not sent a second time when you send the same text again.
- Taking back or resuming a queued follow-up from the panel leaves it alone if it was edited elsewhere in the meantime. Taking one back returns exactly what you typed, not a copy with secrets blacked out.
- A follow-up queued from the panel or the workbench runs with the permission shown when you sent it, even if another task changes that of the session before it starts.
- When Tensa cannot see the full path in Gemini's folder window, it asks you to pick the folder instead of claiming that the right one is selected. A folder left behind by a failed task is only taken off in the same window. Quitting Gemini ends a waiting authorization at once.
- After switching accounts in Gemini, the first task without a named backend already goes by the new account.
- The panel in Claude no longer flashes sessions of other conversations while it opens. ⌘K and / open its search, and settings can be reached from an open session.
- The changes page says when you changed the same files yourself, instead of telling you to wait for the main agent.
- **静默** next to a running session counts from the last thing the task did. In the panel inside Claude and Codex it counted from the start of the task, so busy tasks looked stuck, and opening a session hid the label for two minutes. The built-in subagents of Antigravity had it too: Tensa went by a summary that only changes when a step ends, and also listed them as finished after five minutes. It now looks at when their conversation last wrote something.
- Lists of sessions no longer wait for Antigravity CLI. Every list also asked `agy models` for the model names, which takes about eight seconds with 1.6.4, and was held up until Tensa gave up after four. That happened about once a minute, in the panel and in the workbench. Lists now use the names that are known and the command finishes behind them, so the models of Antigravity CLI are up to date again too.
- The panel inside Claude and Codex opens faster. It no longer waits while Tensa checks the backends, which could take seconds, and gets its first list in one round trip through the host instead of two or three. It also reads that list when the host has not shown the panel yet, and no longer asks for it twice. Claude does not tell which conversation the panel belongs to, so there the panel picks its rows from the newest sessions.
- Opening the workbench from the app icon no longer waits a fifth of a second for a service that is already running, and the panel for Claude and Codex is a sixth smaller. The daemon log notes how long each panel took to get ready (`panel_ready`).
- Connecting a folder keeps Gemini in front for about a third of a second instead of one to one and a half. Every new task connects its folder through a menu, and Stage Manager moves the app of an open menu forward. Your window now comes back while the menu is still open.
- Gemini asks before it changes files in a folder it cannot back up, for example a home folder with more than 100,000 files. Such a task now shows that it waits for you. It used to look as if it were still running.
- The pulse around the dot of a running session is no longer cut off on the left in the session list.
- On a busy Mac the check of the accessibility permission could run out of time and show as failed (`SIGKILL`). For the next seconds tasks also fell back to the other driver, which cannot connect folders, so Gemini read files through MCP. The check now has five seconds, and running out of time no longer counts as a missing permission.
- After an upgrade, the panel inside Claude and Codex is replaced by the new one. Hosts kept showing the old panel until they were restarted.
- Authorizing a folder works when Gemini does not show its request dialog. Tensa then opens Gemini's own folder window with the folder already selected where possible, and you confirm it there. The dialog is tried again after half an hour, a restart of Gemini or a change of account.
- A stray space in Gemini's input box no longer makes every following task fail. It can land there when a menu opens while the user is typing in another app. Tensa removes blanks only.
- A click anywhere closes a menu that Tensa has just opened in Gemini, which used to fail the task (`menu-unexpected`). Tensa now waits for a short pause in typing and clicking before it opens the folder or paste menu, and opens it again, up to three times, if it closed before anything was picked.
- Pasting images no longer leaves Gemini in front of your work. With Stage Manager on, macOS moves the whole app forward for the paste menu. Tensa now puts your window back as soon as the menu closes, about a quarter of a second later, and leaves the order alone if you are using Gemini yourself.
- A folder that Tensa connected for a task it could not send is taken off by the next task if the first attempt failed.
- The header of an archived session names the app it came from instead of always saying Antigravity.
- When the screen is locked and Gemini has no usable window, the failure says so.

## [1.1.0] - 2026-12-23

A home page to start work from, rebuilt settings and usage, and Gemini Desktop that works in your folders with its own file tools.

**Before you roll back to 1.0.0:** if your Claude or Codex configuration file is a symbolic link, put a regular file there first. 1.0.0 refuses to write through links.

### Added
- Gemini Desktop can open the workspace with its own file tools through a folder the user already authorized. Images are viewed in place, and screenshots made during a task no longer need an extra round. Settings offer the workspace folder (default), the whole home folder, or strict mode. Read-only tasks keep using the host unless enabled, and then report workspace changes.
- One click in Settings, or in a task that had no folder access, asks Gemini to authorize a folder. Gemini shows its own dialog and the user answers it there. Tensa never clicks it.
- Failed runs say what happened, whether the message reached Gemini, and what to do next, in the workbench and in MCP wait results (`failure`). Whether it was sent comes from recorded receipts only. `tensa doctor` lists the outcomes of the last 7 days and counts limits, sign-in and the user's own drafts apart from faults.
- When a new Gemini version is running, Tensa looks at its window once, before the next task or when the workbench opens, and warns if the input box, the model button or the new-chat button is no longer recognized. The look only reads and uses no quota. Settings and `tensa doctor` also list what has really worked on that version, because sending and pasting cannot be checked by looking.

### Changed
- Confirmations in Settings, such as a started quota refresh or a copied path, float over the page and leave after four seconds. Warnings and errors stay.
- The app icon is white and sits on the standard macOS grid, so it is as large as its neighbors in the Dock.
- The model menu on the home page opens downward, and Antigravity no longer shows two scrollbars beside the session list.
- The usage charts use the same backend colors as the dots elsewhere, the status cards take on their backend's color on hover, and the service dot in the sidebar is gray unless something is wrong.
- Hydrogen and Hydrogen High are no longer offered for Gemini Desktop, because Gemini removed them. Choosing one always failed.
- The usage page leads with tokens and cost. It shows how many tokens were cache hits, new input, cache writes and output, and lists models, backends, sessions and prices. Completion rate moved to the details.
- Backends that report no cost now get an estimate from the public API price of each model. Prices ship with Tensa and are refreshed from models.dev once a day while the usage page is open; this can be turned off there. A cost reported by the backend itself is always kept.
- Settings look like the home page and open one topic at a time. The logo leads back to the home page, checking for unsaved changes first. Descriptions say what a switch does instead of how it is built.
- Gemini settings: folder access and authorization share one row, and rarely needed switches moved under **Advanced**. Stored settings are unchanged.
- The workbench opens on a home page where work starts: describe the task and pick the host it belongs to, the backend and model, the reasoning effort, the folder and the permission right there. Sessions waiting for you are listed below. The sidebar stays in view with new task, search, filters and sessions grouped by day, in the browser and in Antigravity. The dialog remains for prepared drafts such as recovery and cross review.
- The panel inside Claude and Codex opens on the session list, and a back arrow leads from a session to it. Reloading a browser page keeps the open session.
- The panel inside Claude and Codex is easier to read: each row shows the model and when the work ended, the broom sits on the finished group, and the line under the input stays one line in a narrow panel.

### Fixed
- **This conversation / All** works in Claude Desktop, which does not tell Tensa which conversation is calling. Tensa finds it by matching the call with Claude's local conversation records. If the match is not certain, the session is only listed under All. Sessions started before this version stay under All.
- Pasting several pictures no longer fails at random. While the pointer rested on a picture, Gemini showed a button to remove it, which was counted as one more picture.
- Replies and follow-up pictures wait up to two minutes for Gemini to finish its previous answer. They used to give up at the first look, because opening the conversation counted as a change. Waiting only reads the sidebar, and nothing is sent while Gemini waits for the user's approval.
- The workbench header no longer cuts off the session title in narrow panels.
- A folder left connected in a finished Gemini conversation no longer blocks new tasks, follow-ups or stopping.
- Pasted images that take several seconds to upload are detected.
- Cancelling a Gemini task before its first output no longer leaves the prompt in the composer, which blocked every later task.
- Older Gemini conversations below the visible part of the sidebar can be resumed, inspected and stopped again.
- Failed Gemini dispatches record the cause, the image that failed and the folder decision.
- Gemini asking the user to confirm something with the word "continue" is treated as a question. It used to be answered automatically as if the step limit had been reached.
- The optional `cua-driver` route checks the composer right before Send for plain text too, so a draft typed at the last moment is not sent.
- Stopping a task clears the prompt that Gemini puts back only if it is still exactly the text Tensa sent. Words the user added are kept.
- Stopping a task that is waiting for pictures also stops Gemini.
- After a restart, a reply that was still waiting for Gemini no longer stops the previous answer, and a task that never started no longer holds a slot.
- Time spent waiting for Gemini does not count towards the idle timeout.
- Tasks that connect a folder find the Gemini window again after it was reopened.
- The choice which folders Gemini may open survives a rollback to 1.0.0, which drops settings it does not know.
- A message whose delivery stays uncertain no longer blocks later changes of the Gemini connector settings.
- Gemini tasks work while Gemini's sidebar is put away. Tensa opens it, because conversations can only be told apart there. The check after an update no longer reports the new-chat button as missing in that case.
- A tooltip of Gemini is no longer mistaken for a minimized main window.
- The folder dialog is checked against the requested folder even for Documents, Desktop and similar folders, and a request whose receipt was lost is still followed.
- When a message may have reached Gemini, the workbench offers to fill it in again only after looking at the conversation, and no longer offers a new run.
- `tensa upgrade` keeps the service always on when it was installed with `--gemini-host`. Rolling back keeps it too. Run `tensa install` without the flag to go back to starting on demand.
- The optional `cua-driver` route recognizes a used-up model quota again instead of reporting a missing model.
- The installer picks the archive that matches the architecture of Node.js instead of the shell.
- Accessibility hints name `node`, which is how macOS lists Tensa's background process.
- The usage page averages finished runs only, labels short durations correctly, and keeps the previous range selected when loading fails.

### Security
- A Gemini conversation that opened a managed task cannot write outside that task's workspace by leaving out its token.
- Prebuilt native modules no longer contain the path of the folder they were built in, and packaging fails if one does.
- Errors returned through MCP are redacted.

## [1.0.1] - 2026-12-22

### Changed
- Stopping a run from the UI now pauses its queued follow-ups. One **Continue** click resumes the whole queue. Interrupting steers and MCP `subagent_abort` keep their behavior.
- Sessions that need the user (login, input, quota) within the last 24 hours are grouped under "Needs attention". One **Clear all** click moves them to the former "Completed" group, now "Ended", until they run again.
- New installations default to a `workspace-exec` permission ceiling. Existing `settings.json` files keep their effective ceiling.
- New worktrees use `tensa/<id>` branches and `refs/tensa-*`. Existing `agysub/*` branches and refs stay manageable.
- Successful upgrades prune superseded version directories and all but the two newest pre-upgrade database snapshots.
- Added Claude Haiku 5.5 to the model catalog.

### Fixed
- Web workbench: ordered lists no longer restart at 1 after blank lines or nested content, nested lists keep their structure, and Escape closes only the open dialog.
- Worktree isolation works in Git LFS repositories. Changes to LFS files themselves are refused with `unsupported-lfs-change`.
- CLI: `tensa upgrade` reports the Tensa version instead of the Node version, `tensa doctor` names stale managed files and the repair command, and `tensa uninstall` lists the data it keeps.
- Symlinked Claude, Codex and Claude Desktop configuration files are edited in place.
- Claude Code installed through nvm, bun, volta, pnpm, npm-global or `~/.claude/local` is discovered.
- `subagent_run` guidance no longer tells agents to start a fresh session for permission changes.
- Accessibility: every settings switch has a name, small text is at least 11px, and muted text meets 4.5:1 contrast in the light web theme.

### Security
- Secret redaction covers prefixed and camelCase names (`DB_PASSWORD`, `clientSecret`), `passwd`, `Cookie` headers and `Authorization: Basic`.
- The Gemini host command guard inspects backticks, `$(...)` inside double quotes, and unfiltered `find` deletions of protected roots.

## [1.0.0] - 2026-12-21

### Added
- **Tensa Brand & Versioned Release Engine**: Standalone macOS installer (`install.sh`), dual-architecture (`arm64` / `x64`) prebuilt GitHub Releases archives, single-read SHA-256 verification, immutable frozen version directories (`~/.local/share/tensa/versions/<ver>`), 5-phase transactional atomic symlink swaps (`prepared → links-swapped → db-applied → service-verified → committed`), and `tensa update-check` / `upgrade` / `rollback`.
- **Full `tensa` CLI & Structured Redacted Diagnostic Bundles**: `install`, `status`, `doctor` (`--strict`, `--gemini-host`, `--bundle`), `update-check`, `upgrade`, `rollback`, `open`, `settings`, and `uninstall`. `doctor --bundle` builds a pure-JS canonical `ustar` `.tar.gz` (zero OS username/group metadata, structured NDJSON + header/PEM/path redaction, atomic no-clobber write, excluding databases, prompts, code, and salts; review before sharing).
- **Zero-Python Native Runtime & Gemini Desktop Driver**: Built-in Node.js 24 MCP host (18 host tools + native `hostsysAbi=1` addon), native Swift background driver and AX thinking reader (optional `cua-driver` only for off-screen sidebar scrolling), 6-way concurrent Gemini Desktop execution, and built-in deadlock recovery.
- **In-Place Resume Permission Switching & Fork Lineage**: Switch permissions on `resume` within configured ceilings for Claude Code (including Opus/Sonnet 5.6) and OpenAI Codex (automatically disabling inherited `allowWebSearch` when upgrading out of `read-only`), plus clickable `Forked from` lineage badges and per-turn permission tags across native and web consoles.
- **Lossless Legacy Migration**: Two-phase deferred migration from legacy `7.25.x` installations into `~/Library/Application Support/Tensa/`, with empty-DB detection, crash-resumable `.migration-tx.json` journals, exclusive dual-lock protection, and legacy Gemini bridge compatibility.

### Security
- Peer-credential Unix domain socket authentication (`dist/peercred.node`), OS Seatbelt + fail-closed `PreToolUse` hook guards, cryptographic per-call untrusted output nonce envelopes, and fail-closed forward SQLite schema version gates with automatic pre-upgrade snapshots.
