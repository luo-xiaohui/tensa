# Changelog

All notable public releases of **Tensa** are documented in this file.
Pre-open-source beta history (`v0.1.0` → `v7.25.0`) is archived in [docs/history/pre-1.0.md](docs/history/pre-1.0.md).

## [1.0.0] - 2026-12-21

### Added
- **Tensa Brand & Versioned Release Engine**: Standalone macOS installer (`install.sh`), dual-architecture (`arm64` / `x64`) prebuilt GitHub Releases archives, single-read SHA-256 verification, immutable frozen version directories (`~/.local/share/tensa/versions/<ver>`), 5-phase transactional atomic symlink swaps (`prepared → links-swapped → db-applied → service-verified → committed`), and `tensa update-check` / `upgrade` / `rollback`.
- **Full `tensa` CLI & Structured Redacted Diagnostic Bundles**: `install`, `status`, `doctor` (`--strict`, `--gemini-host`, `--bundle`), `update-check`, `upgrade`, `rollback`, `open`, `settings`, and `uninstall`. `doctor --bundle` builds a pure-JS canonical `ustar` `.tar.gz` (zero OS username/group metadata, structured NDJSON + header/PEM/path redaction, atomic no-clobber write, excluding databases, prompts, code, and salts; review before sharing).
- **Zero-Python Native Runtime & Gemini Desktop Driver**: Built-in Node.js 24 MCP host (18 host tools + native `hostsysAbi=1` addon), native Swift background driver and AX thinking reader (optional `cua-driver` only for off-screen sidebar scrolling), 6-way concurrent Gemini Desktop execution, and built-in deadlock recovery.
- **In-Place Resume Permission Switching & Fork Lineage**: Switch permissions on `resume` within configured ceilings for Claude Code (including Opus/Sonnet 5.6) and OpenAI Codex (automatically disabling inherited `allowWebSearch` when upgrading out of `read-only`), plus clickable `Forked from` lineage badges and per-turn permission tags across native and web consoles.
- **Lossless Legacy Migration**: Two-phase deferred migration from legacy `7.25.x` installations into `~/Library/Application Support/Tensa/`, with empty-DB detection, crash-resumable `.migration-tx.json` journals, exclusive dual-lock protection, and legacy Gemini bridge compatibility.

### Security
- Peer-credential Unix domain socket authentication (`dist/peercred.node`), OS Seatbelt + fail-closed `PreToolUse` hook guards, cryptographic per-call untrusted output nonce envelopes, and fail-closed forward SQLite schema version gates with automatic pre-upgrade snapshots.
