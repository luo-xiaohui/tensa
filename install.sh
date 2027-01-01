#!/bin/sh
set -eu

# Tensa macOS 0->1 Versioned Installer
# Usage:
#   curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
#   sh install.sh --version 1.0.0
#   sh install.sh --tarball /path/to/tensa-v1.0.0-darwin-arm64.tar.gz --sha256 <64-hex>

main() {
  umask 077
  REPO="${TENSA_RELEASE_REPO:-luo-xiaohui/tensa}"
  VERSION=""
  TARBALL=""
  EXPECTED_SHA256=""
  INSTALL_BASE="$HOME/.local/share/tensa"
  BIN_DIR="$HOME/.local/bin"
  unset TENSA_FIRST_SETUP TENSA_OFFLINE_INSTALL
  AUTO=0
  VERBOSE=0
  OPEN_MODE=""
  SKIP_SETUP=0
  MIN_NODE_MAJOR=24
  MIN_NODE_MINOR=2
  WORK_DIR=""

  norm_lang() {
    case "${1:-}" in
      [Zz][Hh]|[Zz][Hh][-_]*) printf 'zh-CN' ;;
      [Ee][Nn]|[Ee][Nn][-_]*) printf 'en' ;;
      *) return 1 ;;
    esac
  }

  read_settings_lang() {
    _data_dir="${TENSA_DATA_DIR:-$HOME/Library/Application Support/Tensa}"
    _sf="$_data_dir/state/settings.json"
    [ -f "$_sf" ] && [ -r "$_sf" ] || return 0
    _node_probe="$(command -v node 2>/dev/null || true)"
    if [ -n "$_node_probe" ] && [ -x "$_node_probe" ]; then
      "$_node_probe" -e '
        const fs = require("node:fs");
        try {
          const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) process.exit(0);
          const v = raw.global && typeof raw.global === "object" ? raw.global.uiLanguage : undefined;
          if (typeof v === "string" && v.trim()) process.stdout.write(v.trim());
          else process.stdout.write("zh-CN");
        } catch {}
      ' "$_sf" 2>/dev/null || true
      return 0
    fi
    if grep -q '"uiLanguage"' "$_sf" 2>/dev/null; then
      _raw="$(sed -n 's/.*"uiLanguage"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$_sf" | head -n 1)"
      printf '%s' "$_raw"
    elif grep -q '{' "$_sf" 2>/dev/null; then
      printf 'zh-CN'
    fi
  }

  detect_lang() {
    norm_lang "${TENSA_LANG:-}" && return 0
    norm_lang "$(read_settings_lang)" && return 0
    _saw_non_c=0
    for _env_val in "${LC_ALL:-}" "${LC_MESSAGES:-}" "${LANG:-}"; do
      case "$_env_val" in
        ''|[Cc]|[Cc].*|[Pp][Oo][Ss][Ii][Xx]) continue ;;
      esac
      _saw_non_c=1
      norm_lang "$_env_val" && return 0
    done
    if [ "$_saw_non_c" -eq 0 ] && [ "$(uname -s 2>/dev/null || true)" = "Darwin" ]; then
      _apple="$(defaults read -g AppleLanguages 2>/dev/null | sed -n 's/^[[:space:]]*"\{0,1\}\([A-Za-z][A-Za-z0-9_-]*\)"\{0,1\},\{0,1\}[[:space:]]*$/\1/p' | head -n 1 || true)"
      norm_lang "$_apple" && return 0
    fi
    printf 'en'
  }

  INSTALL_LANG="$(detect_lang)"

  usage() {
    if [ "$INSTALL_LANG" = "zh-CN" ]; then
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
  --open / --no-open    安装后打开或不打开工作台
  --verbose             显示安装详情
  --auto                安装完成后接入检测到的客户端（首次在线安装默认启用，CI 除外）
  --skip-setup          只装文件并自检，不接入应用、不显示引导（已有托管服务时仍走事务升级）
  -h, --help            显示此帮助信息
EOF
    else
      cat <<'EOF'
Tensa installer (macOS versioned layout)

Usage:
  curl -fsSL https://github.com/luo-xiaohui/tensa/releases/latest/download/install.sh | sh
  sh install.sh [--version <ver>] [--tarball <path> --sha256 <hex>] [options]

Options:
  --version <ver>       Install a specific version (for example 1.0.0 or v1.0.0)
  --tarball <path>      Install offline from a local release archive (requires --sha256)
  --sha256 <hex>        Release archive SHA-256 checksum (64 hex characters)
  --repo <owner/repo>   GitHub repository (default: luo-xiaohui/tensa)
  --open / --no-open    Open or skip the Workbench after setup
  --verbose             Show installation details
  --auto                Connect detected clients after install (default on first online install outside CI)
  --skip-setup          Install and check the files only: connect no apps, show no setup guidance (existing managed installs still upgrade transactionally)
  -h, --help            Show this help message
EOF
    fi
  }

  fail() {
    if [ "$INSTALL_LANG" = "zh-CN" ]; then
      printf '[tensa install] 错误: %s\n' "$1" >&2
    else
      printf '[tensa install] Error: %s\n' "$2" >&2
    fi
    exit "${3:-1}"
  }

  info() {
    if [ "$INSTALL_LANG" = "zh-CN" ]; then
      printf '[tensa install] %s\n' "$1"
    else
      printf '[tensa install] %s\n' "$2"
    fi
  }

  warn() {
    if [ "$INSTALL_LANG" = "zh-CN" ]; then
      printf '[tensa install] 警告: %s\n' "$1" >&2
    else
      printf '[tensa install] Warning: %s\n' "$2" >&2
    fi
  }

  cleanup() {
    if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ]; then
      rm -rf "$WORK_DIR"
    fi
  }

  trap 'rc=$?; trap - EXIT; cleanup; exit "$rc"' EXIT
  trap 'trap - EXIT; cleanup; exit 129' HUP
  trap 'trap - EXIT; cleanup; exit 130' INT
  trap 'trap - EXIT; cleanup; exit 143' TERM

  if [ "${TENSA_HOME+x}" = x ] || [ "${TENSA_BIN_DIR+x}" = x ]; then
    fail \
      "当前版本不支持环境变量 TENSA_HOME 或 TENSA_BIN_DIR，安装路径固定为 ~/.local/share/tensa 与 ~/.local/bin。" \
      "TENSA_HOME and TENSA_BIN_DIR are not supported in this version; install paths are fixed at ~/.local/share/tensa and ~/.local/bin." \
      2
  fi

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        [ "$#" -ge 2 ] || fail "--version 需要提供版本号" "--version requires a version number" 2
        VERSION="$2"
        shift 2
        ;;
      --tarball)
        [ "$#" -ge 2 ] || fail "--tarball 需要提供文件路径" "--tarball requires a file path" 2
        TARBALL="$2"
        shift 2
        ;;
      --sha256)
        [ "$#" -ge 2 ] || fail "--sha256 需要提供 64 位 SHA-256" "--sha256 requires a 64-character hex digest" 2
        EXPECTED_SHA256="$2"
        shift 2
        ;;
      --repo)
        [ "$#" -ge 2 ] || fail "--repo 需要提供 owner/repo" "--repo requires owner/repo" 2
        REPO="$2"
        shift 2
        ;;
      --install-base|--bin-dir)
        fail \
          "当前版本不支持自定义 ${1}，安装路径固定为 ~/.local/share/tensa 与 ~/.local/bin。" \
          "Custom ${1} is not supported in this version; install paths are fixed at ~/.local/share/tensa and ~/.local/bin." \
          2
        ;;
      --verbose) VERBOSE=1; shift ;;
      --open|--no-open)
        [ -z "$OPEN_MODE" ] || [ "$OPEN_MODE" = "$1" ] || fail "请只选一种打开方式。" "Choose either --open or --no-open." 2
        OPEN_MODE="$1"
        shift ;;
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
        fail "未知参数: ${1}（使用 --help 查看用法）" "Unknown option: ${1} (run with --help for usage)" 2
        ;;
    esac
  done

  if [ "$OPEN_MODE" = --open ] && [ "$SKIP_SETUP" -eq 1 ]; then
    fail "要打开工作台，请去掉 --skip-setup。" "Remove --skip-setup to open the Workbench." 2
  fi
  if [ "$AUTO" -eq 1 ] && [ "$SKIP_SETUP" -eq 1 ]; then
    fail "--auto 与 --skip-setup 互斥" "--auto and --skip-setup cannot be used together" 2
  fi

  # 1. Platform, macOS version (>= 14.0) & architecture preflight
  OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
  if [ "$OS_NAME" != "Darwin" ]; then
    fail \
      "Tensa 桌面托管安装目前仅支持 macOS（当前平台: ${OS_NAME}）。Linux 支持纯 JS 构建、可移植测试、status、doctor 与 update-check。" \
      "Tensa managed desktop installation is only supported on macOS (current platform: ${OS_NAME}). Linux supports JS builds, portable tests, status, doctor, and update-check." \
      69
  fi

  MACOS_VER="$(/usr/bin/sw_vers -productVersion 2>/dev/null || true)"
  MACOS_MAJOR="${MACOS_VER%%.*}"
  case "$MACOS_MAJOR" in
    ''|*[!0-9]*)
      fail \
        "无法解析当前 macOS 版本（需要 macOS 14.0 及以上，实际: ${MACOS_VER:-unknown}）。" \
        "Could not parse the current macOS version (requires macOS 14.0 or later, found: ${MACOS_VER:-unknown})." \
        69
      ;;
  esac
  if [ "$MACOS_MAJOR" -lt 14 ]; then
    fail \
      "Tensa 需要 macOS 14.0 及以上版本（当前版本: ${MACOS_VER}）。" \
      "Tensa requires macOS 14.0 or later (current version: ${MACOS_VER})." \
      69
  fi

  RAW_ARCH="$(uname -m 2>/dev/null || echo unknown)"
  case "$RAW_ARCH" in
    arm64|aarch64) ARCH="arm64" ;;
    x86_64)
      ARCH="x64"
      if [ "$(/usr/sbin/sysctl -in hw.optional.arm64 2>/dev/null || true)" = 1 ]; then ARCH="arm64"; fi ;;
    *)
      fail \
        "不支持的 CPU 架构: ${RAW_ARCH}（仅支持 arm64 与 x86_64）" \
        "Unsupported CPU architecture: ${RAW_ARCH} (only arm64 and x86_64 are supported)" \
        69
      ;;
  esac
  PLATFORM_KEY="darwin-${ARCH}"

  if ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
    fail "无效的仓库名: $REPO" "Invalid repository name: $REPO" 2
  fi
  if [ -n "$VERSION" ]; then
    VERSION="${VERSION#v}"
    if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$'; then
      fail "无效的版本号: $VERSION" "Invalid version number: $VERSION" 2
    fi
  fi
  if [ -n "$EXPECTED_SHA256" ]; then
    EXPECTED_SHA256="$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f')"
    if ! printf '%s' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$'; then
      fail "无效的 --sha256（需 64 位十六进制）" "Invalid --sha256 (expected 64 hex characters)" 2
    fi
  fi
  if [ -n "$TARBALL" ] && [ -z "$EXPECTED_SHA256" ]; then
    fail \
      "离线安装 --tarball 必须同时提供 --sha256 进行完整性校验" \
      "Offline install with --tarball requires --sha256 for integrity verification" \
      2
  fi

  # Keep temporary files on the destination volume for an atomic directory rename.
  EXISTING_CURRENT="$INSTALL_BASE/current"
  LAUNCH_AGENT_NEW="$HOME/Library/LaunchAgents/io.tensa.daemon.plist"
  LAUNCH_AGENT_OLD="$HOME/Library/LaunchAgents/local.agy-subagents.plist"
  DATA_DIR="${TENSA_DATA_DIR:-${AGY_SUBAGENTS_DATA_DIR:-$HOME/Library/Application Support/Tensa}}"
  RECORD="$DATA_DIR/state/universal-install.json"
  INTENT="$INSTALL_BASE/first-setup.json"
  SERVICE=""
  if [ -f "$LAUNCH_AGENT_NEW" ]; then SERVICE="$LAUNCH_AGENT_NEW"
  elif [ -f "$LAUNCH_AGENT_OLD" ]; then SERVICE="$LAUNCH_AGENT_OLD"; fi
  if [ "$OPEN_MODE" = --open ] && [ -z "$SERVICE" ]; then AUTO=1; fi
  FIRST_SETUP=0
  DEFER_SETUP=0
  if [ -L "$INTENT" ]; then
    fail "请检查并移走 $INTENT 的链接后重试。" "Check and move the link at $INTENT before retrying."
  fi
  if [ "$SKIP_SETUP" = 0 ] && { [ -f "$INTENT" ] || { [ ! -e "$EXISTING_CURRENT" ] && [ ! -L "$EXISTING_CURRENT" ] &&
      [ -z "$SERVICE" ] && [ ! -e "$RECORD" ] && [ ! -e "$DATA_DIR/state/service.json" ] &&
      [ ! -e "$HOME/.gemini/antigravity/plugin_data/agy-subagents/state/universal-install.json" ]; }; }; then
    if [ "$AUTO" = 1 ]; then
      FIRST_SETUP=1
    elif [ -f "$INTENT" ] && [ "$(/usr/bin/plutil -extract auto raw -o - "$INTENT" 2>/dev/null || true)" = false ]; then
      DEFER_SETUP=1
    elif [ -n "$TARBALL" ]; then
      [ ! -f "$INTENT" ] || fail "上次首装尚未完成。请加 --auto 继续安装。" "First setup is unfinished. Retry with --auto to continue."
      DEFER_SETUP=1
    elif [ -z "${CI:-}" ]; then
      FIRST_SETUP=1
    fi
  fi

  check_dir() {
    mkdir -p "$1" && _probe="$(mktemp -d "$1/.tensa-check.XXXXXX")" && rmdir "$_probe" ||
      fail "无法写入 $1。请检查文件夹权限和可用空间后重试。" "Cannot write to $1. Check folder permissions and available space, then try again."
  }
  check_dir "$INSTALL_BASE"
  check_dir "$INSTALL_BASE/versions"
  check_dir "$BIN_DIR"
  if [ "$FIRST_SETUP" -eq 1 ] || [ "$AUTO" -eq 1 ] || [ -n "$SERVICE" ]; then
    check_dir "$DATA_DIR/state"
    check_dir "$HOME/Library/LaunchAgents"
  fi
  WORK_DIR="$(mktemp -d "$INSTALL_BASE/.install.XXXXXX")"
  chmod 700 "$WORK_DIR"
  printf '%s\n' "$$" > "$WORK_DIR/.pid"
  # Reap private workspaces only after a day and after the installer exits.
  for old in "$INSTALL_BASE"/.install.??????; do
    [ -d "$old" ] && [ ! -L "$old" ] && [ -O "$old" ] || continue
    [ "$(/usr/bin/stat -f %Lp "$old")" = 700 ] || continue
    modified=$(/usr/bin/stat -f %m "$old") || continue
    [ $(($(date +%s) - modified)) -gt 86400 ] || continue
    if [ -e "$old/.pid" ]; then
      [ -f "$old/.pid" ] && [ ! -L "$old/.pid" ] || continue
      pid=$(cat "$old/.pid") || continue
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      kill -0 "$pid" 2>/dev/null && continue
    fi
    rm -rf "$old" || true
  done

  compute_sha256() {
    /usr/bin/shasum -a 256 "$1" | awk '{print tolower($1)}'
  }

  usable_node() {
    [ -f "$1" ] && [ -x "$1" ] &&
      "$1" -e "const [maj,min]=process.versions.node.split('.').map(Number); process.exit(maj > $MIN_NODE_MAJOR || (maj === $MIN_NODE_MAJOR && min >= $MIN_NODE_MINOR) ? 0 : 1)" >/dev/null 2>&1
  }
  find_node() {
    for cand in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
      if usable_node "$cand"; then printf '%s' "$cand"; return 0; fi
    done
    nvm_root="${NVM_DIR:-$HOME/.nvm}/versions/node"
    for version in $(
      for dir in "$nvm_root"/v*; do printf '%s\n' "${dir##*/}"; done |
        grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | cut -c2- | sort -t. -k1,1nr -k2,2nr -k3,3nr
    ); do
      cand="$nvm_root/v$version/bin/node"
      if usable_node "$cand"; then printf '%s' "$cand"; return 0; fi
    done
    return 1
  }
  read_field() {
    [ -f "$1" ] && [ ! -L "$1" ] && /usr/bin/plutil -extract "$2" raw -o - "$1" 2>/dev/null
  }
  # Verify the offline payload before publishing its companion runtime.
  LOCAL_TARBALL=""
  if [ -n "$TARBALL" ]; then
    [ -f "$TARBALL" ] || fail "请检查本地安装包的路径 $TARBALL" "Check the path to the local archive $TARBALL" 2
    LOCAL_TARBALL="$WORK_DIR/offline-release.tar.gz"
    cp "$TARBALL" "$LOCAL_TARBALL" || fail "请检查安装包的读取权限和可用空间。" "Check read access to the archive and free space."
    chmod 600 "$LOCAL_TARBALL"
    [ "$(compute_sha256 "$LOCAL_TARBALL")" = "$EXPECTED_SHA256" ] ||
      fail "安装包 SHA-256 校验失败。请重新下载并核对校验值。" "Archive SHA-256 verification failed. Download the archive again and check its checksum."
  fi

  NODE_VERSION=24.24.0
  NODE_ROOT="node-v$NODE_VERSION-$PLATFORM_KEY"
  NODE_ARCHIVE="$NODE_ROOT.tar.xz"
  case "$ARCH" in
    arm64) NODE_SHA=b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960 ;;
    x64) NODE_SHA=9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862 ;;
  esac
  MANAGED_NODE="$INSTALL_BASE/runtime/bin/node"
  fetch_node() {
    for origin in https://nodejs.org/dist https://npmmirror.com/mirrors/node; do
      if curl -q -fsL --proto '=https' --tlsv1.2 --connect-timeout 10 --max-time 180 \
          "$origin/v$NODE_VERSION/$NODE_ARCHIVE" -o "$WORK_DIR/node.tar.xz"; then
        return 0
      else
        case "$?" in
          5|6|7|16|18|22|28|35|52|55|56|92) ;;
          *) fail "下载失败，请检查网络、证书和可用空间后重试。" "Download failed. Check your connection, certificates and free space, then retry." ;;
        esac
      fi
    done
    return 1
  }
  publish_node() {
    [ "$(compute_sha256 "$WORK_DIR/node.tar.xz")" = "$NODE_SHA" ] ||
      fail "$NODE_ARCHIVE 校验失败，安装已停止。请从 nodejs.org 重新下载。" "$NODE_ARCHIVE failed SHA-256 verification. Download it again from nodejs.org."
    _stage="$WORK_DIR/$NODE_ROOT"
    /usr/bin/tar -xf "$WORK_DIR/node.tar.xz" -C "$WORK_DIR" "$NODE_ROOT/bin/node" "$NODE_ROOT/LICENSE" &&
      [ -f "$_stage/LICENSE" ] && [ -f "$_stage/bin/node" ] && [ ! -L "$_stage/bin/node" ] &&
      [ "$("$_stage/bin/node" -p 'process.versions.node+"-"+process.arch')" = "$NODE_VERSION-$ARCH" ] ||
      fail "无法解开 $NODE_ARCHIVE。请检查可用空间后重试。" "Could not unpack $NODE_ARCHIVE. Check free space and try again."
    chmod 700 "$_stage" "$_stage/bin" "$_stage/bin/node"
    printf '%s\n' "$NODE_SHA" > "$_stage/archive.sha256"
    compute_sha256 "$_stage/bin/node" > "$_stage/node.sha256"
    [ ! -e "$INSTALL_BASE/runtime" ] && [ ! -L "$INSTALL_BASE/runtime" ] && mv "$_stage" "$INSTALL_BASE/runtime" ||
      fail "无法保存运行文件。请检查 $INSTALL_BASE/runtime 后重试。" "Cannot save the runtime. Check $INSTALL_BASE/runtime and try again."
    NODE_EXE="$MANAGED_NODE"
  }

  NODE_EXE="${NODE_BIN:-}"
  if [ -z "$NODE_EXE" ] && { [ -n "$SERVICE" ] || [ -f "$RECORD" ]; } &&
     { [ -e "$EXISTING_CURRENT" ] || [ -L "$EXISTING_CURRENT" ]; }; then
    NODE_EXE="$(read_field "$RECORD" runtime.node || true)"
    case "$NODE_EXE" in /*/node) usable_node "$NODE_EXE" || NODE_EXE="" ;; *) NODE_EXE="" ;; esac
    if [ -z "$NODE_EXE" ]; then NODE_EXE="$(read_field "$SERVICE" ProgramArguments.0 || true)"; fi
    case "$NODE_EXE" in
      /*/node) ;;
      *) fail "找不到原有的 Node。请用 NODE_BIN 指定原来的路径后重试。" "Cannot locate the previous Node. Set NODE_BIN to its path and try again." ;;
    esac
  elif [ -z "$NODE_EXE" ] && [ -f "$INTENT" ] && [ -L "$EXISTING_CURRENT" ]; then
    NODE_EXE="$(read_field "$EXISTING_CURRENT/.tensa-release.json" runtime.node || true)"
    case "$NODE_EXE" in /*/node) ;; *) NODE_EXE="" ;; esac
  fi
  if [ -z "$NODE_EXE" ] && [ -f "$MANAGED_NODE" ] && [ ! -L "$MANAGED_NODE" ] &&
     [ ! -L "$INSTALL_BASE/runtime" ] && [ ! -L "$INSTALL_BASE/runtime/bin" ] &&
     [ -f "$INSTALL_BASE/runtime/archive.sha256" ] &&
     [ "$(cat "$INSTALL_BASE/runtime/archive.sha256")" = "$NODE_SHA" ] &&
     [ -f "$INSTALL_BASE/runtime/node.sha256" ] &&
     [ "$(compute_sha256 "$MANAGED_NODE")" = "$(cat "$INSTALL_BASE/runtime/node.sha256")" ]; then
    NODE_EXE="$MANAGED_NODE"
  fi
  if [ -z "$NODE_EXE" ]; then
    if [ -n "$TARBALL" ]; then
      _side="$(dirname "$TARBALL")/$NODE_ARCHIVE"
      if [ -f "$_side" ]; then
        cp "$_side" "$WORK_DIR/node.tar.xz" || fail "请检查 $_side 的读取权限。" "Check read access to $_side."
        publish_node
      fi
    else
      info "正在准备运行文件…" "Preparing Tensa…"
      if fetch_node; then publish_node; fi
    fi
    if [ -z "$NODE_EXE" ]; then
      NODE_EXE="$(find_node || true)"
      [ -n "$NODE_EXE" ] || fail \
        "请将 $NODE_ARCHIVE 和 Tensa 安装包放在同一目录，用 --tarball 和 --sha256 离线安装，或先安装 Node 24.2+。" \
        "Place $NODE_ARCHIVE beside the Tensa archive and retry offline with --tarball and --sha256, or install Node 24.2+."
    fi
  fi
  usable_node "$NODE_EXE" || fail "无法运行 $NODE_EXE。请恢复它，或用 NODE_BIN 指定 Node 24.2+ 后重试。" "Cannot run $NODE_EXE. Restore it or set NODE_BIN to Node 24.2+ and retry."
  # Match stableNodePath before the JS bundle is available.
  NODE_EXE="$("$NODE_EXE" -p '
    const fs = require("node:fs");
    const real = fs.realpathSync(process.execPath);
    ["/opt/homebrew/bin/node", "/usr/local/bin/node", process.argv[1]].find(p => {
      try { return p.startsWith("/") && p.endsWith("/node") && fs.realpathSync(p) === real; }
      catch { return false; }
    }) || process.execPath' "$NODE_EXE")"
  if [ -n "${NODE_BIN:-}" ]; then export NODE_BIN="$NODE_EXE"; fi
  NODE_VER="$("$NODE_EXE" -p 'process.versions.node')"
  ARCH="$("$NODE_EXE" -p 'process.arch')"
  case "$ARCH" in
    arm64|x64) PLATFORM_KEY="darwin-$ARCH" ;;
    *) fail "请使用 arm64 或 x64 版 Node。" "Use an arm64 or x64 Node build." 69 ;;
  esac
  if [ "$VERBOSE" -eq 1 ]; then info "Node $NODE_VER ($NODE_EXE)" "Node $NODE_VER ($NODE_EXE)"; fi
  if [ -n "$TARBALL" ]; then export TENSA_OFFLINE_INSTALL=1; fi
  if [ "$FIRST_SETUP" -eq 1 ] || [ "$DEFER_SETUP" = 1 ]; then
    export TENSA_FIRST_SETUP=1
    if [ ! -f "$INTENT" ]; then
      automatic=true
      if [ "$DEFER_SETUP" = 1 ]; then automatic=false; fi
      printf '{"phase":"preparing","id":"%s","auto":%s}\n' "$(/usr/bin/uuidgen)" "$automatic" > "$WORK_DIR/intent"
      chmod 600 "$WORK_DIR/intent"
      ln "$WORK_DIR/intent" "$INTENT" || fail "请稍后重新安装。" "Another installation started. Retry in a moment."
    fi
  elif [ "$SKIP_SETUP" -eq 1 ] && [ -f "$INTENT" ]; then
    if [ "$(read_field "$INTENT" phase || true)" = writing ]; then
      fail "上次安装正在写入应用配置。请去掉 --skip-setup 重试。" "Setup was interrupted while saving app settings. Retry without --skip-setup."
    fi
    rm -f "$INTENT"
  fi

  setup_apps() {
    set -- install --auto
    if [ "$VERBOSE" -eq 1 ]; then set -- "$@" --verbose; fi
    if [ -n "$OPEN_MODE" ]; then set -- "$@" "$OPEN_MODE"; fi
    "$NODE_EXE" "$EXISTING_CURRENT/bin/tensa.mjs" "$@" || return $?
    rm -f "$INTENT"
  }

  # A verified first setup can have published the service plist before its
  # manifest. Finish that exact build before asking an upgrader to own it.
  if [ "$FIRST_SETUP" -eq 1 ] && [ -x "$EXISTING_CURRENT/bin/tensa.mjs" ] &&
     [ -L "$EXISTING_CURRENT" ] && [ -L "$BIN_DIR/tensa" ] &&
     [ "$(read_field "$INTENT" id || true)" = "$(read_field "$EXISTING_CURRENT/.tensa-release.json" setupId || echo missing)" ] &&
     [ -z "$VERSION" ] && [ -z "$TARBALL" ]; then
    setup_apps
    return 0
  fi

  # 4. Acquire the online release
  if [ -z "$TARBALL" ]; then
    command -v curl >/dev/null 2>&1 || fail "未找到 curl，无法在线下载发版包" "curl not found; cannot download release archive" 1
    if [ -n "${TENSA_RELEASE_BASE_URL:-}" ]; then
      BASE_URL="${TENSA_RELEASE_BASE_URL%/}"
    elif [ -n "$VERSION" ]; then
      BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"
    else
      BASE_URL="https://github.com/${REPO}/releases/latest/download"
    fi

    MANIFEST_FILE="$WORK_DIR/release-manifest.json"
    CHECKSUMS_FILE="$WORK_DIR/checksums.sha256"
    [ "$VERBOSE" -eq 0 ] || info "正在检查版本…" "Checking the version…"
    if [ -n "${TENSA_RELEASE_BASE_URL:-}" ]; then
      curl -fsSL --max-time 60 "${BASE_URL}/release-manifest.json" -o "$MANIFEST_FILE" || fail "下载版本信息失败。请检查网络后重试。" "Check your connection and retry downloading release information." 1
      curl -fsSL --max-time 60 "${BASE_URL}/checksums.sha256" -o "$CHECKSUMS_FILE" || fail "下载校验文件失败。请检查网络后重试。" "Check your connection and retry downloading the checksums." 1
    else
      curl -fsSL --proto '=https' --tlsv1.2 --max-time 60 "${BASE_URL}/release-manifest.json" -o "$MANIFEST_FILE" || fail "下载 release-manifest.json 失败，请检查网络或版本号" "Failed to download release-manifest.json; check your network or version" 1
      curl -fsSL --proto '=https' --tlsv1.2 --max-time 60 "${BASE_URL}/checksums.sha256" -o "$CHECKSUMS_FILE" || fail "下载校验文件失败。请检查网络后重试。" "Check your connection and retry downloading the checksums." 1
    fi

    if [ "$VERBOSE" -eq 1 ]; then exec 3>&2; else exec 3>/dev/null; fi
    META_ENV="$("$NODE_EXE" - "$MANIFEST_FILE" "$CHECKSUMS_FILE" "$PLATFORM_KEY" "$VERSION" "$EXPECTED_SHA256" 2>&3 <<'NODE'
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
    )" || fail "版本信息校验失败，请核对版本号后重新下载。" "Verify the version number and download the release again." 1

    exec 3>&-
    VERSION="$(printf '%s' "$META_ENV" | cut -f1)"
    ASSET_FILE="$(printf '%s' "$META_ENV" | cut -f2)"
    ASSET_URL="$(printf '%s' "$META_ENV" | cut -f3)"
    EXPECTED_SHA256="$(printf '%s' "$META_ENV" | cut -f4)"

    LOCAL_TARBALL="$WORK_DIR/$ASSET_FILE"
    info \
      "正在下载 Tensa v${VERSION} (${PLATFORM_KEY})..." \
      "Downloading Tensa v${VERSION} (${PLATFORM_KEY})..."
    if [ -n "${TENSA_RELEASE_BASE_URL:-}" ]; then
      curl -fsSL --max-time 300 "$ASSET_URL" -o "$LOCAL_TARBALL" || fail "下载失败。请检查网络后重试，或用 --tarball 离线安装。" "Check your connection and try again, or install offline with --tarball." 1
    else
      curl -fsSL --proto '=https' --tlsv1.2 --max-time 300 "$ASSET_URL" -o "$LOCAL_TARBALL" || fail "下载失败。请检查网络后重试，或用 --tarball 离线安装。" "Check your connection and try again, or install offline with --tarball." 1
    fi
    chmod 600 "$LOCAL_TARBALL"
    ACTUAL_SHA="$(compute_sha256 "$LOCAL_TARBALL")"
    if [ "$ACTUAL_SHA" != "$EXPECTED_SHA256" ]; then
      fail \
        "下载包 SHA-256 校验失败: 期望 ${EXPECTED_SHA256}，实际 ${ACTUAL_SHA}" \
        "Downloaded archive SHA-256 mismatch: expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA}" \
        1
    fi
    [ "$VERBOSE" -eq 0 ] || info "SHA-256 校验通过: $ACTUAL_SHA" "SHA-256 verified: $ACTUAL_SHA"
  fi

  # 5. Check plugin ownership before handing an existing managed installation to
  # transactional upgrade using the exact verified archive and SHA-256 (never bypass via --skip-setup,
  # and never use `exec` so EXIT trap still cleans up WORK_DIR).
  if [ -x "$EXISTING_CURRENT/bin/tensa.mjs" ] && { [ -f "$LAUNCH_AGENT_NEW" ] || [ -f "$LAUNCH_AGENT_OLD" ]; }; then
    # Older transaction engines replace any symlink, including user installations.
    PLUGIN_LINK="$HOME/.gemini/config/plugins/tensa"
    if [ -L "$PLUGIN_LINK" ]; then
      "$NODE_EXE" - "$PLUGIN_LINK" "$INSTALL_BASE" <<'NODE' || fail "已保留 Antigravity 外部软链，升级已停止。请先备份并移走 ~/.gemini/config/plugins/tensa 后重试。" "Preserved external Antigravity symlink; upgrade stopped. Back up and move ~/.gemini/config/plugins/tensa, then try again." 1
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
    if [ "$FIRST_SETUP" -eq 1 ]; then
      if [ "$(read_field "$INTENT" id || true)" = "$(read_field "$EXISTING_CURRENT/.tensa-release.json" setupId || echo missing)" ]; then
        setup_apps
        if [ "$(read_field "$EXISTING_CURRENT/.tensa-release.json" sha256 || true)" = "$EXPECTED_SHA256" ]; then return 0; fi
        AUTO=0
        unset TENSA_FIRST_SETUP
      else
        fail "安装记录和当前版本不匹配。请先检查安装目录。" "Setup belongs to another build. Check your installation directory."
      fi
    fi
    info "正在更新 Tensa…" "Updating Tensa…"
    if [ -n "$VERSION" ]; then
      "$NODE_EXE" "$EXISTING_CURRENT/bin/tensa.mjs" upgrade --from "$LOCAL_TARBALL" --version "$VERSION" --sha256 "$EXPECTED_SHA256"
    else
      "$NODE_EXE" "$EXISTING_CURRENT/bin/tensa.mjs" upgrade --from "$LOCAL_TARBALL" --sha256 "$EXPECTED_SHA256"
    fi
    if [ "$AUTO" -eq 1 ]; then
      setup_apps
    elif [ "$OPEN_MODE" = --open ]; then
      "$NODE_EXE" "$EXISTING_CURRENT/bin/tensa.mjs" open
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
  BOOTSTRAP_OUT="$(TENSA_INSTALL_VERBOSE="$VERBOSE" TENSA_INSTALL_LANG="$INSTALL_LANG" "$NODE_EXE" - "$LOCAL_TARBALL" "$INSTALL_BASE" "$BIN_DIR" "$VERSION" "$EXPECTED_SHA256" "$NODE_EXE" <<'NODE'
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const [tarballPath, installBaseRaw, binDirRaw, expectedVersion, expectedSha256, nodeExe] = process.argv.slice(2);
const installBase = path.resolve(installBaseRaw);
const binDir = path.resolve(binDirRaw);
const METADATA_FILE = '.tensa-release.json';
const isZh = process.env.TENSA_INSTALL_LANG === 'zh-CN';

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
function runCliSmoke(binPath, expectedVer, direct = false) {
  const res = spawnSync(direct ? binPath : nodeExe, [...(direct ? [] : [binPath]), '--version', '--json'], {
    encoding: 'utf8',
    ...(direct && { env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', TENSA_DATA_DIR: process.env.TENSA_DATA_DIR } }),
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

const stageDir = path.join(path.dirname(tarballPath), `.stage-${process.pid}-${crypto.randomUUID()}`);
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

  const entry = fs.readFileSync(path.join(stageDir, 'bin/tensa.mjs'), 'utf8');
  const standalone = entry.startsWith('#!/bin/sh\n') && entry.includes('exec /bin/sh');
  const managed = fs.realpathSync(process.execPath) === path.join(fs.realpathSync(installBase), 'runtime/bin/node');
  if (managed && !standalone) {
    process.stderr.write(isZh ? '请安装支持自带 Node 的新版 Tensa。\n' : 'Choose a Tensa release with managed Node support.\n');
    throw Error('Missing runtime launcher');
  }
  const runtime = { kind: managed ? 'managed' : 'external', node: managed ? process.execPath : nodeExe, version: process.versions.node };
  const intentPath = path.join(installBase, 'first-setup.json');
  const intent = process.env.TENSA_FIRST_SETUP === '1' ? JSON.parse(fs.readFileSync(intentPath, 'utf8')) : null;
  // Pre-publish CLI smoke test inside staging BEFORE swapping any symlinks or replacing versions/<ver>
  runCliSmoke(path.join(stageDir, 'bin', 'tensa.mjs'), resolvedVersion);

  // Write .tensa-release.json matching updater.mjs format and freeze version dir
  const treeSha256 = treeDigest(stageDir);
  fs.writeFileSync(
    path.join(stageDir, METADATA_FILE),
    JSON.stringify({ sha256: actualSha, treeSha256, minSchemaVersion, runtime, setupId: intent?.id }) + '\n',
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
    cliConflict = isZh
      ? `保留了现有的非 Tensa 软链 ${cliLink} -> ${fs.readlinkSync(cliLink)}`
      : `Preserved existing non-Tensa symlink ${cliLink} -> ${fs.readlinkSync(cliLink)}`;
  } else {
    cliConflict = isZh
      ? `保留了现有的非 Tensa 文件 ${cliLink}`
      : `Preserved existing non-Tensa file ${cliLink}`;
  }

  // Final post-swap smoke test through installed symlink (rolls back completely on failure)
  const smokeBin = cliLinked ? cliLink : desiredCliTarget;
  runCliSmoke(smokeBin, resolvedVersion, standalone);
  if (intent) {
    const temp = intentPath + '.' + crypto.randomUUID();
    fs.writeFileSync(temp, JSON.stringify({ ...intent, phase: 'published' }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, intentPath);
  }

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
    process.stderr.write(isZh
      ? `[tensa install] 警告: 自动回滚未完全成功: ${rollbackErrors.join('; ')}\n`
      : `[tensa install] Warning: Automatic rollback was incomplete: ${rollbackErrors.join('; ')}\n`);
  }
  if (process.env.TENSA_INSTALL_VERBOSE === "1") throw err;
  process.exit(1);
}
// Post-commit best-effort backup cleanup completely outside rollback try/catch
if (backupMoved && backupDir) {
  try { removeDirSafe(backupDir); } catch (cleanupErr) {
    process.stderr.write(isZh
      ? `[tensa install] 警告: 清理旧版本备份目录失败 (${backupDir}): ${cleanupErr?.message || cleanupErr}\n`
      : `[tensa install] Warning: Failed to remove old version backup (${backupDir}): ${cleanupErr?.message || cleanupErr}\n`);
  }
}
NODE
  )" || fail \
    "安装失败。请检查可用空间，重新下载安装包再试。" \
    "Installation failed. Check free space, then download the installer and try again." \
    1

  META_LINES="$("$NODE_EXE" - "$BOOTSTRAP_OUT" <<'NODE'
const o = JSON.parse(process.argv[2]);
const sq = String.fromCharCode(39);
const shQuote = s => sq + String(s).split(sq).join(sq + '\\' + sq + sq) + sq;
const cmdHint = o.cliLinked ? '~/.local/bin/tensa' : shQuote(o.smokeBin);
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
    warn "$CLI_CONFLICT" "$CLI_CONFLICT"
  fi
  if [ -n "$SHADOWED_BY" ]; then
    warn \
      "PATH 中更靠前的位置存在同名命令: ${SHADOWED_BY}（已遮蔽 ${CLI_LINK}）" \
      "Another 'tensa' command appears earlier in PATH: ${SHADOWED_BY} (shadowing ${CLI_LINK})"
  fi

  if [ "$VERBOSE" -eq 1 ]; then
    info "Tensa v$INSTALLED_VER 已安装至 $CURRENT_LINK" "Installed Tensa v$INSTALLED_VER at $CURRENT_LINK"
  fi
  if [ "$FIRST_SETUP" -eq 1 ] || [ "$AUTO" -eq 1 ]; then
    setup_apps
  else
    info "Tensa v$INSTALLED_VER 已安装。" "Installed Tensa v$INSTALLED_VER."
    if [ "$SKIP_SETUP" -eq 0 ]; then
      info "接入应用并启动服务  $CMD_HINT install --auto" "Connect apps and start the service  $CMD_HINT install --auto"
      info "只启动服务  $CMD_HINT install --service-only" "Start just the service  $CMD_HINT install --service-only"
    fi
  fi
}

main "$@"
