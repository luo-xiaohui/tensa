<div align="center">

<img src="assets/logo.svg" width="72" alt="">

# Tensa

Let Claude hand work to Codex, and see everything it does.

Works from Claude Code, Codex and Antigravity, with Claude, Codex, Gemini and Antigravity CLI as helpers.

[简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/session-dark.webp">
  <img src="docs/images/session.webp" alt="A code review that Claude gave to Codex: sessions on the left, every step and the conclusion on the right">
</picture>

> The workbench, the installer and most command output are in Simplified Chinese for now.

## What it does

Claude Code, Codex and Antigravity can all start subagents, but only their own. With Tensa they can also give a task to another agent on your Mac: Claude Code, Codex, the Gemini desktop app or Antigravity CLI.

You keep talking to the same app. You might tell Claude:

> Have Codex review `src/auth`, read-only. Have Gemini compare the checkout page with the designs in `shots/`. Check what they report, and fix only what is really wrong.

Claude starts both tasks, waits for the answers, checks them and edits the code. A panel next to the conversation shows which files each subagent read, which commands it ran and how it reached its answer.

## Why it works this way

**It is not another main agent.** Tensa has no model of its own and does not take over your conversation. Planning, judging and changing the code stay with the agent you chose. Tensa only adds six tools for calling in help. If you uninstall it, your apps work as they did before.

**It uses what you already have.** The backends are the apps you have installed and signed in to. Tensa asks for no API key and proxies no requests. Each vendor's quota counts separately, so when one runs low you can send work to another.

**Different vendors check each other.** A model that reviews its own code tends to miss the same mistake twice. A model from elsewhere often notices something else. You can hand work across Claude, Codex, Gemini, and Antigravity from the main agent or switch backends directly from the composer.

**When it does not know, it says so.** If a task was sent and nothing came back, Tensa reports the outcome as unknown. It does not call that a success, and it does not send the task again on its own. A failed task tells you what happened, whether the message left your Mac and what to do next.

**Your data stays on your Mac.** Sessions, logs and the database are local. There is no account and no telemetry. Tensa itself goes online for two things: it looks for a new release on GitHub once a day, and it updates model prices from models.dev when you open the usage page. You can turn off both.

## The Gemini desktop app as a subagent

Gemini for macOS has no interface for other programs. Tensa operates it in the background through macOS Accessibility: it opens a conversation, picks a model, sends the message, pastes pictures and reads the reply. The app normally stays in the background, so you can keep using your Mac.

- It uses the desktop app's own quota, which is separate from Antigravity CLI.
- Authorize a folder once and Gemini opens the project's files and pictures itself. Without that, pictures are pasted instead.
- Commands run through a local tool server built into Tensa, within the permission of the task.
- If Gemini is busy with another answer, follow-ups and extra pictures wait up to two minutes. They never interrupt it.
- After Gemini updates, Tensa checks that it still recognizes the input box, the model button and so on, and warns you if it does not.

Two things to know first. Google offers no official way to automate this app, so operating it through Accessibility may not be covered by its terms of service. Read them and decide for yourself. You can leave this backend off, the other three do not need it.

Also, Gemini's own file tools can write as well as read, and Tensa cannot stop them. Read-only tasks therefore get no folder by default and use Tensa's read-only tools. You can allow folders for them in the settings. Tensa then checks after each task whether the Git repository was changed.

## Supported apps

Where you give out work:

| Main agent | Interface | When a subagent finishes |
| :--- | :--- | :--- |
| Antigravity | A list in the overview on the right, and a full page | Wakes the conversation |
| Claude Code, Claude desktop app | A panel in the desktop app that can be expanded | Can wake the conversation (switch it on in the settings) |
| Codex | A panel in the desktop app | The agent waits and then continues |
| Browser workbench | `tensa open` | You give out the work and read the result |

Who can do the work:

| Subagent | Sees pictures | Web search | Follow-ups | Fork | Own worktree | Token counts |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Claude Code | | ✓ | ✓ | ✓ | ✓ | ✓ |
| Codex | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Gemini desktop app | ✓ | | ✓ | | | |
| Antigravity CLI | | ✓ | ✓ | | ✓ | ✓ |

Web search is only available to read-only tasks, so that text from a web page cannot steer an agent that may change files.

## Install

You need macOS 14 or later (Apple silicon or Intel), Node.js 24.2 or later, and at least one of the subagents above.

```sh
curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
```

You can also paste this request into your agent.

> Install Tensa using the official instructions at https://github.com/luo-xiaohui/tensa#install, run `tensa doctor`, and tell me which apps to reopen and which apps I need to sign in to.

The script verifies SHA-256 checksums, installs into `~/.local/share/tensa` and puts `tensa` in `~/.local/bin`. On the first online install it connects the Claude Code, Codex, Claude Desktop and Antigravity clients it detects. If needed, copy the PATH command it prints for your shell. The installer leaves your shell configuration untouched.

Reopen the apps listed at the end. Run `tensa doctor` to check logins or `tensa open` and click “试跑一次（只读）” for a read-only trial. If no client is found, installation still succeeds. Install a client and run `tensa install --auto` to connect it.

Repeat installs, offline packages and CI require an explicit `--auto` to connect clients. To install without connecting any client, run `curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh -s -- --skip-setup`. An existing Tensa installation is still upgraded as usual.

To select clients yourself, combine `--claude`, `--codex`, `--claude-desktop` and `--antigravity` with `tensa install`. Use `--service-only` for the browser workbench alone. If the Antigravity plugin path is occupied, inspect it before moving any files.

**Let Claude continue by itself.** Run `tensa hook install --claude`, or use the switch “做完后自动叫醒 Claude” (wake Claude when done) in the settings. Claude can then end its turn after it gave out work. When the tasks are done, it wakes up and goes on. Tasks that finish close together wake it once. This adds two hooks to `~/.claude/settings.json`; `tensa hook uninstall --claude` takes them out again. One-shot runs (`claude -p`) end before anything could wake them, so they keep waiting for results. Conversations that were already open pick it up after they are reopened.

**Notify Codex while it works.** Turn on “工作中提醒 Codex” under Settings → Default policies or run `tensa hook install --codex`. Review and trust the command in Codex with `/hooks`. After the next tool call, Codex receives the finished run IDs, statuses and retrieval instructions. Idle conversations still need `subagent_wait`. Run `tensa hook uninstall --codex` to remove the entry from `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`).

