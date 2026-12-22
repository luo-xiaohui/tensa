# Contributing to Tensa

Thank you for your interest in contributing to **Tensa**!

## Prerequisites

- **Node.js `>= 24.2.0`**
- **macOS 14+** with Xcode Command Line Tools (`cc`, `swiftc`, `codesign`) for full native builds (`dist/peercred.node`, `dist/tensa-launcher`, `dist/gemini-native-driver`, `dist/gemini-ax-reader`)
- Linux contributors can run JS-only builds and the portable test suite (`npm run test:portable`); Windows support is currently experimental

## Development Setup

```sh
git clone https://github.com/luo-xiaohui/tensa.git
cd tensa
npm ci
```

### Common Commands

| Command | Purpose |
| :--- | :--- |
| `npm run build -- --require-gemini-native` | Full macOS build (C/ObjC/Swift native targets + esbuild JS/UI bundles + `dist/build-manifest.json`). |
| `npm run build:js` | Cross-platform JS/UI-only build. |
| `node scripts/sync-skills.mjs` | Sync shared orchestration playbook from `skills/references/orchestration.md` into `skills/tensa/SKILL.md` and `skills/universal.md`. |
| `npm test` | Run the full `node --test` suite. |
| `npm run test:portable` | Run Linux/macOS portable tests (matches Ubuntu CI). |
| `npm run smoke:release` | Package a real release tarball and smoke-test it in an isolated physical temp directory. |
| `./dist/gemini-native-driver --self-test` | Run pure synthetic self-tests for the Swift native driver (never touches live AX). |
| `./dist/gemini-ax-reader --self-test` | Run pure synthetic self-tests for the Swift AX thinking reader. |

## Project Redlines (Enforced by Tests & CI)

1. **Zero Personal Artifacts**: Never commit personal `/Users/<name>/` paths, custom launcher names, tokens, or local dump files (`tests/stage1-privacy-guard.test.mjs`).
2. **Browser-Safe UI (`src/ui/**`)**: Zero `innerHTML` / `dangerouslySetInnerHTML`, zero `backdrop-filter`, zero `window.confirm`, and zero `node:*` imports.
3. **Swift Compiler Flags**: Both Swift targets must build with `-Onone` (never `-O`); `scripts/build.mjs` and `tests/batch-i-build-docs.test.mjs` enforce this.
4. **Release Entrypoint Isolation**: `bin/tensa.mjs` must import pure `src/cli/manager.mjs` and never inline `scripts/universal.mjs` (enforced by esbuild `metafile` gate in `scripts/package-release.mjs`).
5. **Skill Sync**: Whenever `skills/references/orchestration.md` changes, run `node scripts/sync-skills.mjs` so `node scripts/sync-skills.mjs --check` passes in CI.
6. **Release Notes Safety**: Entries in `src/shared/release.mjs` must not contain raw `<` or `>` characters (`tests/release.test.mjs`).

## Pull Request Checklist

- [ ] `node scripts/sync-skills.mjs --check` passes
- [ ] `npm run build -- --require-gemini-native` (macOS) or `npm run build:js` (non-macOS) succeeds
- [ ] Relevant unit/integration tests added and `npm test` (or `npm run test:portable`) passes with 0 failures
- [ ] `npm run smoke:release` passes on macOS when touching CLI, packaging, installer, or native helpers
- [ ] `git diff --check` is clean
