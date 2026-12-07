# Android client vs the headers-double (true client E2E)

The app-level half of [the headers-double coverage](../README.md): the REAL
android app (debug APK - native Compose connect screen, embedded jellyfin-web
WebView, native media3 player) driven through the boundary, on a real
emulator. Where `features/headers/api/double-test.mjs` pins the boundary
contract with a synthetic Node client, this spec proves the app actually
satisfies it transport by transport - including the two transports a Node
client cannot model: the header editor UI and the WebView's cookie bridge.

## Run

```bash
bash setup/headers-double/up.sh        # EDGE_IMPL=caddy (default) - must be up
node features/headers/android/e2e-double.mjs
```

One run is ~7 minutes. Env: `AVD` (default `testavd`), `APP` (default
`org.jellyfin.mobile.mc.debug` - the my-build fork id; override for an
upstream-id APK), `APK` (default: the contrib clone's libre debug APK),
`ANDROID_HOME` (default `~/android-sdk`). Artifacts (screenshots, position
samples) land in `test-results/headers-android/` (gitignored).

The emulator must be booted with `-writable-system` (the spec boots it that
way itself if none is attached); the app-side prep it performs per run:

- **hosts**: `jellyfin.test`/`login.test`/`other.test` -> `10.0.2.2` (the
  guest's loopback to the host the edge publishes 8443 on) in `/etc/hosts`.
- **CA trust**: the edge CA (`setup/headers-double/ca/root.crt`, hash
  `33c83ea1`) into the system trust store, then **bind-mounted over the
  Conscrypt APEX view of it, from inside zygote's mount namespace**. Two
  API-35 subtleties, both found the hard way:
  1. zygote runs in its own mount namespace - a mount done from the adb
     shell (global namespace) never reaches app forks; it must be done via
     `nsenter -t <zygote64> -m --`.
  2. copying cert files onto a tmpfs over the apex dir gives them
     `appdomain_tmpfs` SELinux labels that `untrusted_app` cannot read
     ("Trust anchor for certification path not found"); the bind mount
     keeps the system store's `system_security_cacerts_file` labels.
  Neither survives a reboot, so the prep is idempotent and re-runs cheaply.
- APK (re)install, screen-alive settings.

## What it asserts

**A - happy path.** Fresh app state -> connect screen -> server
`https://jellyfin.test:8443` -> Advanced settings -> TWO header entries
(`CF-Access-Client-Id: qa-client-id`, `CF-Access-Client-Secret:
qa-client-secret`) typed through the real editor -> Connect. Then:

- the connect probe passes the header-enforcing TLS edge,
- the WebView is served **jellyfin-web** - not the login.test rejection page
  - proving the CF_Authorization cookie bridge (see below),
- login as admin/adminadmin through the WebView; the stored token is
  accepted by REST,
- the Movies library renders (web XHRs through the boundary),
- a real tap on Play starts **native media3 playback** (no `<video>` element
  ever exists), verified SERVER-SIDE: `/Sessions` shows the app session
  now-playing longvideo and `PositionTicks` **advances** between two
  samples ~30s apart (media range requests carry the pair),
- media-stop ends it cleanly server-side,
- with the app still connected, the frp tunnel is stopped: the web session
  surfaces it as a network error, the app does not crash; tunnel restored,
  the connected app recovers without a restart,
- no `FATAL EXCEPTION` anywhere in logcat across the whole scenario.

**B - wrong secret** (fresh state, corrupted pair): connect refused, app
alive, a clean rendered error ("Tried 1 candidate for input, without
success. ... Unable to reach server: ..."), connect screen still usable,
no crash.

**C - tunnel down** (frpc stopped, valid pair): edge answers 502; the app
surfaces the same clean error class, no crash.

**D - generic-proxy 403 mode** (edge recreated with `REJECT_SNIPPET=
reject403`): a valid pair still connects (mode switch does not break valid
traffic), and a wrong secret is refused with the same clean error, no
crash. Edge restored to `reject302` afterwards.

Boundary integrity is probed before and after everything (a header-less
probe must 302).

## The CF_Authorization cookie bridge

The WebView cannot attach custom headers, and the edge enforces the pair on
EVERY route - so behind real Cloudflare Access, a browser-like client must
authenticate with the `CF_Authorization` session cookie instead. The app's
`CloudflareAccessManager` performs exactly that exchange (service-token
headers -> cookie), and the caddy edge models it (`setup/headers-double/
Caddyfile`): valid headers are answered with `Set-Cookie: CF_Authorization=
<jwt>` and a valid cookie alone is accepted. Without this, the web half of
the app could never load through the boundary (this E2E's scenario A
asserts the WebView URL is jellyfin.test, not login.test).

## App bugs found by this spec (fixed on the android fork's my-build)

1. **Crash instead of a clean error on a malformed header** - a header NAME
   with a stray space (an easy editor typo) made `CustomHeadersInterceptor`
   throw `IllegalArgumentException` on the OkHttp dispatcher thread ->
   `FATAL EXCEPTION`, the whole app died at connect time. Fix: the editor
   trims/drops incomplete entries (`ServerSelection.onSubmit`), and the
   interceptor skips headers okhttp would reject (crash guard).
2. **The token->cookie exchange could never succeed behind real Access** -
   `CloudflareAccessManager` required a 2xx exchange response while its own
   comment documents (and real Cloudflare Access produces) a redirect
   carrying the `CF_Authorization` cookie; Jellyfin's own `GET /` answers
   302 -> web/, so the exchange always failed and the WebView was bounced
   to the Access login page. Fix: success is the cookie, not the status
   class.

## Known notes

- The Compose connect screen pans its layout while the IME is open, and
  fields can end up covered by the keyboard; the driver hides the IME
  before every tap and verifies focus/text per field (a tap on the IME
  suggestion strip silently inserts its phrase into the focused field).
- `BACK` hides the keyboard but also backgrounds the app when the keyboard
  is already closed - the driver only sends it while the IME is shown.
- The my-build fork installs as `org.jellyfin.mobile.mc.debug` (alongside
  the official app); older builds used `org.jellyfin.mobile.debug`. The
  Maestro flows in `clients/android/maestro/` still reference the old id.
