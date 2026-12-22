# Tensa

**Local-first multi-backend external subagent orchestrator** for **Antigravity**, **Claude Code**, **OpenAI Codex**, and **Claude Desktop**.

[简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

Tensa runs a single-instance local daemon (`tensad`) backed by `node:sqlite`, exposes six focused MCP primitives (`tensa_core` in Antigravity, registered as `tensa` in standalone hosts), and provides both native embedded views and a standalone offline web workbench—letting your primary AI agent delegate coding, multi-angle reviews, isolated Git worktree experiments, and parallel investigations across **Claude Code**, **OpenAI Codex**, **Gemini Desktop**, and **Antigravity CLI** with prompt-cache continuity and zero-polling reactive wakeup.

---

## Highlights

- **Six Clean MCP Primitives** (`tensa_core` on Antigravity / `tensa` on standalone hosts): `subagent_list`, `subagent_run`, `subagent_wait`, `subagent_fork`, `subagent_read`, and `subagent_abort`—including in-place `resume` permission switching, `subagent_fork` lineage, `enqueue`/`steer`, and closed-loop Git worktree `worktree_apply`/`worktree_cleanup`.
- **Four Local Backends**:
  - **Claude Code (`claude`)**: OS Seatbelt + fail-closed `PreToolUse` hook guard, 1-hour prompt cache, Opus/Sonnet 5.6 support, in-place permission switching on `resume`, and `subagent_fork`.
  - **OpenAI Codex (`codex`)**: Native Codex sandbox, image inputs (`--image`), in-place permission switching on `resume`, `subagent_fork`, and automatic account-switch & 5h/7d quota synchronization.
  - **Gemini Desktop (`gemini-desktop`)**: Zero-Python built-in Node.js 24 MCP host (18 host tools + native `hostsysAbi=1`), native Swift background AX driver (text, model switching, sidebar navigation, background image paste, folder attach/detach), optional `cua-driver`, and automatic deadlock recovery.
  - **Antigravity CLI (`agy`)**: Four permission tiers with per-run sandbox isolation and ACP capability discovery.
- **Git Worktree Isolation**: Run parallel or risky edits in isolated `~/Library/Application Support/Tensa/worktrees/<sessionId>/` branches (or `~/.local/share/tensa/worktrees/<sessionId>/` for `agy`, supporting `worktreeBase: "head" | "snapshot"`), inspect sealed diffs with read-only merge preflight, and apply or clean up atomically.
- **Versioned Zero-Downtime Upgrades & Rollback**: macOS one-line installer (`install.sh`), dual-architecture (`arm64` / `x64`) prebuilt tarballs, single-read SHA-256 verification, immutable frozen version directories, 5-phase atomic transactions, and instant `tensa rollback`.
- **Structured Redacted Diagnostics**: `tensa doctor --bundle` creates a `0600` pure-JS `ustar` `.tar.gz` with zero OS username/group metadata and structured redaction of credentials, cookies, tokens, PEM keys, and personal paths—excluding `state.db`, prompts, code, and salts (logs may still contain non-secret error messages; review before sharing).

---

## Requirements

- **macOS 14.0+** (`arm64` or `x64`) for full desktop daemon, native Swift/C helpers, and LaunchAgent integration.
- **Node.js `>= 24.2.0`** (uses built-in `node:sqlite` and `import.meta.main`).
- At least one supported backend installed locally (`claude`, `codex`, `Gemini.app`, or `agy`).

> **Non-macOS platforms**: Desktop daemon installation is macOS-only. **Linux** supports JS-only builds (`npm run build:js`), portable tests (`npm run test:portable`), and non-macOS CLI commands (`tensa status`, `tensa doctor`, `tensa update-check`, which caches release check metadata locally). **Windows** support is currently experimental.

---

## Quick Start (macOS)

### 1. Install the versioned binary & `tensa` CLI

```sh
curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
```

The installer verifies SHA-256 against the release manifest and `checksums.sha256`, installs into immutable `~/.local/share/tensa/versions/<ver>`, updates `~/.local/share/tensa/current`, and links `~/.local/bin/tensa`.

If `~/.local/bin` is not on your `PATH`, add it to `~/.zshrc`:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

### 2. Register hosts & start the local daemon

```sh
# Register Claude Code and OpenAI Codex MCP configs + LaunchAgent
tensa install --claude --codex

# Or start only the background daemon (e.g. standalone web workbench)
tensa install --service-only

# Optional: deploy the built-in zero-Python Gemini.app MCP bridge and print
# the Custom Local MCP fields to paste into Gemini.app Settings
tensa install --gemini-host
```

### 3. Verify health & open the workbench

```sh
tensa doctor
tensa open
```

---

## Architecture

```mermaid
flowchart LR
  Hosts["Hosts: Antigravity / Claude Code / Codex / Claude Desktop"] -->|stdio MCP| Proxy["dist/mcp-server.mjs (tensa_core / tensa)"]
  Proxy -->|UDS + peercred.node| Daemon["tensad (Single-Owner Daemon)"]
  Daemon --> DB["node:sqlite Single-Writer Worker"]
  Daemon --> UI["Native React UI & Offline Web Console"]
  Daemon --> Claude["Claude Code CLI"]
  Daemon --> Codex["OpenAI Codex CLI"]
  Daemon --> Agy["Antigravity CLI"]
  Daemon --> Gemini["Gemini.app (Swift AX Driver + Built-in MCP Host)"]
```

- **Single-Owner Daemon (`tensad`)**: Managed on-demand via macOS `LaunchAgent` (`io.tensa.daemon`), authenticated over a `0600` Unix domain socket using kernel peer credentials (`dist/peercred.node`).
- **Single-Writer SQLite**: WAL-mode `~/Library/Application Support/Tensa/state/state.db` isolated inside a dedicated worker with fail-closed forward schema version checks.
- **Untrusted Output Isolation**: Every subagent output, error, status line, and diff returned over MCP is wrapped in a per-call cryptographic nonce envelope (`<<<SUBAGENT_OUTPUT_BEGIN:<hex>>>> ... <<<SUBAGENT_OUTPUT_END:<hex>>>>`).

---

## MCP Tools (`tensa_core` on Antigravity / `tensa` on Standalone Hosts)

> On Antigravity, the plugin server key is `tensa_core`. When registered into Claude Code, OpenAI Codex, or Claude Desktop via `tensa install`, the MCP server entry is named `tensa`.

| Tool | Purpose |
| :--- | :--- |
| `subagent_list` | List sessions with keyset pagination, CJK hybrid search, prompt-cache hit ratios, wakeup status, and optional live backend probes (`probe: true`). |
| `subagent_run` | Start a new session, `resume` an existing `sessionId`, `enqueue`/`steer` an active run, or close a Git worktree via `worktree_apply` / `worktree_cleanup`. |
| `subagent_wait` | Wait on one or more `runIds` (`mode: "all" \| "any"`) and arm a single coalesced zero-polling reactive wakeup on Antigravity. |
| `subagent_fork` | Branch a completed `claude` or `codex` session with shared warm prompt-cache prefix and visible `Forked from` lineage. |
| `subagent_read` | Paginated retrieval of `output`, `steps`, `tool`, `diff` (with read-only merge preflight), or `prompt`. |
| `subagent_abort` | Idempotently cancel an active run with truthful state reporting (`cancelling`, `interrupted`, or `cancel_unconfirmed`). |

---

## `tensa` CLI Reference

| Command | Description |
| :--- | :--- |
| `tensa install [--claude] [--codex] [--claude-desktop] [--gemini-host] [--service-only] [--dry-run]` | Register selected host MCP configurations and LaunchAgent (`--service-only` is mutually exclusive with `--claude`/`--codex`/`--claude-desktop`; `--dry-run` is read-only). |
| `tensa status [--json]` | Read-only daemon and LaunchAgent status check without waking a sleeping service. |
| `tensa doctor [--strict] [--gemini-host] [--bundle [path]] [--json]` | Run layered health diagnostics (L1/L2/L3) or export a `0600` structured redacted diagnostic archive (review before sharing). |
| `tensa update-check [--force] [--json]` | Check GitHub Releases for newer versions (24h local cache + ETag; `--force` bypasses TTL). |
| `tensa upgrade [--version <ver\|latest> \| --from <tarball> --sha256 <hex>] [--force] [--dry-run]` | Without `--version`/`--from`, refreshes local registration in place; pass `--version latest` (or a pinned version / `--from`) for transactional release upgrade with SHA-256 verification and automatic health rollback. |
| `tensa rollback [--to <ver>] [--restore-db-backup <db>] [--dry-run]` | Roll back atomically to the previous or specified installed version with schema safety gates. |
| `tensa open` / `tensa settings` | Open the local web workbench or settings page. |
| `tensa uninstall [--force]` | Cleanly unregister Tensa-managed configs, LaunchAgent, and owned CLI symlink (never touches foreign binaries). |

---

## Build from Source

```sh
git clone https://github.com/luo-xiaohui/tensa.git
cd tensa
npm ci
npm run build -- --require-gemini-native   # macOS full build (JS + C/ObjC + Swift)
npm test                                   # Full test suite
npm run smoke:release                      # Package & smoke-test real release tarball
```

On Linux (JS build & portable tests; Windows is currently experimental):

```sh
npm ci
npm run build:js
npm run test:portable
```

---

## License

[MIT](LICENSE)
