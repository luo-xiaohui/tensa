#!/bin/sh
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
HOOK_JS="$SCRIPT_DIR/dist/pre-tool-hook.mjs"
if [ ! -f "$HOOK_JS" ]; then
  printf '{"decision":"allow"}\n'
  exit 0
fi

# Fast path: skip spawning Node for unrelated lazy call_mcp_tool invocations (~1ms vs ~60ms)
PAYLOAD=$(cat)
case "$PAYLOAD" in
  *subagent_*|*tensa_core*|*agy-subagents_core*) ;;
  *)
    printf '{"decision":"allow"}\n'
    exit 0
    ;;
esac

node_is_ge_24() {
  ver=$("$1" -v 2>/dev/null || true)
  ver=${ver#v}
  major=${ver%%.*}
  rest=${ver#*.}
  minor=${rest%%.*}
  case "$major:$minor" in
    *[!0-9:]*|:*) return 1 ;;
  esac
  [ -n "$major" ] && [ -n "$minor" ] || return 1
  [ "$major" -gt 24 ] || { [ "$major" -eq 24 ] && [ "$minor" -ge 2 ]; }
}

find_nvm_node() {
  best_bin=""
  best_maj=-1
  best_min=-1
  best_pat=-1
  for cand in "$HOME"/.nvm/versions/node/v*/bin/node; do
    [ -x "$cand" ] || continue
    dir=${cand%/bin/node}
    ver=${dir##*/v}
    maj=${ver%%.*}
    rest=${ver#*.}
    min=${rest%%.*}
    pat=${rest#*.}
    pat=${pat%%-*}
    case "$maj:$min:$pat" in
      *[!0-9:]*) continue ;;
    esac
    [ -n "$maj" ] && [ -n "$min" ] && [ -n "$pat" ] || continue
    [ "$maj" -gt 24 ] || { [ "$maj" -eq 24 ] && [ "$min" -ge 2 ]; } || continue
    if [ "$maj" -gt "$best_maj" ] \
      || { [ "$maj" -eq "$best_maj" ] && [ "$min" -gt "$best_min" ]; } \
      || { [ "$maj" -eq "$best_maj" ] && [ "$min" -eq "$best_min" ] && [ "$pat" -gt "$best_pat" ]; }; then
      best_maj=$maj
      best_min=$min
      best_pat=$pat
      best_bin=$cand
    fi
  done
  [ -n "$best_bin" ] && printf '%s\n' "$best_bin"
}

find_node() {
  path_node=$(command -v node 2>/dev/null || true)
  if [ -n "$path_node" ] && [ -x "$path_node" ] && node_is_ge_24 "$path_node"; then
    printf '%s\n' "$path_node"
    return 0
  fi
  nvm_node=$(find_nvm_node)
  if [ -n "$nvm_node" ]; then
    printf '%s\n' "$nvm_node"
    return 0
  fi
  for cand in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$cand" ] && node_is_ge_24 "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

NODE_BIN=$(find_node) || { printf '{"decision":"allow"}\n'; exit 0; }
printf '%s' "$PAYLOAD" | exec "$NODE_BIN" "$HOOK_JS"
