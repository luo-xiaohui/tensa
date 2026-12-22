#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
exec ./scripts/run-node.sh "$PWD/scripts/universal.mjs" "$@"
