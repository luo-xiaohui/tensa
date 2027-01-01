# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| Latest release | Yes |
| Anything older | No — please run `tensa upgrade --version latest` |

Fixes ship in a new release. Older minor versions get no backports.

## Security Model & Boundaries

Tensa is designed as a **local-first** orchestrator with defense-in-depth across host boundaries:

1. **Local IPC Authentication**: The daemon listens on a `0600` Unix domain socket (`~/Library/Application Support/Tensa/runtime/daemon.sock`) and validates connecting processes via kernel peer credentials (`LOCAL_PEERPID` and `getpeereid` in `dist/peercred.node`), rejecting unauthorized callers or mismatched entrypoints.
2. **Backend Isolation**:
   - **Claude Code**: OS Seatbelt + fail-closed `PreToolUse` hook guard (`dist/hook-guard.mjs`) verified by pinned SHA-256 at spawn time.
   - **OpenAI Codex**: Native Codex sandbox.
   - **Antigravity CLI (`agy`)**: Per-run CLI sandbox and permission tier policy.
   - **Gemini Desktop**: Soft prompt/token policy + built-in Node.js 24 MCP host (`hostsysAbi=1` `openat`/`linkat`/`unlinkat` symlink-safe filesystem ops, strict sensitive-path denylist, and optional `launchGuards`).
3. **Optional Hooks**: `tensa hook install --claude` adds two commands to `~/.claude/settings.json`, and `tensa hook install --codex` adds one to `$CODEX_HOME/hooks.json`. They only connect to the local socket and may ask for one thing: which runs of their own conversation have finished. They pass on run IDs and states, never output.
4. **Untrusted Output Envelopes**: All subagent outputs, diffs, status lines, and error strings returned through MCP are wrapped in per-call cryptographic nonce delimiters to reduce prompt-injection risk; orchestrating hosts must treat all enveloped payloads strictly as untrusted data rather than instructions.
5. **Release Supply Chain**: Prebuilt tarballs are verified by single-read SHA-256 against `release-manifest.json` and `checksums.sha256`, inspected for ustar safety (no symlinks, special devices, setuid/setgid bits, or path collisions), unpacked into immutable read-only version directories, and activated through a 5-phase recoverable transaction.
6. **Diagnostic Privacy**: `tensa doctor --bundle` creates a `0600` pure-JS `ustar` archive with zeroed `uid`/`gid` and empty `uname`/`gname`, structurally redacts NDJSON logs, HTTP `Authorization`/`Cookie`/`Set-Cookie` headers, bearer/API tokens, PEM blocks, emails, and home/worktree paths, and excludes `state.db`, prompts, code, blobs, worktrees, and salts. Because recent daemon log lines may still include non-secret error messages, please inspect the bundle before sharing it publicly.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via [GitHub Security Advisories](https://github.com/luo-xiaohui/tensa/security/advisories/new) with:
- Affected component and version (`tensa --version --json`)
- Reproduction steps or proof-of-concept
- Expected vs. actual security boundary behavior

We aim to acknowledge reports within 72 hours and coordinate fixes and advisories responsibly.
