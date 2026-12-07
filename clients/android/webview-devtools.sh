#!/bin/bash
# Forwards the Android WebView devtools socket to localhost:9222 for the
# webview.mjs driver (see drivers/). Requires: emulator running, app open.
set -e
REPO="$(cd "$(dirname "$0")/../.." && pwd -P)"
source "$REPO/clients/android/env.sh"
PID=$(adb shell pidof org.jellyfin.mobile.debug | tr -d '\r\n')
if [ -z "$PID" ]; then
  echo "app not running; launch it first" >&2
  exit 1
fi
adb forward tcp:9222 localabstract:webview_devtools_remote_$PID
echo "webview devtools forwarded for pid $PID"
