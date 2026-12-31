#!/bin/sh
set -eu

# Tensa macOS 0->1 Versioned Installer
# Usage:
#   curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
#   sh install.sh --version 1.0.0
#   sh install.sh --tarball /path/to/tensa-v1.0.0-darwin-arm64.tar.gz --sha256 <64-hex>

main() {
  REPO="${TENSA_RELEASE_REPO:-luo-xiaohui/tensa}"
  VERSION=""
  TARBALL=""
  EXPECTED_SHA256=""
  INSTALL_BASE="$HOME/.local/share/tensa"
  BIN_DIR="$HOME/.local/bin"
  AUTO=0
  SKIP_SETUP=0
  MIN_NODE_MAJOR=24
  MIN_NODE_MINOR=2
  WORK_DIR=""

  usage() {
    cat <<'EOF'
Tensa 安装脚本（macOS 版本化目录布局）

用法:
  curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
  sh install.sh [--version <ver>] [--tarball <path> --sha256 <hex>] [选项]

选项:
  --version <ver>       安装指定版本（例如 1.0.0 或 v1.0.0）
  --tarball <path>      离线安装本地发版压缩包（必须同时提供 --sha256）
  --sha256 <hex>        发版包 SHA-256 校验值（64 位十六进制）
  --repo <owner/repo>   GitHub 仓库（默认 luo-xiaohui/tensa）
  --auto                安装完成后接入检测到的客户端（首次在线安装默认启用，CI 除外）
  --skip-setup          仅完成版本落盘、软链与冒烟，不打印交互引导（已有托管服务时仍走事务升级）
  -h, --help            显示此帮助信息
EOF
  }

  fail() {
    printf '[tensa install] 错误: %s\n' "$1" >&2
    exit "${2:-1}"
  }

  info() {
    printf '[tensa install] %s\n' "$1"
  }

  warn() {
    printf '[tensa install] 警告: %s\n' "$1" >&2
  }

  cleanup() {
    if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ]; then
      rm -rf "$WORK_DIR"
    fi
  }

  trap 'rc=$?; trap - EXIT; cleanup; exit "$rc"' EXIT
  trap 'trap - EXIT; cleanup; exit 130' INT
  trap 'trap - EXIT; cleanup; exit 143' TERM

  if [ "${TENSA_HOME+x}" = x ] || [ "${TENSA_BIN_DIR+x}" = x ]; then
    fail "当前版本不支持环境变量 TENSA_HOME 或 TENSA_BIN_DIR，安装路径固定为 ~/.local/share/tensa 与 ~/.local/bin。" 2
  fi

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        [ "$#" -ge 2 ] || fail "--version 需要提供版本号" 2
        VERSION="$2"
        shift 2
        ;;
      --tarball)
        [ "$#" -ge 2 ] || fail "--tarball 需要提供文件路径" 2
        TARBALL="$2"
        shift 2
        ;;
      --sha256)
        [ "$#" -ge 2 ] || fail "--sha256 需要提供 64 位 SHA-256" 2
        EXPECTED_SHA256="$2"
        shift 2
        ;;
      --repo)
        [ "$#" -ge 2 ] || fail "--repo 需要提供 owner/repo" 2
        REPO="$2"
        shift 2
        ;;
      --install-base|--bin-dir)
        fail "当前版本不支持自定义 ${1}，安装路径固定为 ~/.local/share/tensa 与 ~/.local/bin。" 2
        ;;
      --auto)
        AUTO=1
        shift
        ;;
      --skip-setup|--no-setup)
        SKIP_SETUP=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        fail "未知参数: ${1}（使用 --help 查看用法）" 2
        ;;
    esac
  done

  if [ "$AUTO" -eq 1 ] && [ "$SKIP_SETUP" -eq 1 ]; then
    fail "--auto 与 --skip-setup 互斥" 2
  fi

  # 1. Platform, macOS version (>= 14.0) & architecture preflight
  OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
  if [ "$OS_NAME" != "Darwin" ]; then
    fail "Tensa 桌面托管安装目前仅支持 macOS（当前平台: ${OS_NAME}）。Linux 支持纯 JS 构建、可移植测试、status、doctor 与 update-check。" 69
  fi

  MACOS_VER="$(/usr/bin/sw_vers -productVersion 2>/dev/null || true)"
  MACOS_MAJOR="${MACOS_VER%%.*}"
  case "$MACOS_MAJOR" in
    ''|*[!0-9]*) fail "无法解析当前 macOS 版本（需要 macOS 14.0 及以上，实际: ${MACOS_VER:-unknown}）。" 69 ;;
  esac
  if [ "$MACOS_MAJOR" -lt 14 ]; then
    fail "Tensa 需要 macOS 14.0 及以上版本（当前版本: ${MACOS_VER}）。" 69
  fi

  RAW_ARCH="$(uname -m 2>/dev/null || echo unknown)"
  case "$RAW_ARCH" in
    arm64|aarch64) ARCH="arm64" ;;
    x86_64) ARCH="x64" ;;
    *) fail "不支持的 CPU 架构: ${RAW_ARCH}（仅支持 arm64 与 x86_64）" 69 ;;
  esac
  PLATFORM_KEY="darwin-${ARCH}"

  if ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
    fail "无效的仓库名: $REPO" 2
  fi
  if [ -n "$VERSION" ]; then
    VERSION="${VERSION#v}"
    if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$'; then
      fail "无效的版本号: $VERSION" 2
    fi
  fi
  if [ -n "$EXPECTED_SHA256" ]; then
    EXPECTED_SHA256="$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f')"
    if ! printf '%s' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$'; then
      fail "无效的 --sha256（需 64 位十六进制）" 2
    fi
  fi
  if [ -n "$TARBALL" ] && [ -z "$EXPECTED_SHA256" ]; then
    fail "离线安装 --tarball 必须同时提供 --sha256 进行完整性校验" 2
  fi

  # 2. Locate Node.js >= 24.2.0
  find_node() {
    for cand in \
      "${NODE_BIN:-}" \
      "$(command -v node 2>/dev/null || true)" \
      "/opt/homebrew/bin/node" \
      "/usr/local/bin/node"; do
      if [ -n "$cand" ] && [ -x "$cand" ]; then
        if "$cand" -e "const [maj, min] = process.versions.node.split('.').map(Number); process.exit(maj > $MIN_NODE_MAJOR || (maj === $MIN_NODE_MAJOR && min >= $MIN_NODE_MINOR) ? 0 : 1);" >/dev/null 2>&1; then
          printf '%s' "$cand"
          return 0
        fi
      fi
    done
    return 1
  }

  NODE_EXE="$(find_node || true)"
  if [ -z "$NODE_EXE" ]; then
    fail "未找到满足要求的 Node.js（需要 >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0）。请先安装或升级 Node.js 24.2+ 后重试。" 1
  fi
  NODE_VER="$("$NODE_EXE" -p 'process.versions.node')"
  # The native addon has to match Node, which can be an Intel build on Apple Silicon.
  ARCH="$("$NODE_EXE" -p 'process.arch')"
  case "$ARCH" in
    arm64|x64) PLATFORM_KEY="darwin-${ARCH}" ;;
    *) fail "不支持的 Node.js 架构: ${ARCH}（仅支持 arm64 与 x64）" 69 ;;
  esac
  info "环境预检通过: macOS ($PLATFORM_KEY), Node.js v$NODE_VER ($NODE_EXE)"

  # 3. Private temp workspace
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tensa-install.XXXXXX")"
  chmod 700 "$WORK_DIR"

  compute_sha256() {
    if command -v shasum >/dev/null 2>&1; then
      shasum -a 256 "$1" | awk '{print tolower($1)}'
    else
      "$NODE_EXE" -e "const fs=require('node:fs'),c=require('node:crypto');console.log(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$1"
    fi
  }

  # 4. Acquire & verify tarball
  LOCAL_TARBALL=""
  if [ -n "$TARBALL" ]; then
    [ -f "$TARBALL" ] || fail "本地压缩包不存在: $TARBALL" 2
    # Copy into private temp dir to avoid external mutation between checks (Node also re-hashes in memory).
    LOCAL_TARBALL="$WORK_DIR/offline-release.tar.gz"
    cp "$TARBALL" "$LOCAL_TARBALL"
    chmod 600 "$LOCAL_TARBALL"
    ACTUAL_SHA="$(compute_sha256 "$LOCAL_TARBALL")"
    if [ "$ACTUAL_SHA" != "$EXPECTED_SHA256" ]; then
      fail "SHA-256 校验失败: 期望 ${EXPECTED_SHA256}，实际 ${ACTUAL_SHA}" 1
    fi
    info "离线发版包 SHA-256 校验通过"
  else
    command -v curl >/dev/null 2>&1 || fail "未找到 curl，无法在线下载发版包" 1
    if [ -n "${TENSA_RELEASE_BASE_URL:-}" ]; then
      BASE_URL="${TENSA_RELEASE_BASE_URL%/}"
    elif [ -n "$VERSION" ]; then
      BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"
    else
      BASE_URL="https://github.com/${REPO}/releases/latest/download"
    fi

    MANIFEST_FILE="$WORK_DIR/release-manifest.json"
    CHECKSUMS_FILE="$WORK_DIR/checksums.sha256"
    info "正在获取发布清单: ${BASE_URL}/release-manifest.json"
    if [ -n "${TENSA_RELEASE_BASE_URL:-}" ]; then
      curl -fsSL --max-time 60 "${BASE_URL}/release-manifest.json" -o "$MANIFEST_FILE" || fail "下载 release-manifest.json 失败" 1
      curl -fsSL --max-time 60 "${BASE_URL}/checksums.sha256" -o "$CHECKSUMS_FILE" || fail "下载 checksums.sha256 失败" 1
    else
      curl -fsSL --proto '=https' --tlsv1.2 --max-time 60 "${BASE_URL}/release-manifest.json" -o "$MANIFEST_FILE" || fail "下载 release-manifest.json 失败，请检查网络或版本号" 1
      curl -fsSL --proto '=https' --tlsv1.2 --max-time 60 "${BASE_URL}/checksums.sha256" -o "$CHECKSUMS_FILE" || fail "下载 checksums.sha256 失败" 1
    fi

    META_ENV="$("$NODE_EXE" - "$MANIFEST_FILE" "$CHECKSUMS_FILE" "$PLATFORM_KEY" "$VERSION" "$EXPECTED_SHA256" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [manifestPath, checksumsPath, platformKey, requestedVersion, overrideSha] = process.argv.slice(2);
