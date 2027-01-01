<div align="center">

<img src="assets/logo.svg" width="72" alt="">

# Tensa

Let Claude delegate work to Codex, and see everything it does.

Works from Claude Code, Claude Desktop, Codex, and Antigravity, with Claude Code, Codex, the Gemini desktop app, and Antigravity CLI as subagents.

[简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/session-dark.webp">
  <img src="docs/images/session.webp" alt="A code review that Claude delegated to Codex: sessions on the left, every step and the conclusion on the right">
</picture>

> The workbench, CLI, and installer support English and Simplified Chinese. New installs follow your system language; existing installations upgraded from older versions stay in Chinese until switched under **Settings → Defaults → Language** (or via `TENSA_LANG` for the CLI and installer).

## What it does

Claude Code, Codex and Antigravity can all start subagents, but only their own. With Tensa they can also give a task to another agent on your Mac: Claude Code, Codex, the Gemini desktop app or Antigravity CLI.

You keep talking to the same app. You might tell Claude:

> Have Codex review `src/auth`, read-only. Have Gemini compare the checkout page with the designs in `shots/`. Check what they report, and fix only what is really wrong.

Claude starts both tasks, waits for the answers, checks them and edits the code. A panel next to the conversation shows which files each subagent read, which commands it ran and how it reached its answer.

## Install

### What you need

- A Mac running **macOS 14 or later** (Apple silicon or Intel).
- **An app you talk to**: Claude Code, Claude Desktop, Codex, Antigravity, or Tensa's own browser workbench.
- **At least one agent that can do work**: Claude Code, Codex, the Gemini desktop app, or Antigravity CLI. If you already have the **ChatGPT desktop app**, it includes Codex and can do work right away. If you only have the **Claude desktop app**, it only hosts the conversation—you will still need to install one more agent to run tasks (such as Claude Code or Codex).
- **No need to install Node.js yourself**: Tensa downloads its own official Node 24.24.0 (~28 MB) into `~/.local/share/tensa/runtime/bin/node` and leaves any existing Node.js on your Mac untouched.

### Option 1: Let an agent install it

Paste this single sentence into an **agent that can run commands on your Mac** (such as Claude Code, Codex, or Antigravity):

> Install Tensa following https://github.com/luo-xiaohui/tensa#install, then run `~/.local/bin/tensa open` to open the workbench; leave any sign-in or system permission prompts for me.

A plain web chat or an app without local command execution cannot run the installer for you—use "Install it myself" below instead.

### Option 2: Install it myself

Open Terminal and run:

```sh
curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
```

### What happens after install

On a first interactive install, Tensa connects the apps it detects on your Mac and opens the workbench automatically; reopen any app listed at the end. Inside the workbench, the home checklist shows what is left (such as signing in, granting a permission, or running a one-click read-only trial). Even if none of the other apps are installed yet, the install still finishes and the workbench explains what is missing.

### Gemini desktop app

1. Open the Tensa workbench and click **Grant access** in the checklist or settings to open **System Settings → Privacy & Security → Accessibility**. Turn on the switch for Tensa's background process; if it is not listed, click **Show in Finder** in the workbench and drag it into the list. Switching back to Tensa rechecks automatically.
2. Optional: let Gemini open project folders itself. Go to **Settings → Backends → Gemini Desktop**, choose **Direct folder access (optional)**, click the authorize button under **Accessible folders**, and choose **Allow** in Gemini's dialog. Without this, Tensa passes files and pictures along in the background.
3. To let Gemini run commands on your Mac, use the one-click setup under **Settings → Backends → Gemini Desktop → Local tools**, or run `~/.local/bin/tensa install --gemini-host` and copy the values into Custom Local MCP in Gemini's settings.

## Why it works this way

**It is not another main agent.** Tensa has no model of its own and does not take over your conversation. Planning, judging and changing the code stay with the agent you chose. Tensa only adds six tools for calling in help. If you uninstall it, your apps work as they did before.

**It uses what you already have.** The backends are the apps you have installed and signed in to. Tensa asks for no API key and proxies no requests. Each vendor's quota counts separately, so when one runs low you can send work to another.

**Different vendors check each other.** A model that reviews its own code tends to miss the same mistake twice. A different model often catches what the first one missed. You can delegate work across Claude, Codex, Gemini, and Antigravity from the main agent or switch backends directly from the composer.

**When delivery cannot be confirmed, it says so.** If a task was sent and nothing came back, Tensa reports the outcome as unknown instead of guessing or silently resending it. A failed task tells you what happened, whether the message left your Mac, and what to do next.

**Your data stays on your Mac.** Sessions, logs and the database are local. There is no account and no telemetry. Tensa itself goes online for two things: it looks for a new release on GitHub once a day, and it updates model prices from models.dev when you open the usage page. You can turn off both.

## The Gemini desktop app as a subagent

Gemini for macOS has no interface for other programs. Tensa operates it in the background through macOS Accessibility: it opens a conversation, picks a model, sends the message, pastes pictures and reads the reply. The app normally stays in the background, so you can keep using your Mac.

- It uses the desktop app's own quota, which is separate from Antigravity CLI. Tensa reads the five-hour and weekly figures from **Settings → Usage limits**. Starting or continuing a task or clicking **Refresh quota** opens Gemini Settings if it is closed: Gemini comes forward for a moment, then the window stays in the background, where later checks read it unnoticed.
- Authorize a folder once and Gemini opens the project's files and pictures itself. Without that, pictures are pasted instead.
- Commands run through a local tool server built into Tensa, within the permission of the task.
- If Gemini is busy with another answer, follow-ups and extra pictures wait up to two minutes. They never interrupt it.
- After Gemini updates, Tensa verifies that it can still locate the input box, model selector, and other UI controls, and warns you if it cannot.

Two things to know first. Google offers no official way to automate this app, so operating it through Accessibility may not be covered by its terms of service. Read them and decide for yourself. You can leave this backend off, the other three do not need it.

Also, Gemini's own file tools can write as well as read, and Tensa cannot stop them. Read-only tasks therefore get no folder by default and use Tensa's read-only tools. You can allow folders for them in the settings. Tensa then checks after each task whether the Git repository was changed.

## Supported apps

Hosts (where you dispatch tasks):

| Main agent | Interface | When a subagent finishes |
| :--- | :--- | :--- |
| Antigravity | A list in the overview on the right, and a full page | Wakes the conversation |
| Claude Code, Claude desktop app | A panel in the desktop app that can be expanded | Can wake the conversation (switch it on in settings) |
| Codex | A panel in the desktop app, also from its side panel | The agent waits and then continues |
| Browser workbench | `~/.local/bin/tensa open` | You dispatch the task and review the result |

Subagent backends:

| Subagent | Sees pictures | Web search | Follow-ups | Fork | Own worktree | Token counts |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Claude Code | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Codex (including ChatGPT desktop bundled Codex) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Gemini desktop app | ✓ | ✓ | ✓ | | | |
| Antigravity CLI | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

**Pictures**: Codex and Gemini get them attached to the message. Claude Code and Antigravity CLI open picture files in the working folder, so name the file in the task.

**Web search**: for Claude Code, Codex and Antigravity CLI it is off by default and can only be turned on for read-only tasks, so that text from a web page cannot steer an agent that may change files. Gemini searches the web by itself whenever it sees fit, and Tensa cannot turn that off.

## Interface

Press `⌘ Space` and search for **Tensa**, or run `~/.local/bin/tensa open` to open the workbench. You can start tasks there and choose the agent, the model, the folder and the permission:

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

In the Claude and Codex desktop apps you do not have to leave the conversation. Ask for a list of subagents and the panel appears in the chat, and it can be expanded to the side. Closed it? In Codex, press **+** in the side panel, then **More tools → Tensa**; pin it there to keep it one click away. In Claude, ask for the list again and the panel comes back at the end of the chat, or add a button for it above the message box:

```bash
claude plugin marketplace add ~/.local/share/tensa/current/assets/claude-panel
claude plugin install tensa-panel@tensa
```

The button shows up in conversations that have used Tensa. To open the panel without a model request, allow `mcp__tensa__subagent_list` in the permission rules of Claude Code. The tool only lists subagents. Without the rule Claude may ask first or call the tool itself.

It starts with the tasks of the current conversation. **All** shows sessions from other conversations too. Open one to follow its steps, ask a follow-up, or stop it.

</td>
</tr>
</table>

The project and the figures in the screenshots are made up.

## Permissions and isolation

Every task has a permission, which never exceeds the ceiling in your settings:

| Permission | Allows |
| :--- | :--- |
| Read-only (`read-only`) | Reading files and answering |
| Edit files (`workspace-write`) | Editing files in the working folder, no commands (not available for Codex) |
| Edit & run (`workspace-exec`) | Editing files and running tests or builds |
| Full access (`full-access`) | Working outside the folder. You have to raise the ceiling to this level yourself |

To let a subagent work freely without touching your current changes, give it its own Git worktree. You see the diff first, then merge or discard it. Conflicts are reported before you merge.

The backends enforce these limits in different ways. Claude and Codex run in an operating system sandbox. Antigravity CLI relies on its own permission settings. The Gemini desktop app mostly relies on instructions and checks afterwards. For code you do not trust, prefer the first two. See [Security](SECURITY.md).

## Advanced install, hooks, and uninstall

### Selecting apps, offline install, and proxies

- **No shell profile edits**: `install.sh` never modifies `~/.zshrc` or other shell profiles, and the `tensa` command runs without `node` in `PATH`. If an install is interrupted, rerun the command to resume cleanly without re-connecting apps you skipped.
- **Controlling setup and workbench launch**: To install without connecting any client, run `curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh -s -- --skip-setup`. Pass `--no-open` to skip opening the workbench automatically (non-interactive, agent-run, and CI installs already skip it). Run `~/.local/bin/tensa install --auto` later whenever you add new apps.
- **Picking specific apps**: Combine `--claude`, `--codex`, `--claude-desktop`, and `--antigravity` with `~/.local/bin/tensa install`. Use `--service-only` for the browser workbench alone. If the Antigravity plugin path is occupied, inspect it before moving any files.
- **Proxies, mirrors, and offline packages**: Downloads honor `HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY`. If the official Node download is unreachable, the installer falls back to a backup mirror (verified against the same SHA-256), then an existing local Node 24.2+, and finally offline instructions. You can also set `NODE_BIN=/path/to/node` to force a specific Node binary, or install offline from a downloaded release: put the official `node-v24.24.0-darwin-arm64.tar.xz` (`x64` on Intel) next to the archive and run `sh install.sh --tarball <archive> --sha256 <hash> --auto`.
- **Existing installations**: Re-running the installer or upgrading an existing Tensa setup keeps its current Node runtime. Note that installations using the bundled Node runtime cannot roll back to `1.4.0` or earlier.

### Hooks and scripting

- **Let Claude continue by itself**: Run `~/.local/bin/tensa hook install --claude`, or turn on **Auto-wake Claude on completion** under **Settings → Defaults**. Claude can then end its turn after dispatching tasks. When the tasks finish, it wakes up and continues. Tasks that finish close together wake it once. This adds two hooks to `~/.claude/settings.json`; `~/.local/bin/tensa hook uninstall --claude` removes them. One-shot runs (`claude -p`) exit before anything can wake them, so they keep waiting for results. Conversations that were already open pick it up after they are reopened.
- **Notify Codex while it works**: Turn on **Notify Codex during work** under **Settings → Defaults** or run `~/.local/bin/tensa hook install --codex`. Review and trust the command in Codex with `/hooks`. After the next tool call, Codex receives the finished run IDs, statuses, and retrieval instructions. Idle conversations still need `subagent_wait`. Turning the switch off or running `~/.local/bin/tensa hook uninstall --codex` removes the entry from `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`).
- **Waiting in scripts**: Use `~/.local/bin/tensa wait <runId...> --watch --json`.

