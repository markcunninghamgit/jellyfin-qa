# Android testing

The Android flows exercise the real Jellyfin Android app
([jellyfin-android](https://github.com/jellyfin/jellyfin-android)) on an
x86_64 emulator, driving its UI both natively (uiautomator taps) and through
the WebView devtools (CDP). The app embeds jellyfin-web, so every SyncPlay
feature that lives in the web client is testable on the phone form factor
too.

## 1. Install the SDK

```bash
mkdir -p ~/android-sdk/cmdline-tools
# install "command line tools only" from developer.android.com into
# ~/android-sdk/cmdline-tools/latest, then:
export ANDROID_HOME=~/android-sdk
yes | sdkmanager "platform-tools" "emulator" "platforms;android-35" \
  "system-images;android-35;google_apis;x86_64" "build-tools;35.0.0"
```

JDK 21 is required to build the app (`sudo apt-get install openjdk-21-jdk`).
KVM must be available (`ls /dev/kvm`).

## 2. Create and boot the AVD

```bash
avdmanager create avd -n testavd -k "system-images;android-35;google_apis;x86_64" -d pixel_6
emulator -avd testavd -no-window -no-audio -no-boot-anim -gpu angle_indirect
```

Always use `-gpu angle_indirect`: the default swiftshader renderer segfaults
during video playback.

The repo ships `clients/android/env.sh` — source it in every shell:

```bash
source clients/android/env.sh        # sets ANDROID_HOME + PATH
```

## 3. Build and install the app

```bash
git clone https://github.com/jellyfin/jellyfin-android.git sources/jellyfin-android
cd sources/jellyfin-android && ./gradlew assembleLibreDebug
adb install -r app/build/outputs/apk/libre/debug/*-libre-debug.apk
```

The debug package id is `org.jellyfin.mobile.debug`. To test a feature
branch, just check it out in that clone and rebuild.

## 4. Driving the app

### Native UI — `android-ui.sh`

```bash
source clients/android/ui.sh
tap_text "Save"        # tap the first clickable node whose text matches
type_text "user@example.com"
ui_texts              # dump all visible texts (accessibility scan)
```

### WebView devtools — CDP drivers

```bash
bash clients/android/webview-devtools.sh   # forwards the WebView devtools port to 9222
cd clients/android/drivers
node webview.mjs groupe2e      # full SyncPlay round trip in the app
node webview.mjs syncplay      # open the SyncPlay menu, dump items
node webview.mjs eval '...'    # evaluate JS inside the app's WebView
node wsdebug.mjs               # dump the WebView websocket lifecycle
```

`groupe2e` verifies the whole loop end to end: named group creation →
persistent banner (live state, media line, member list) → group playback
through the confirmation dialog (real CDP input events; synthetic JS clicks
carry no user gesture and the WebView blocks autoplay) → video actually
playing → leave → banner gone.

### Feature smoke tests

`clients/android/smoke/headers-smoke.sh` is the smoke test for the per-server custom
HTTP headers feature (server Room DB → UI round trip, header proven on the
SDK probe via `clients/android/smoke/header-echo.py`, then a real connect + WebView login). It
expects that feature's branch in the android clone; skip it on stock builds.

## 5. The phone observer in chaos campaigns

`ANDROID=1 bash campaigns/run-campaign.sh …` adds a phone observer: the
app joins the group and an `android-observer.mjs` loop watches its state
through the WebView while `features/syncplay/campaigns/android-bg-cycle.sh` backgrounds and
foregrounds the app ("user pockets the phone and comes back") every few
minutes. The observer's rejoin loop is what proves membership survives
backgrounding.

## Known emulator notes

- First login after `pm clear` can race the WebView's device-info capture —
  reload the page once in the WebView after login.
- When updates don't arrive, the server log line `bound to session …` (per
  websocket connect) is the first place to look: it tells you which session
  the server thinks the app is.
- The emulator eats 2–4 cores and ~4 GB of its own; size the host
  accordingly (see getting-started.md).
