# Changelog

All notable public releases of **Tensa** are documented in this file.
Pre-open-source beta history (`v0.1.0` → `v7.25.0`) is archived in [docs/history/pre-1.0.md](docs/history/pre-1.0.md).

## [Unreleased]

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