const allowedHosts = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'objects-origin.githubusercontent.com'
]);
const loopback = h => h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (!manifest || manifest.schemaVersion !== 1 || !manifest.assets || !manifest.assets[platformKey]) {
  throw new Error('Invalid release manifest for ' + platformKey);
}
if (requestedVersion && manifest.version !== requestedVersion) {
  throw new Error(`Manifest version mismatch: expected ${requestedVersion}, got ${manifest.version}`);
}
const asset = manifest.assets[platformKey];
const expectedFile = `tensa-v${manifest.version}-${platformKey}.tar.gz`;
if (asset.file !== expectedFile) {
  throw new Error(`Unexpected release asset filename: ${asset.file}`);
}
const url = new URL(asset.url);
if (path.basename(url.pathname) !== asset.file) {
  throw new Error('Release asset URL basename mismatch');
}
const localOrigin = process.env.TENSA_RELEASE_BASE_URL ? new URL(process.env.TENSA_RELEASE_BASE_URL).origin : '';
const isLocal = loopback(url.hostname) && localOrigin && url.origin === localOrigin;
if (url.username || url.password || (!isLocal && (url.protocol !== 'https:' || url.port || !allowedHosts.has(url.hostname)))) {
  throw new Error('Refusing untrusted release asset URL: ' + asset.url);
}
const checksumText = fs.readFileSync(checksumsPath, 'utf8');
const matches = checksumText.split(/\r?\n/)
  .map(l => /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(l))
  .filter(m => m && m[2] === asset.file);