### Uninstall and leftover data

Running `~/.local/bin/tensa uninstall` removes:

- The background LaunchAgent (`~/Library/LaunchAgents/io.tensa.daemon.plist`)
- Tensa entries and skill files added to Claude Code, Codex, Claude Desktop, and Antigravity (leaving the rest of your configs intact)
- Managed Claude and Codex hooks (restoring your original config files)
- `~/Applications/Tensa.app` and the `~/.local/bin/tensa` command link (only if created by Tensa)

To avoid deleting your history by accident, `tensa uninstall` **keeps** two directories:

1. **Program and bundled Node directory**: `~/.local/share/tensa` (installed versions and bundled Node runtime, ~120 MB)
2. **Session and data directory**: `~/Library/Application Support/Tensa` (session history, SQLite database, settings, and backups)

To delete both completely (or remove only one of them), run:

```sh
rm -rf ~/.local/share/tensa ~/Library/Application\ Support/Tensa
```

## Commands

`~/.local/bin/tensa` works directly without changing your shell profile. If `~/.local/bin` is already on your `PATH`, you can type `tensa` instead.

| Command | What it does |
| :--- | :--- |
| `~/.local/bin/tensa open` | Opens the workbench |
| `~/.local/bin/tensa settings` | Opens the settings |
| `~/.local/bin/tensa status` | Shows whether the background service runs, without waking it |
| `~/.local/bin/tensa doctor` | Checks the installation, permissions and backends, and lists the failures of the last 7 days |
| `~/.local/bin/tensa upgrade --version latest` | Upgrades, and automatically rolls back if the new version fails to start |
| `~/.local/bin/tensa rollback` | Rolls back to the previous version |
| `~/.local/bin/tensa uninstall` | Uninstalls and lists the sessions, logs, and data it keeps |

