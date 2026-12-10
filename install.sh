#!/usr/bin/env bash
# PTU Portal setup for macOS / Linux. Needs Node.js 20+ (https://nodejs.org).
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Install Node.js 20 or newer first: https://nodejs.org"; exit 1; }
node tools/setup.mjs "$@"