if (matches.length !== 1) throw new Error('Missing or ambiguous checksum for ' + asset.file);
const sumSha = matches[0][1].toLowerCase();
const expectedSha = String(asset.sha256 || '').toLowerCase();
if (!/^[0-9a-f]{64}$/.test(expectedSha) || sumSha !== expectedSha) {
  throw new Error('Manifest sha256 disagrees with checksums.sha256');
}
if (overrideSha && overrideSha !== expectedSha) throw new Error('--sha256 disagrees with release manifest');
process.stdout.write([manifest.version, asset.file, asset.url, expectedSha].join('\t'));
NODE
    )" || fail "校验发布清单失败" 1

    VERSION="$(printf '%s' "$META_ENV" | cut -f1)"
    ASSET_FILE="$(printf '%s' "$META_ENV" | cut -f2)"
    ASSET_URL="$(printf '%s' "$META_ENV" | cut -f3)"
    EXPECTED_SHA256="$(printf '%s' "$META_ENV" | cut -f4)"

    LOCAL_TARBALL="$WORK_DIR/$ASSET_FILE"
    info "正在下载 Tensa v${VERSION} (${PLATFORM_KEY})..."
    if [ -n "${TENSA_RELEASE_BASE_URL:-}" ]; then
      curl -fsSL --max-time 300 "$ASSET_URL" -o "$LOCAL_TARBALL" || fail "下载发版包失败: $ASSET_URL" 1
    else
      curl -fsSL --proto '=https' --tlsv1.2 --max-time 300 "$ASSET_URL" -o "$LOCAL_TARBALL" || fail "下载发版包失败: $ASSET_URL" 1
    fi
    chmod 600 "$LOCAL_TARBALL"
    ACTUAL_SHA="$(compute_sha256 "$LOCAL_TARBALL")"
    if [ "$ACTUAL_SHA" != "$EXPECTED_SHA256" ]; then
      fail "下载包 SHA-256 校验失败: 期望 ${EXPECTED_SHA256}，实际 ${ACTUAL_SHA}" 1
    fi
    info "SHA-256 校验通过: $ACTUAL_SHA"
  fi

  # 5. Check plugin ownership before handing an existing managed installation to
  # transactional upgrade using the exact verified archive and SHA-256 (never bypass via --skip-setup,
  # and never use `exec` so EXIT trap still cleans up WORK_DIR).
  EXISTING_CURRENT="$INSTALL_BASE/current"
  LAUNCH_AGENT_NEW="$HOME/Library/LaunchAgents/io.tensa.daemon.plist"
  LAUNCH_AGENT_OLD="$HOME/Library/LaunchAgents/local.agy-subagents.plist"
  # Decide before the bootstrap creates current. An existing service can also
  # belong to a development checkout or a pre-versioned installation.
  FIRST_SETUP=0
  if [ -z "$TARBALL" ] && [ -z "${CI:-}" ] && [ "$SKIP_SETUP" -eq 0 ] && [ "$AUTO" -eq 0 ] &&
     [ ! -e "$EXISTING_CURRENT" ] && [ ! -L "$EXISTING_CURRENT" ] &&
     [ ! -f "$LAUNCH_AGENT_NEW" ] && [ ! -f "$LAUNCH_AGENT_OLD" ]; then
    FIRST_SETUP=1
  fi
  if [ -x "$EXISTING_CURRENT/bin/tensa.mjs" ] && { [ -f "$LAUNCH_AGENT_NEW" ] || [ -f "$LAUNCH_AGENT_OLD" ]; }; then
    # Older transaction engines replace any symlink, including user installations.
    PLUGIN_LINK="$HOME/.gemini/config/plugins/tensa"
    if [ -L "$PLUGIN_LINK" ]; then
      "$NODE_EXE" - "$PLUGIN_LINK" "$INSTALL_BASE" <<'NODE' || fail "已保留 Antigravity 外部软链，升级已停止。请先备份并移走 ~/.gemini/config/plugins/tensa 后重试。" 1