<details>
<summary>All options</summary>

| Command | Options |
| :--- | :--- |
| `install` | `--auto`, `--claude`, `--codex`, `--claude-desktop`, `--antigravity`, `--gemini-host`, `--no-gemini-host`, `--service-only`, `--claude-hook`, `--no-claude-hook`, `--claude-stop-hook`, `--open`, `--no-open`, `--force`, `--dry-run`, `--json` |
| `wait` | `<runId...>`, `--watch`, `--mode all/any`, `--timeout <ms>`, `--json` |
| `hook` | `install / status / uninstall`, `--claude [--stop-hook]`, `--codex`, `--dry-run`, `--json` |
| `doctor` | `--strict`, `--gemini-host`, `--bundle [path]`, `--json` |
| `update-check` | `--force`, `--json` |
| `upgrade` | `--version <version\|latest>`, or `--from <tarball> --sha256 <hash>`; `--gemini-host`, `--force`, `--dry-run`, `--json` |
| `rollback` | `--to <version>`, `--restore-db-backup <backup>`, `--gemini-host`, `--dry-run`, `--json` |
| `status` | `--json` |
| `uninstall` | `--force`, `--json` |

`~/.local/bin/tensa doctor --bundle` creates a diagnostics archive to attach to an issue. It leaves out the database, prompts and source code, and removes secrets and personal paths. The logs may still contain ordinary error messages, so have a look before you share it.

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