In scripts, wait with `tensa wait <runId...> --watch --json`.

### Gemini desktop app

1. Start one Gemini task. Then open System Settings → Privacy & Security → Accessibility and switch on `node`, which is Tensa's background process. If it is not listed, add it with `+`. `tensa doctor` shows the path.
2. Run `tensa settings`, go to 后端配置 → Gemini Desktop → 可以访问的文件夹, click the authorize button and answer Allow in Gemini's own dialog. You can skip this step.
3. To let Gemini run commands, run `tensa install --gemini-host` and copy the values it prints into Custom Local MCP in Gemini's settings.

## Interface

`tensa open` opens the workbench. You can start tasks there and choose the agent, the model, the folder and the permission:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.webp">
  <img src="docs/images/home.webp" alt="Workbench home page: a task box in the middle, folder and permission below it, sessions grouped by day on the left">
</picture>

The usage page shows how many tokens each backend and model used and what they would cost. For Claude it uses the cost Claude reports. For the others it applies public API prices. If you sign in with a subscription you are not billed this amount, so treat it as a way to compare.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/usage-dark.webp">
  <img src="docs/images/usage.webp" alt="Usage page: tokens, cost, runs and time, with a bar chart per day">
</picture>

<table>
<tr>
<td width="320">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/panel-dark.webp">
  <img src="docs/images/panel.webp" width="300" alt="The Tensa panel inside the Claude desktop app">
</picture>
</td>
<td valign="top">

In the Claude and Codex desktop apps you do not have to leave the conversation. Ask for a list of subagents and the panel appears in the chat. In Claude it can also be opened at the side.

It starts with the tasks of the current conversation. 全部 (All) shows those of other conversations too. Open one to follow its steps, ask a follow-up or stop it.

</td>
</tr>
</table>

The project and the figures in the screenshots are made up.

## Permissions and isolation

Every task has a permission, which never exceeds the ceiling in your settings:

| Permission | Allows |
| :--- | :--- |
| `read-only` | Reading files and answering |
| `workspace-write` | Editing files in the working folder, no commands (not available for Codex) |
| `workspace-exec` | Editing files and running tests or builds |
| `full-access` | Working outside the folder. You have to raise the ceiling to this level yourself |

To let a subagent work freely without touching your current changes, give it its own Git worktree. You see the diff first, then merge or discard it. Conflicts are reported before you merge.