const fs = require('node:fs'), path = require('node:path');
const [link, base] = process.argv.slice(2);
const dest = path.resolve(path.dirname(link), fs.readlinkSync(link));
const versions = path.join(base, 'versions');
if (dest !== path.resolve(base, 'current')) process.exit(1);
if (!fs.lstatSync(versions).isDirectory() ||
    path.dirname(fs.realpathSync(dest)) !== fs.realpathSync(versions) ||
    !fs.statSync(dest).isDirectory()) process.exit(1);
NODE
    fi
    info "检测到已安装的 Tensa 托管服务，交由内置事务升级引擎安全切换（复用已校验归档）..."
    if [ -n "$VERSION" ]; then
      "$NODE_EXE" "$EXISTING_CURRENT/bin/tensa.mjs" upgrade --from "$LOCAL_TARBALL" --version "$VERSION" --sha256 "$EXPECTED_SHA256"
    else
      "$NODE_EXE" "$EXISTING_CURRENT/bin/tensa.mjs" upgrade --from "$LOCAL_TARBALL" --sha256 "$EXPECTED_SHA256"
    fi
    if [ "$AUTO" -eq 1 ]; then
      "$NODE_EXE" "$EXISTING_CURRENT/bin/tensa.mjs" install --auto
    fi
    return 0
  fi

  # 6. Safe single-read Node bootstrap:
  # - Hash gzBytes in memory and verify against EXPECTED_SHA256 (zero TOCTOU)
  # - Full ustar security + collision validation matching release-verifier.mjs
  # - Extract into staging, normalize 0700/0600 permissions, pre-smoke CLI BEFORE publish
  # - Write .tensa-release.json ({ sha256, treeSha256, minSchemaVersion }) matching updater.mjs
  # - Freeze version dir (0555/0444), atomically swap current & owned CLI symlink
  # - Post-swap smoke test through installed symlink with automatic rollback on failure
  BOOTSTRAP_OUT="$("$NODE_EXE" - "$LOCAL_TARBALL" "$INSTALL_BASE" "$BIN_DIR" "$VERSION" "$EXPECTED_SHA256" "$NODE_EXE" <<'NODE'
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const [tarballPath, installBaseRaw, binDirRaw, expectedVersion, expectedSha256, nodeExe] = process.argv.slice(2);
const installBase = path.resolve(installBaseRaw);
const binDir = path.resolve(binDirRaw);
const METADATA_FILE = '.tensa-release.json';

