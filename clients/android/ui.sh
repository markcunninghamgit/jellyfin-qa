#!/bin/bash
# Android emulator UI driver: tap by visible text, type text, dump UI.
# Usage: source clients/android/ui.sh  (then use tap_text, type_text, ui_texts)
# Requires: clients/android/env.sh sourced, emulator running.

# Dumps the current UI hierarchy to stdout as XML.
dump_ui() {
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
  adb shell cat /sdcard/ui.xml
}

# Taps the center of the first node whose text or content-desc contains $1.
# Prefers clickable nodes (buttons) over plain text when both match.
tap_text() {
  local pattern="$1"
  local line
  line=$(dump_ui | tr '>' '\n' | grep -i -- "$pattern" | grep 'clickable="true"' | grep -o 'bounds="\[[0-9]*,[0-9]*\]\[[0-9]*,[0-9]*\]"' | head -1)
  if [ -z "$line" ]; then
    line=$(dump_ui | tr '>' '\n' | grep -i -- "$pattern" | grep -o 'bounds="\[[0-9]*,[0-9]*\]\[[0-9]*,[0-9]*\]"' | head -1)
  fi
  if [ -z "$line" ]; then
    echo "tap_text: '$pattern' not found" >&2
    return 1
  fi
  local re='bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]"'
  [[ "$line" =~ $re ]]
  local cx=$(( (${BASH_REMATCH[1]} + ${BASH_REMATCH[3]}) / 2 ))
  local cy=$(( (${BASH_REMATCH[2]} + ${BASH_REMATCH[4]}) / 2 ))
  adb shell input tap "$cx" "$cy"
}

# Types text into the currently focused field.
type_text() {
  adb shell input text "$1"
}

# Waits until the given text appears in the UI. $1: text, $2: timeout seconds.
wait_text() {
  local pattern="$1" timeout="${2:-30}" i=0
  while [ $i -lt "$timeout" ]; do
    if dump_ui | grep -q -- "$pattern"; then
      return 0
    fi
    sleep 2
    i=$((i + 2))
  done
  echo "wait_text: '$pattern' never appeared" >&2
  return 1
}

# Waits until the given text disappears from the UI.
wait_text_gone() {
  local pattern="$1" timeout="${2:-30}" i=0
  while [ $i -lt "$timeout" ]; do
    if ! dump_ui | grep -q -- "$pattern"; then
      return 0
    fi
    sleep 2
    i=$((i + 2))
  done
  echo "wait_text_gone: '$pattern' still present" >&2
  return 1
}

screenshot() {
  adb exec-out screencap -p > "$1"
}
