#!/bin/sh
# Portable Node launcher for the agy-subagents sidecar and MCP server.
#
# Finds a Node.js >= 24.2.0 binary (package.json engines; the daemon imports node:sqlite and uses import.meta.main) and `exec`s it
# with the original arguments. `exec` replaces this shell's process image, so the kernel peer PID
# (LOCAL_PEERPID) and `/bin/ps` report the real `node` binary as argv[0]; src/shared/peer-auth.mjs
# keeps its `basename(argv[0]) === 'node'` and script-allowlist checks unchanged. Candidates whose
# basename is not `node` are skipped for the same reason.
#
# Lookup order (each candidate must exist, be executable and report version >= 24.2.0):
#   1. $NODE_BIN, installation record, service plist, bootstrap metadata
#      then the legacy $TENSA_NODE and $AGY_SUBAGENTS_NODE overrides
#   2. `node` on the current PATH
#   3. ${NVM_DIR:-$HOME/.nvm}/versions/node/v*/bin/node, newest first (numeric semver, pure sh)
#   4. /opt/homebrew/bin/node, /usr/local/bin/node
#
# Pure POSIX sh: no bash features; every path expansion is quoted so spaces are safe.

MIN_NODE_MAJOR=24
MIN_NODE_MINOR=2
explicit_node=${NODE_BIN:-}
NODE_BIN=

is_uint() {
  case $1 in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

# Canonical semver component: 0 or a non-zero-led decimal of at most 9 digits (rejects v024.015.000).
is_semver_part() {
  case $1 in
    0) return 0 ;;
    ''|0*|*[!0-9]*|??????????*) return 1 ;;
    *) return 0 ;;
  esac
}