function octal(field) {
  const s = field.toString('latin1');
  if (!/^ *[0-7]+[\0 ]*$/.test(s)) throw new Error('Invalid tar numeric field');
  return parseInt(s, 8);
}
function fieldText(field) {
  const end = field.indexOf(0);
  if (end >= 0 && field.subarray(end).some(Boolean)) throw new Error('Invalid tar text field');
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(end < 0 ? field : field.subarray(0, end));
}
function thawDir(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) return;
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    const cst = fs.lstatSync(child);
    if (cst.isDirectory()) thawDir(child);
  }
}
function removeDirSafe(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return;
  thawDir(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}
function freezeVersionDir(dir) {
  const st = fs.lstatSync(dir);
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(dir)) freezeVersionDir(path.join(dir, name));
    fs.chmodSync(dir, 0o555);
  } else if (st.isFile() && st.nlink === 1) {
    fs.chmodSync(dir, st.mode & 0o555);
  } else {
    throw new Error('Unsafe version entry');
  }
}
function moveVersion(from, to, onMoved) {
  try {
    fs.renameSync(from, to);
    if (onMoved) onMoved();
  } catch (err) {
    if (err.code !== 'EACCES' || !fs.lstatSync(from).isDirectory()) throw err;
    const mode = fs.lstatSync(from).mode & 0o777;
    fs.chmodSync(from, 0o755);
    try { fs.renameSync(from, to); } catch (e) { fs.chmodSync(from, mode); throw e; }
    if (onMoved) onMoved();
    fs.chmodSync(to, mode);
  }
}
function treeDigest(rootDir) {
  const hash = crypto.createHash('sha256');
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (dir === rootDir && name === METADATA_FILE) continue;
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) visit(p);
      else if (st.isFile() && st.nlink === 1) {
        hash.update(JSON.stringify([p.slice(rootDir.length), st.mode & 0o111, st.size]));
        hash.update(fs.readFileSync(p));
      } else {
        throw new Error('Unsafe version entry');
      }
    }
  }
  visit(rootDir);
  return hash.digest('hex');
}
function ownsCliLink(linkPath) {
  const st = fs.lstatSync(linkPath, { throwIfNoEntry: false });
  if (!st || !st.isSymbolicLink()) return false;
  const dest = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
  const root = path.dirname(path.dirname(dest));
  return dest === path.join(root, 'bin', 'tensa.mjs') && (
    root === path.resolve(installBase, 'current') ||
    path.dirname(root) === path.resolve(installBase, 'versions')
  );
}
function replaceLinkAtomic(linkPath, target) {
  if (target === null) {
    fs.rmSync(linkPath, { force: true });
    return;
  }
  const tmp = path.join(path.dirname(linkPath), `.${path.basename(linkPath)}.${process.pid}.${crypto.randomUUID()}`);
  fs.symlinkSync(target, tmp);
  try { fs.renameSync(tmp, linkPath); } finally { fs.rmSync(tmp, { force: true }); }
}
function runCliSmoke(binPath, expectedVer) {
  const res = spawnSync(nodeExe, [binPath, '--version', '--json'], {
    encoding: 'utf8',
    timeout: 15000
  });
  if (res.error) throw new Error(`CLI smoke spawn failed: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`CLI smoke exited ${res.status}: ${(res.stderr || res.stdout || '').trim()}`);
  }
  if ((res.stderr || '').trim().length > 0) {
    throw new Error(`CLI smoke emitted unexpected stderr: ${res.stderr.trim()}`);
  }
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch {
    throw new Error(`CLI smoke returned invalid JSON: ${res.stdout}`);
  }
  if (parsed?.version !== expectedVer) {
    throw new Error(`CLI smoke version mismatch: expected ${expectedVer}, got ${parsed?.version}`);
  }
}

// Single-read SHA-256 verification (zero TOCTOU)
const gzBytes = fs.readFileSync(tarballPath);
const actualSha = crypto.createHash('sha256').update(gzBytes).digest('hex');
if (!/^[0-9a-f]{64}$/.test(expectedSha256) || actualSha !== expectedSha256.toLowerCase()) {
  throw new Error(`In-memory SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`);
}

// Full ustar inspection with case-insensitive / NFD path collision checks
const tar = zlib.gunzipSync(gzBytes, { maxOutputLength: 256 * 1024 * 1024 + 2000 * 1024 + 65536 });
let offset = 0, count = 0, total = 0, rootSeen = false;
const seenPaths = new Map();
const expectedFiles = new Map();
while (offset + 512 <= tar.length) {
  const h = tar.subarray(offset, offset + 512);
  if (!h.some(Boolean)) break;
  if (++count > 2000) throw new Error('Too many tar entries');
  if (h.toString('latin1', 257, 263) !== 'ustar\0' ||
      octal(h.subarray(148, 156)) !== h.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 32 : b), 0)) {
    throw new Error('Invalid ustar header');
  }
  const type = h[156];
  const dir = type === 53;
  const size = octal(h.subarray(124, 136));
  if (![0, 48, 53].includes(type) || h.subarray(157, 257).some(Boolean) || (octal(h.subarray(100, 108)) & 0o7000) || (dir && size)) {
    throw new Error('Unsafe tar entry type or mode');
  }
  total += size;
  if (total > 256 * 1024 * 1024) throw new Error('Archive exceeds expansion limit');
  const prefix = fieldText(h.subarray(345, 500));
  let name = (prefix ? prefix + '/' : '') + fieldText(h.subarray(0, 100));
  if (dir) name = name.replace(/\/$/, '');
  name = name.replace(/^\.\//, '').normalize('NFC');
  if (dir && name === '.') {
    if (rootSeen) throw new Error('Conflicting tar path');
    rootSeen = true;
    offset += 512;
    continue;
  }
  const parts = name.split('/');
  if (/[\\\x00-\x1f\x7f]/.test(name) || parts.some(x => !x || x === '.' || x === '..')) {
    throw new Error('Unsafe tar path: ' + name);
  }
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join('/');
    const key = p.toUpperCase().normalize('NFD');
    const prior = seenPaths.get(key);
    const leaf = i === parts.length;
    if (prior && (prior.path !== p || !prior.dir || (leaf && (prior.explicit || !dir)))) {
      throw new Error('Conflicting tar path: ' + p);
    }
    if (!prior || leaf) seenPaths.set(key, { path: p, dir: !leaf || dir, explicit: leaf });
    if (seenPaths.size > 2000) throw new Error('Too many tar entries');
  }
  if (!dir) expectedFiles.set(name, size);
  offset += 512 + 512 * Math.ceil(size / 512);
}
if (!expectedFiles.size || offset + 1024 > tar.length || tar.subarray(offset).some(Boolean)) {
  throw new Error('Invalid tar archive end');
}

const versionsDir = path.join(installBase, 'versions');
fs.mkdirSync(versionsDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });

const stageDir = path.join(versionsDir, `.stage-${process.pid}-${crypto.randomUUID()}`);
fs.mkdirSync(stageDir, { mode: 0o700 });
let backupDir = null;
let backupMoved = false;
let targetVersionDir = null;
let targetPublished = false;
let oldCurrentTarget = null;
let hadOldCurrent = false;
let oldCliTarget = null;
let hadOldCli = false;
let publishedCurrent = false;
let publishedCli = false;

try {
  execFileSync('/usr/bin/tar', ['--no-same-permissions', '--no-same-owner', '-xzf', '-'], {
    cwd: stageDir,
    input: gzBytes,
    env: { COPYFILE_DISABLE: '1', LANG: 'en_US.UTF-8' }
  });

  // Audit extracted entries and normalize permissions to 0700/0600 matching verifyAndExtractTarball
  const remaining = new Map(expectedFiles);
  function audit(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir)) {
      const p = path.join(dir, entry);
      const st = fs.lstatSync(p);
      const name = prefix + entry.normalize('NFC');
      if (st.isDirectory()) {
        fs.chmodSync(p, 0o700);
        audit(p, name + '/');
      } else if (st.isFile() && st.nlink === 1 && remaining.get(name) === st.size) {
        fs.chmodSync(p, st.mode & 0o111 ? 0o700 : 0o600);
        remaining.delete(name);
      } else {
        throw new Error('Unsafe extracted entry: ' + name);
      }
    }
  }
  audit(stageDir);
  if (remaining.size) throw new Error('Incomplete tar extraction');

  const pkg = JSON.parse(fs.readFileSync(path.join(stageDir, 'package.json'), 'utf8'));
  const resolvedVersion = String(pkg.version || '').trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$/.test(resolvedVersion)) {
    throw new Error('Invalid package.json version inside archive');
  }
  if (expectedVersion && resolvedVersion !== expectedVersion) {
    throw new Error(`Archive version mismatch: expected ${expectedVersion}, got ${resolvedVersion}`);
  }

  // Validate build-manifest.json and extract minSchemaVersion (required for rollback compatibility)
  const buildManifestPath = path.join(stageDir, 'dist', 'build-manifest.json');
  if (!fs.existsSync(buildManifestPath)) {
    throw new Error('Archive missing dist/build-manifest.json');
  }
  const buildManifest = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8'));
  if (buildManifest.version !== resolvedVersion) {
    throw new Error(`build-manifest version mismatch: ${buildManifest.version} vs ${resolvedVersion}`);
  }
  const minSchemaVersion = buildManifest.minSchemaVersion;
  if (!Number.isSafeInteger(minSchemaVersion) || minSchemaVersion < 1) {
    throw new Error('Archive dist/build-manifest.json missing valid minSchemaVersion');
  }

  // Pre-publish CLI smoke test inside staging BEFORE swapping any symlinks or replacing versions/<ver>
  runCliSmoke(path.join(stageDir, 'bin', 'tensa.mjs'), resolvedVersion);

  // Write .tensa-release.json matching updater.mjs format and freeze version dir
  const treeSha256 = treeDigest(stageDir);
  fs.writeFileSync(
    path.join(stageDir, METADATA_FILE),
    JSON.stringify({ sha256: actualSha, treeSha256, minSchemaVersion }) + '\n',
    { mode: 0o600 }
  );
  freezeVersionDir(stageDir);

  targetVersionDir = path.join(versionsDir, resolvedVersion);
  if (fs.lstatSync(targetVersionDir, { throwIfNoEntry: false })) {
    backupDir = path.join(versionsDir, `.replaced-${resolvedVersion}-${process.pid}-${Date.now()}`);
    moveVersion(targetVersionDir, backupDir, () => { backupMoved = true; });
  }
  moveVersion(stageDir, targetVersionDir, () => { targetPublished = true; });

  const currentLink = path.join(installBase, 'current');
  const currentSt = fs.lstatSync(currentLink, { throwIfNoEntry: false });
  if (currentSt) {
    if (!currentSt.isSymbolicLink()) throw new Error(`Refusing to overwrite non-symlink: ${currentLink}`);
    hadOldCurrent = true;
    oldCurrentTarget = fs.readlinkSync(currentLink);
  }
  replaceLinkAtomic(currentLink, targetVersionDir);
  publishedCurrent = true;

  const cliLink = path.join(binDir, 'tensa');
  const desiredCliTarget = path.join(currentLink, 'bin', 'tensa.mjs');
  let cliLinked = false;
  let cliConflict = '';
  const cliSt = fs.lstatSync(cliLink, { throwIfNoEntry: false });
  if (!cliSt) {
    replaceLinkAtomic(cliLink, desiredCliTarget);
    cliLinked = true;
    publishedCli = true;
  } else if (ownsCliLink(cliLink)) {
    hadOldCli = true;
    oldCliTarget = fs.readlinkSync(cliLink);
    replaceLinkAtomic(cliLink, desiredCliTarget);
    cliLinked = true;
    publishedCli = true;
  } else if (cliSt.isSymbolicLink()) {
    cliConflict = `保留了现有的非 Tensa 软链 ${cliLink} -> ${fs.readlinkSync(cliLink)}`;
  } else {
    cliConflict = `保留了现有的非 Tensa 文件 ${cliLink}`;
  }

  // Final post-swap smoke test through installed symlink (rolls back completely on failure)
  const smokeBin = cliLinked ? cliLink : desiredCliTarget;
  runCliSmoke(smokeBin, resolvedVersion);

  // Inspect PATH and shadowing for accurate next-step guidance
  const canonical = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const pathDirs = typeof process.env.PATH === 'string'
    ? process.env.PATH.split(path.delimiter).filter(Boolean).map(d => path.resolve(d))
    : [];
  const binIdx = pathDirs.findIndex(d => canonical(d) === canonical(binDir));
  const checkDirs = binIdx < 0 ? pathDirs : pathDirs.slice(0, binIdx);
  const shadowedBy = checkDirs.map(d => path.join(d, 'tensa')).find(p => {
    try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
  }) || null;

  process.stdout.write(JSON.stringify({
    version: resolvedVersion,
    targetVersionDir,
    currentLink,
    cliLink,
    cliLinked,
    cliConflict,
    smokeBin,
    pathConfigured: binIdx >= 0,
    shadowedBy
  }));
} catch (err) {
  // Explicit state-gated rollback (never deletes untouched targetVersionDir if backup move failed)
  const rollbackErrors = [];
  try {
    if (publishedCli) {
      replaceLinkAtomic(path.join(binDir, 'tensa'), hadOldCli ? oldCliTarget : null);
    }
  } catch (re) { rollbackErrors.push('cliLink: ' + (re?.message || re)); }
  try {
    if (publishedCurrent) {
      replaceLinkAtomic(path.join(installBase, 'current'), hadOldCurrent ? oldCurrentTarget : null);
    }
  } catch (re) { rollbackErrors.push('current: ' + (re?.message || re)); }
  try {
    if (targetPublished && targetVersionDir && fs.lstatSync(targetVersionDir, { throwIfNoEntry: false })) {
      removeDirSafe(targetVersionDir);
    }
    if (backupMoved && backupDir && targetVersionDir && fs.lstatSync(backupDir, { throwIfNoEntry: false })) {
      moveVersion(backupDir, targetVersionDir);
    }
  } catch (re) { rollbackErrors.push('versionDir: ' + (re?.message || re)); }
  try { removeDirSafe(stageDir); } catch {}
  if (rollbackErrors.length) {
    process.stderr.write(`[tensa install] 警告: 自动回滚未完全成功: ${rollbackErrors.join('; ')}\n`);
  }
  throw err;
}
// Post-commit best-effort backup cleanup completely outside rollback try/catch
if (backupMoved && backupDir) {
  try { removeDirSafe(backupDir); } catch (cleanupErr) {
    process.stderr.write(`[tensa install] 警告: 清理旧版本备份目录失败 (${backupDir}): ${cleanupErr?.message || cleanupErr}\n`);
  }
}
NODE
  )" || fail "解压落盘、校验或原子切换软链失败（详见上方错误与回滚状态）" 1

  META_LINES="$("$NODE_EXE" - "$BOOTSTRAP_OUT" <<'NODE'
const o = JSON.parse(process.argv[2]);
const sq = String.fromCharCode(39);
const shQuote = s => sq + String(s).split(sq).join(sq + '\\' + sq + sq) + sq;
const usableBare = o.cliLinked && o.pathConfigured && !o.shadowedBy;
const cmdHint = usableBare ? 'tensa' : shQuote(o.smokeBin);
console.log([
  o.version,
  o.currentLink,
  o.cliLink,
  o.cliLinked ? '1' : '0',
  o.cliConflict || '',
  o.pathConfigured ? '1' : '0',
  o.shadowedBy || '',
  cmdHint
].join('\t'));
NODE
  )"

  INSTALLED_VER="$(printf '%s' "$META_LINES" | cut -f1)"
  CURRENT_LINK="$(printf '%s' "$META_LINES" | cut -f2)"
  CLI_LINK="$(printf '%s' "$META_LINES" | cut -f3)"
  CLI_LINKED="$(printf '%s' "$META_LINES" | cut -f4)"
  CLI_CONFLICT="$(printf '%s' "$META_LINES" | cut -f5)"
  PATH_CONFIGURED="$(printf '%s' "$META_LINES" | cut -f6)"
  SHADOWED_BY="$(printf '%s' "$META_LINES" | cut -f7)"
  CMD_HINT="$(printf '%s' "$META_LINES" | cut -f8)"

  if [ -n "$CLI_CONFLICT" ]; then
    warn "$CLI_CONFLICT"
  fi
  if [ -n "$SHADOWED_BY" ]; then
    warn "PATH 中更靠前的位置存在同名命令: ${SHADOWED_BY}（已遮蔽 ${CLI_LINK}）"
  fi

  info "Tensa v${INSTALLED_VER} 已安装至 ${INSTALL_BASE}/versions/${INSTALLED_VER}"
  info "当前版本软链: ${CURRENT_LINK}"
  if [ "$CLI_LINKED" = "1" ]; then
    info "CLI 软链已就绪: ${CLI_LINK} -> ${CURRENT_LINK}/bin/tensa.mjs"
  fi

  SETUP_RC=0
  if [ "$FIRST_SETUP" -eq 1 ]; then
    TENSA_FIRST_SETUP=1 "$NODE_EXE" "$CURRENT_LINK/bin/tensa.mjs" install --auto || {
      SETUP_RC=$?
      # 64 is the CLI's "no client selected" result. The verified CLI is installed.
      if [ "$SETUP_RC" -eq 64 ]; then
        SETUP_RC=0
        info "下一步：安装 Claude Code、Codex、Claude 桌面应用或 Antigravity 后，运行 $CMD_HINT install --auto"
        info "只用工作台可以运行 $CMD_HINT install --service-only"
      fi
    }
  elif [ "$AUTO" -eq 1 ]; then
    "$NODE_EXE" "$CURRENT_LINK/bin/tensa.mjs" install --auto || SETUP_RC=$?
  elif [ "$SKIP_SETUP" -eq 0 ]; then
    info "下一步建议："
    printf '  1. 注册服务与客户端：  %s install --auto\n' "$CMD_HINT"
    printf '  2. 仅启动后台守护进程：%s install --service-only\n' "$CMD_HINT"
    printf '  3. 运行环境自检：      %s doctor\n' "$CMD_HINT"
  fi

  if [ "$CLI_LINKED" = "1" ] && { [ "$PATH_CONFIGURED" != "1" ] || [ -n "$SHADOWED_BY" ]; }; then
    warn "请复制以下命令，让当前和新开的终端都能找到 tensa（先做这步，再运行上面的 tensa 命令）"
    USER_SHELL="${SHELL:-/bin/zsh}"
    case "${USER_SHELL##*/}" in
      fish) printf '%s\n' '  fish_add_path --move "$HOME/.local/bin"' ;;
      *)
        case "${USER_SHELL##*/}" in
          zsh) RC=.zshrc ;;
          bash)
            # A new .bash_profile would hide an existing .profile.
            RC=.bash_profile
            for f in .bash_profile .bash_login .profile; do
              if [ -f "$HOME/$f" ]; then RC=$f; break; fi
            done ;;
          *) RC=.profile ;;
        esac
        PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
        printf '%s\n' "  printf '\n%s\n' '$PATH_LINE' >> ~/$RC && $PATH_LINE"
        ;;
    esac
  fi
  return "$SETUP_RC"
}

main "$@"
