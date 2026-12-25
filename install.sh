#!/bin/sh
# Run with: sh install.sh
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null || { echo "Node.js 24 or newer is needed: https://nodejs.org"; exit 1; }
command -v docker >/dev/null || { echo "Docker is needed: https://docs.docker.com/engine/install/"; exit 1; }
npm install --no-fund --no-audit && npm run go
