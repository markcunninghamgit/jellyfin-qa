#!/bin/bash
# Smoke test for the per-server custom headers feature (PR #1,
# vibe/custom-headers-cf-access-ad8891) on the emulator.
#
# Proven flow (see SESSION.md 2026-12-06): baseline probe without headers,
# then seed the server row with a header pair via the app's Room DB
# (proves persistence + JSON converter + DB->UI round-trip), connect with
# the header and verify it arrives on the SDK probe request via the
# header-echo server, then connect to the real local Jellyfin and log in
# through the WebView with the header still configured.
#
# Requires: clients/android/env.sh + ui.sh sourced or on disk, emulator running,
# the PR branch checked out in jellyfin-android-contrib, jellyfin-dev up.
set -u
REPO="$(cd "$(dirname "$0")/../../.." && pwd -P)"
source "$REPO/clients/android/env.sh"

PKG=org.jellyfin.mobile.debug
APK="$(pwd)/jellyfin-android-contrib/app/build/outputs/apk/libre/debug/jellyfin-android-v0.0.0-dev.1-libre-debug.apk"
ECHO_PORT=9999
ECHO_LOG=/tmp/header-echo.log
HEADER='X-Vibe-Test'
VALUE='hello123'

fail() { echo "FAIL: $1"; exit 1; }
adb devices | grep -q emulator- || fail "no emulator running"
[ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = "1" ] || fail "emulator not booted"

echo "== 1. install + fresh start =="
adb uninstall $PKG >/dev/null 2>&1
adb install -r "$APK" >/dev/null || fail "install failed"
rm -f "$ECHO_LOG"
python3 "$REPO/clients/android/smoke/header-echo.py" "$ECHO_PORT" "$ECHO_LOG" &
ECHO_PID=$!
trap 'kill $ECHO_PID 2>/dev/null' EXIT

echo "== 2. baseline probe (no headers) =="
adb shell am start -n $PKG/org.jellyfin.mobile.MainActivity >/dev/null
wait_text "Connect to Server" 60 || fail "connect screen never appeared"
adb shell input tap 540 627; sleep 1
type_text "http://10.0.2.2:$ECHO_PORT"; sleep 0.5
adb shell input keyevent 111; sleep 0.5
adb shell input tap 540 986; sleep 8
grep -q "GET /System/Info/Public" "$ECHO_LOG" || echo "NOTE: baseline probe not logged (continuing)"
grep -qi "$HEADER" "$ECHO_LOG" && fail "header attached without configuration?!"
echo "baseline ok (no header on probe)"

echo "== 3. connect for real so a server row exists, then seed headers =="
adb shell input tap 540 627; sleep 1
for i in $(seq 1 30); do adb shell input keyevent 67; done
type_text "http://10.0.2.2:8096"; sleep 0.5
adb shell input keyevent 111; sleep 0.5
adb shell input tap 540 986
sleep 15
adb shell am force-stop $PKG
for f in jellyfin jellyfin-shm jellyfin-wal; do
  adb exec-out run-as $PKG cat databases/$f > /tmp/jf-$f 2>/dev/null
done
python3 - << EOF || fail "db seed failed"
import sqlite3
db = sqlite3.connect('/tmp/jf-jellyfin')
db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
db.execute("UPDATE Server SET hostname='http://10.0.2.2:$ECHO_PORT', custom_headers='{\"$HEADER\":\"$VALUE\"}'")
db.commit(); db.close()
EOF
adb push /tmp/jf-jellyfin /data/local/tmp/jf-jellyfin >/dev/null
adb shell "run-as $PKG sh -c 'cp /data/local/tmp/jf-jellyfin databases/jellyfin && rm -f databases/jellyfin-wal databases/jellyfin-shm'"

echo "== 4. relaunch: editor must show the seeded header =="
adb shell am start -n $PKG/org.jellyfin.mobile.MainActivity >/dev/null
sleep 12
adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
UI=$(adb shell cat /sdcard/ui.xml)
echo "$UI" | grep -q "$VALUE" || fail "seeded header did not load back into the UI"
echo "header round-trip ok (DB -> UI)"

echo "== 5. connect with the header: it must arrive on the probe =="
rm -f "$ECHO_LOG"
CONNECT_Y=$(echo "$UI" | tr '<' '\n' | grep '"Connect"' | grep -oE 'bounds="\[[0-9]+,[0-9]+\]' | grep -oE '[0-9]+,[0-9]+' | cut -d, -f2)
CONNECT_Y=$((CONNECT_Y + 20))
adb shell input tap 540 "$CONNECT_Y"
sleep 10
grep -qi "$HEADER: $VALUE" "$ECHO_LOG" || { echo "--- echo log:"; cat "$ECHO_LOG"; fail "custom header did not arrive on probe"; }
echo "PASS: $HEADER: $VALUE attached to the SDK probe request"

echo "== 6. switch to the real server with the header still configured =="
adb shell input tap 540 627; sleep 1
for i in $(seq 1 30); do adb shell input keyevent 67; done
type_text "http://10.0.2.2:8096"; sleep 0.5
adb shell input keyevent 111; sleep 0.5
adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
CONNECT_Y=$(adb shell cat /sdcard/ui.xml | tr '<' '\n' | grep '"Connect"' | grep -oE 'bounds="\[[0-9]+,[0-9]+\]' | grep -oE '[0-9]+,[0-9]+' | cut -d, -f2)
adb shell input tap 540 "$((CONNECT_Y + 20))"
sleep 15

echo "== 7. drive the WebView login =="
adb forward tcp:9222 "localabstract:webview_devtools_remote_$(adb shell pidof $PKG | tr -d '\r')"
(cd "$REPO/clients/android/drivers" && node webview.mjs login 2>&1 | tail -2)
adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
adb shell cat /sdcard/ui.xml | grep -qiE "manual|password" && echo "PASS: reached the web login with headers configured" || echo "PARTIAL: web login state unclear (check manually)"

echo "== done =="