The backends enforce these limits in different ways. Claude and Codex run in an operating system sandbox. Antigravity CLI relies on its own permission settings. The Gemini desktop app mostly relies on instructions and checks afterwards. For code you do not trust, prefer the first two. See [Security](SECURITY.md).

## Commands

| Command | What it does |
| :--- | :--- |
| `tensa open` | Opens the workbench |
| `tensa settings` | Opens the settings |
| `tensa status` | Shows whether the background service runs, without waking it |
| `tensa doctor` | Checks the installation, permissions and backends, and lists the failures of the last 7 days |
| `tensa upgrade --version latest` | Upgrades, and goes back by itself if the new version does not start |
| `tensa rollback` | Returns to the previous version |
| `tensa uninstall` | Uninstalls and lists the data it keeps |

<details>
<summary>All options</summary>

| Command | Options |
| :--- | :--- |
| `install` | `--auto`, `--claude`, `--codex`, `--claude-desktop`, `--antigravity`, `--gemini-host`, `--no-gemini-host`, `--service-only`, `--claude-hook`, `--no-claude-hook`, `--claude-stop-hook`, `--force`, `--dry-run` |
| `wait` | `<runId...>`, `--watch`, `--mode all/any`, `--timeout <ms>`, `--json` |
| `hook` | `install / status / uninstall`, `--claude [--stop-hook]`, `--codex`, `--dry-run` |
| `doctor` | `--strict`, `--gemini-host`, `--bundle [path]`, `--json` |
| `update-check` | `--force`, `--json` |
| `upgrade` | `--version <version\|latest>`, or `--from <tarball> --sha256 <hash>`; `--force`, `--dry-run` |
| `rollback` | `--to <version>`, `--restore-db-backup <backup>`, `--dry-run` |

`tensa doctor --bundle` creates a diagnostics archive to attach to an issue. It leaves out the database, prompts and source code, and removes secrets and personal paths. The logs may still contain ordinary error messages, so have a look before you share it.

</details>

## How it works

```mermaid
flowchart LR
  A["Claude Code / Codex / Antigravity"] -->|MCP| D["Tensa service"]
  B["Browser workbench"] --> D
  D --> C1["Claude Code"]
  D --> C2["Codex"]
  D --> C3["Gemini desktop app"]
  D --> C4["Antigravity CLI"]
  D --- S[("Local SQLite")]
```

The main agent calls six MCP tools, and one background service on your Mac carries out the requests. macOS starts the service when it is needed. It only accepts connections from your own user account and keeps sessions in `~/Library/Application Support/Tensa`. Replies from subagents are marked as outside content when they go back to the main agent, so that text inside them is not taken for instructions.

<details>
<summary>The six MCP tools</summary>

| Tool | What it does |
| :--- | :--- |
| `subagent_run` | Starts a task, continues a session, queues or injects a message, and merges or removes a worktree |
| `subagent_wait` | Waits for one or more tasks |
| `subagent_list` | Lists sessions and shows which backends are available and how much quota is left |
| `subagent_read` | Reads output, steps, one tool call, the diff or the original prompt, page by page |
| `subagent_fork` | Branches a new session off a finished Claude or Codex session |
| `subagent_abort` | Stops a task |

The server is called `tensa_core` in Antigravity and `tensa` everywhere else.

</details>

## Known limits

- The background service runs on macOS only. On Linux you can build, run the portable tests and use `status`, `doctor` and `update-check`. Windows is experimental.
- When the Gemini desktop app changes its window a lot, that backend may stop working until Tensa is updated. Tensa warns you when something looks wrong.
- The Gemini desktop app reports no token counts, so the usage page only shows its runs and time.
- Costs leave out the surcharge for long contexts and can be slightly low.

## Build from source

```sh
git clone https://github.com/luo-xiaohui/tensa.git
cd tensa
npm ci
npm run build -- --require-gemini-native
npm test
```

On Linux, use `npm run build:js` and `npm run test:portable`. Please read [Contributing](CONTRIBUTING.md) before you send a change.

## About the name

Tensa comes from *tensegrity*—a structure where separate rigid rods do not touch, yet hold together under balanced tension and share the load. Tensa works the same way: it leaves each coding agent you already use intact and connects them with six lightweight tools, so different vendors can share work and check each other.

## Credits

Model prices come from [models.dev](https://models.dev). The usage page took ideas from [CC Switch](https://github.com/farion1231/cc-switch).

[MIT License](LICENSE)
