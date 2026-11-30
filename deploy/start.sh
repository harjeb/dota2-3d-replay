#!/usr/bin/env bash
# Start the Dota 2 3D Replay Engine in the foreground.
#
#   PORT=3456 ./deploy/start.sh
#
# Override any path with the environment variables documented in DEPLOY.md.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"

export PORT="${PORT:-3456}"
export REPLAY_DATA_DIR="${REPLAY_DATA_DIR:-$HERE/data}"
export ASSETS_DIR="${ASSETS_DIR:-$HERE/assets}"
export DOTA3D_EXTRACT_BIN="${DOTA3D_EXTRACT_BIN:-$HERE/bin/dota3d-extract}"

if [ ! -x "$DOTA3D_EXTRACT_BIN" ]; then
  echo "extractor not executable: $DOTA3D_EXTRACT_BIN" >&2
  echo "run: chmod +x bin/dota3d-extract" >&2
  exit 1
fi

if [ ! -d "$ASSETS_DIR/particles" ]; then
  echo "warning: $ASSETS_DIR/particles is missing; 3D models and skill effects will not render" >&2
fi

exec node server/index.js