The main agent calls six local tools, and one background service on your Mac carries out the requests. macOS starts the service when it is needed. It only accepts connections from your own user account and keeps sessions in `~/Library/Application Support/Tensa`. Replies from subagents are marked as outside content when they go back to the main agent, so that text inside them is not taken for instructions.

<details>
<summary>The six MCP tools</summary>

| Tool | What it does |
| :--- | :--- |
| `subagent_run` | Starts a task, continues a session, queues or injects a message, and merges or removes a worktree |
| `subagent_wait` | Waits for one or more tasks |
| `subagent_list` | Lists sessions and shows which backends are available and how much quota is left |
| `subagent_read` | Reads output, steps, one tool call, the diff or the original prompt, page by page |
| `subagent_fork` | Branches a new session off a finished Claude, Codex or Antigravity CLI session |
| `subagent_abort` | Stops a task |

The server is called `tensa_core` in Antigravity and `tensa` everywhere else.

</details>

## Known limits

- The background service runs on macOS only. On Linux you can build, run the portable tests and use `status`, `doctor` and `update-check`. Windows is experimental.
- When the Gemini desktop app updates its UI significantly, that backend may stop working until Tensa is updated. Tensa warns you when something looks wrong.
- The Gemini desktop app reports no token counts, so the usage page only shows its runs and time.
- Cost estimates exclude long-context surcharges, so they may run slightly low.

## Build from source

```sh
git clone https://github.com/luo-xiaohui/tensa.git
cd tensa
npm ci
npm run build -- --require-gemini-native
npm test
```

On Linux, use `npm run build:js` and `npm run test:portable`. Please read [Contributing](CONTRIBUTING.md) before opening a pull request.

## About the name

Tensa comes from *tensegrity*: structures whose rigid rods never touch each other, yet stand up because balanced tension shares the load between them. Tensa works the same way: it leaves each coding agent you already use intact and connects them with six lightweight tools, so different vendors can run in parallel, check each other's work, and share usage across quotas.

## Credits

Model prices come from [models.dev](https://models.dev). The usage page took ideas from [CC Switch](https://github.com/farion1231/cc-switch).

[MIT License](LICENSE)
