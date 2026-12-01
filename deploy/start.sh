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
if [[ ! -v ASSET_CDN_BASE && ! -v ASSETS_DIR ]]; then
  export ASSET_CDN_BASE=https://dota2.fzhj.pro
fi

if [[ -n "${ASSET_CDN_BASE:-}" ]]; then
  default_assets="$HERE/assets-stubs"
else
  default_assets="$HERE/assets"
fi
export ASSETS_DIR="${ASSETS_DIR:-$default_assets}"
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