# try_node <path>: sets NODE_BIN and returns 0 when <path> is a usable Node >= 24.2.0.
try_node() {
  _cand=$1
  [ -n "$_cand" ] || return 1
  [ "${_cand##*/}" = node ] || return 1
  [ -f "$_cand" ] && [ -x "$_cand" ] || return 1
  _ver=$("$_cand" -p 'process.versions.node' 2>/dev/null) || return 1
  _major=${_ver%%.*}
  _rest=${_ver#*.}
  _minor=${_rest%%.*}
  is_uint "$_major" && is_uint "$_minor" || return 1
  if [ "$_major" -lt "$MIN_NODE_MAJOR" ] || { [ "$_major" -eq "$MIN_NODE_MAJOR" ] && [ "$_minor" -lt "$MIN_NODE_MINOR" ]; }; then
    return 1
  fi
  NODE_BIN=$_cand
  return 0
}

find_node() {
  # Use the same executable as the service, even from a GUI with an empty PATH.
  if [ -n "$explicit_node" ]; then
    try_node "$explicit_node"
    return $?
  fi
  _data=${TENSA_DATA_DIR:-${AGY_SUBAGENTS_DATA_DIR:-"$HOME/Library/Application Support/Tensa"}}
  _base="$HOME/.local/share/tensa"
  _recorded=0
  if [ -x /usr/bin/plutil ]; then
    for _record in "$_data/state/universal-install.json" "$HOME/Library/LaunchAgents/io.tensa.daemon.plist" "$HOME/Library/LaunchAgents/local.agy-subagents.plist" "$_base/current/.tensa-release.json"; do
      [ -f "$_record" ] || continue
      _recorded=1
      [ ! -L "$_record" ] || continue
      case "$_record" in *.plist) _field=ProgramArguments.0 ;; *) _field=runtime.node ;; esac
      _node=$(/usr/bin/plutil -extract "$_field" raw -o - "$_record" 2>/dev/null) || continue
      case "$_node" in
        /*/node) try_node "$_node" && return 0 ;;
      esac
    done
  fi
  [ "$_recorded" = 0 ] || return 1
  # 1. Explicit override (prefer TENSA_NODE, fallback to AGY_SUBAGENTS_NODE)
  if [ -n "${TENSA_NODE:-}" ]; then
    try_node "$TENSA_NODE" && return 0
    printf 'tensa run-node.sh: ignoring TENSA_NODE=%s (must be an executable named "node" with version >= %s.%s.0)\n' \
      "$TENSA_NODE" "$MIN_NODE_MAJOR" "$MIN_NODE_MINOR" >&2
  fi
  if [ -n "${AGY_SUBAGENTS_NODE:-}" ]; then
    try_node "$AGY_SUBAGENTS_NODE" && return 0
    printf 'tensa run-node.sh: ignoring AGY_SUBAGENTS_NODE=%s (must be an executable named "node" with version >= %s.%s.0)\n' \
      "$AGY_SUBAGENTS_NODE" "$MIN_NODE_MAJOR" "$MIN_NODE_MINOR" >&2
  fi

  # 2. PATH
  _path_node=$(command -v node 2>/dev/null) || _path_node=
  case $_path_node in
    /*) try_node "$_path_node" && return 0 ;;
  esac

  # 3. nvm installs, newest first by numeric (major, minor, patch). Pure shell selection (no `sort`
  #    or other external tools), so it still works with PATH="". Unusable picks are skipped in turn.
  _nvm_root=${NVM_DIR:-${HOME:+$HOME/.nvm}}
  if [ -n "$_nvm_root" ] && [ -d "$_nvm_root/versions/node" ]; then
    _tried='
'
    while :; do
      _best=
      _bmaj=-1
      _bmin=-1
      _bpat=-1
      for _dir in "$_nvm_root"/versions/node/v*; do
        _name=${_dir##*/}
        case $_name in v*.*.*) ;; *) continue ;; esac
        _v=${_name#v}
        _maj=${_v%%.*}
        _rest=${_v#*.}
        _min=${_rest%%.*}
        _pat=${_rest#*.}
        is_semver_part "$_maj" && is_semver_part "$_min" && is_semver_part "$_pat" || continue
        if [ "$_maj" -lt "$MIN_NODE_MAJOR" ] || { [ "$_maj" -eq "$MIN_NODE_MAJOR" ] && [ "$_min" -lt "$MIN_NODE_MINOR" ]; }; then continue; fi
        case $_tried in *"
$_name
"*) continue ;; esac
        [ -x "$_dir/bin/node" ] || continue
        if [ "$_maj" -gt "$_bmaj" ] \
          || { [ "$_maj" -eq "$_bmaj" ] && [ "$_min" -gt "$_bmin" ]; } \
          || { [ "$_maj" -eq "$_bmaj" ] && [ "$_min" -eq "$_bmin" ] && [ "$_pat" -gt "$_bpat" ]; }; then
          _best=$_name
          _bmaj=$_maj
          _bmin=$_min
          _bpat=$_pat
        fi
      done
      [ -n "$_best" ] || break
      try_node "$_nvm_root/versions/node/$_best/bin/node" && return 0
      _tried="$_tried$_best
"
    done
  fi

  # 4. Common system locations
  for _cand in /opt/homebrew/bin/node /usr/local/bin/node; do
    try_node "$_cand" && return 0
  done
  return 1
}

if ! find_node; then
  if [ "${TENSA_PRE_TOOL_LAUNCH:-}" = 1 ]; then
    printf '{"decision":"allow"}\n'
    exit 0
  fi
  printf 'tensa run-node.sh: no usable Node.js >= %s.%s.0 found.\n' "$MIN_NODE_MAJOR" "$MIN_NODE_MINOR" >&2
  printf '  Searched: $TENSA_NODE, $AGY_SUBAGENTS_NODE, PATH, %s/versions/node/v*/bin/node, /opt/homebrew/bin/node, /usr/local/bin/node\n' \
    "${NVM_DIR:-\$HOME/.nvm}" >&2
  printf '  Install Node >= %s.%s.0 or set TENSA_NODE=/absolute/path/to/node\n' "$MIN_NODE_MAJOR" "$MIN_NODE_MINOR" >&2
  exit 127
fi

# Canonicalize a relative script path in $1 to an absolute path so peer-auth.mjs always
# receives an absolute entrypoint path when sidecar.json invokes `main.mjs` relative to cwd.
if [ "$#" -ge 1 ]; then
  case "$1" in
    /*|-*) ;;
    *)
      if [ -f "$1" ]; then
        _script_abs="$PWD/$1"
        shift
        exec "$NODE_BIN" "$_script_abs" "$@"
      fi
      ;;
  esac
fi

exec "$NODE_BIN" "$@"
