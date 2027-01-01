#!/bin/sh
SCRIPT_DIR=$(CDPATH= cd -- "${0%/*}/.." && pwd)
HOOK_JS="$SCRIPT_DIR/dist/pre-tool-hook.mjs"
if [ ! -f "$HOOK_JS" ]; then
  printf '{"decision":"allow"}\n'
  exit 0
fi

# Fast path: skip spawning Node for unrelated lazy call_mcp_tool invocations (~1ms vs ~60ms)
PAYLOAD=$(/bin/cat)
case "$PAYLOAD" in
  *subagent_*|*tensa_core*|*agy-subagents_core*) ;;
  *)
    printf '{"decision":"allow"}\n'
    exit 0
    ;;
esac

# Keep the original no-runtime fallback, and propagate the actual hook result.
printf '%s' "$PAYLOAD" | TENSA_PRE_TOOL_LAUNCH=1 /bin/sh "$SCRIPT_DIR/scripts/run-node.sh" "$HOOK_JS"
