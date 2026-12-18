#!/bin/bash
set -euo pipefail

cd -- "$(dirname -- "$0")/../../.."
if ! command -v node >/dev/null 2>&1; then
  echo 'Node.js is not available in Terminal. Use the prepared local Node environment.' >&2
  exit 1
fi

browser="${PARLEY_GUEST_DEMO_CHROMIUM:-}"
if [[ -z "$browser" ]]; then
  standard="$(node -e 'const { createRequire } = require("node:module"); const fromDesktop = createRequire(process.cwd() + "/packages/desktop/package.json"); process.stdout.write(fromDesktop("@playwright/test").chromium.executablePath());')"
  if [[ -f "$standard" && -x "$standard" ]]; then
    exec node --import tsx packages/desktop/e2e/guest-demo.ts --ready "$@"
  fi
  for candidate in "$HOME"/Library/Caches/ms-playwright/chromium-*/chrome-mac-*/'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'; do
    if [[ -f "$candidate" && -x "$candidate" ]]; then browser="$candidate"; fi
  done
fi

if [[ -z "$browser" || ! -f "$browser" || ! -x "$browser" ]]; then
  echo 'No executable local Chromium found. Set PARLEY_GUEST_DEMO_CHROMIUM to an existing test browser.' >&2
  exit 1
fi
exec node --import tsx packages/desktop/e2e/guest-demo.ts --ready --chromium "$browser" "$@"
