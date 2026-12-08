#!/bin/bash
# Convenience runner for the Maestro Android UI flows (see docs/android-testing.md).
# Boots the headless emulator if it is not already up, (re)installs the
# debug APK, then runs the flows under clients/android/maestro/ with
# `maestro test`. Output (per-command logs, failure screenshots) goes to
# test-results/maestro/, which is gitignored.
#
# Usage:
#   bash clients/android/run-maestro.sh                  # all flows
#   bash clients/android/run-maestro.sh <flow.yaml> ...   # specific flow(s)
#   ANDROID_E2E=0 bash clients/android/run-maestro.sh ...  # emulator+install only, no flows
#
# Env overrides:
#   MAESTRO  path to the maestro binary (default ~/.maestro/bin/maestro)
#   APK      path to the debug APK (default: the contrib clone next to this repo)
#   AVD      emulator AVD name (default testavd)
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd -P)"
source "$REPO/clients/android/env.sh"

MAESTRO="${MAESTRO:-$HOME/.maestro/bin/maestro}"
# my-build fork installs under its own id (org.jellyfin.mobile.mc + debug suffix)
PKG=org.jellyfin.mobile.mc.debug
AVD="${AVD:-testavd}"
APK="${APK:-$(cd "$REPO/.." && pwd -P)/jellyfin-android-contrib/app/build/outputs/apk/proprietary/debug/jellyfin-android-v0.0.0-dev.1-proprietary-debug.apk}"
FLOWS="$REPO/clients/android/maestro"
OUT="$REPO/test-results/maestro"

fail() { echo "FAIL: $1"; exit 1; }
[ -x "$MAESTRO" ] || fail "maestro not found at $MAESTRO (install: curl -fsSL https://get.maestro.mobile.dev | bash)"
[ -f "$APK" ] || fail "debug APK not found: $APK (set APK= or build the android clone)"

# 1. Boot the emulator if none is up (angle_indirect: swiftshader segfaults)
if ! adb devices | grep -Eq 'emulator-[0-9]+[[:space:]]+device'; then
  echo "== booting emulator ($AVD, headless) =="
  nohup emulator -avd "$AVD" -no-window -no-audio -no-boot-anim -gpu angle_indirect \
    > "$REPO/test-results/emulator-boot.log" 2>&1 &
  adb wait-for-device
  for i in $(seq 1 60); do
    [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ] && break
    sleep 5
  done
  [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ] \
    || fail "emulator did not boot in 5 min (see test-results/emulator-boot.log)"
  echo "emulator booted"
fi

# 2. (Re)install the debug APK - uninstall first so a stale signature
#    (e.g. a release build) cannot make install -r fail.
echo "== installing $(basename "$APK") =="
adb uninstall "$PKG" >/dev/null 2>&1 || true
adb install -r "$APK" >/dev/null || fail "APK install failed"

# 3. Run the flows (all of clients/android/maestro, or the given files)
[ "${ANDROID_E2E:-1}" = "0" ] && { echo "== env ready (ANDROID_E2E=0: flows skipped) =="; exit 0; }
mkdir -p "$OUT"
cd "$REPO"

# 3b. The headers-persistence-flow connects to the probe server
# (clients/android/smoke/probe-server.py: valid /System/Info/Public for the
# connect probe, 404 for the web app - see the flow header). Start it if
# nothing listens on the port yet; it is killed again when maestro exits.
PROBE_PORT=9998
PROBE_PID=""
if ! (exec 3<>"/dev/tcp/127.0.0.1/$PROBE_PORT") 2>/dev/null; then
  exec 3<&- 2>/dev/null || true
  nohup python3 "$REPO/clients/android/smoke/probe-server.py" "$PROBE_PORT" \
    "$REPO/test-results/qa-probe.log" >/dev/null 2>&1 &
  PROBE_PID=$!
  sleep 1
  echo "== probe server started on :$PROBE_PORT (pid $PROBE_PID) =="
fi

if [ "$#" -gt 0 ]; then
  "$MAESTRO" test --debug-output "$OUT" "$@"
else
  "$MAESTRO" test --debug-output "$OUT" "$FLOWS"
fi
RC=$?
[ -n "$PROBE_PID" ] && kill "$PROBE_PID" 2>/dev/null
exit $RC
