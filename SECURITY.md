# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.1.x` | Yes |
| `1.0.x` | No — please upgrade to `1.1.x` |
| `< 1.0.0` (pre-OSS beta) | No — please upgrade to `1.1.x` |

## Security Model & Boundaries

Tensa is designed as a **local-first** orchestrator with defense-in-depth across host boundaries:

1. **Local IPC Authentication**: The daemon listens on a `0600` Unix domain socket (`~/Library/Application Support/Tensa/runtime/daemon.sock`) and validates connecting processes via kernel peer credentials (`LOCAL_PEERPID` / `LOCAL_PEERCRED` in `dist/peercred.node`), rejecting unauthorized callers or mismatched entrypoints.
2. **Backend Isolation**:
   - **Claude Code**: OS Seatbelt + fail-closed `PreToolUse` hook guard (`dist/hook-guard.mjs`) verified by pinned SHA-256 at spawn time.
   - **OpenAI Codex**: Native Codex sandbox.
   - **Antigravity CLI (`agy`)**: Per-run CLI sandbox and permission tier policy.
   - **Gemini Desktop**: Soft prompt/token policy + built-in Node.js 24 MCP host (`hostsysAbi=1` `openat`/`linkat`/`unlinkat` symlink-safe filesystem ops, strict sensitive-path denylist, and optional `launchGuards`).
3. **Untrusted Output Envelopes**: All subagent outputs, diffs, status lines, and error strings returned through MCP are wrapped in per-call cryptographic nonce delimiters to reduce prompt-injection risk; orchestrating hosts must treat all enveloped payloads strictly as untrusted data rather than instructions.
4. **Release Supply Chain**: Prebuilt tarballs are verified by single-read SHA-256 against `release-manifest.json` and `checksums.sha256`, inspected for ustar safety (no symlinks, special devices, setuid/setgid bits, or path collisions), unpacked into immutable read-only version directories, and activated through a 5-phase recoverable transaction.
5. **Diagnostic Privacy**: `tensa doctor --bundle` creates a `0600` pure-JS `ustar` archive with zeroed `uid`/`gid` and empty `uname`/`gname`, structurally redacts NDJSON logs, HTTP `Authorization`/`Cookie`/`Set-Cookie` headers, bearer/API tokens, PEM blocks, emails, and home/worktree paths, and excludes `state.db`, prompts, code, blobs, worktrees, and salts. Because recent daemon log lines may still include non-secret error messages, please inspect the bundle before sharing it publicly.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via [GitHub Security Advisories](https://github.com/luo-xiaohui/tensa/security/advisories/new) with:
- Affected component and version (`tensa --version --json`)
- Reproduction steps or proof-of-concept
- Expected vs. actual security boundary behavior

We aim to acknowledge reports within 72 hours and coordinate fixes and advisories responsibly.
