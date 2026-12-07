#!/bin/bash
# Background/foreground cycler for the Jellyfin Android app — the "user
# pockets the phone and comes back" behavior. Backgrounding may get the
# WebView's sockets throttled or killed by Android; the android-observer's
# rejoin loop should recover membership when the app returns.
#
# Usage: bash features/syncplay/campaigns/android-bg-cycle.sh <campaign-dir> [duration-sec]
# Appends beats to <campaign-dir>/events.jsonl.

set -u
DIR=${1:?campaign dir}
DURATION=${2:-10800}
ADB="${ANDROID_HOME:-$HOME/android-sdk}/platform-tools/adb"
APP=org.jellyfin.mobile.debug
START=$(date +%s)

beat() {
    echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"campaign\":\"bg-cycle\",\"actor\":\"android-phone\",\"persona\":\"bg\",\"kind\":\"beat\",\"detail\":{\"act\":\"$1\",\"cycle\":${CYCLE:-0}}}" >> "$DIR/events.jsonl"
    echo "[bg-cycle] $1 (cycle ${CYCLE:-0})"
}

CYCLE=0
while [ $(( $(date +%s) - START )) -lt "$DURATION" ]; do
    sleep $((120 + RANDOM % 180))
    # home press backgrounds the app
    $ADB shell input keyevent KEYCODE_HOME && beat "backgrounded"
    sleep $((90 + RANDOM % 120))
    # bring it back
    $ADB shell am start -n "$APP/org.jellyfin.mobile.MainActivity" >/dev/null 2>&1 && beat "foregrounded"
    CYCLE=$((CYCLE + 1))
done
beat "cycler-done"
