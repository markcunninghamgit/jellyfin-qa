# Jellyfin QA — coverage backlog

Standing backlog for background/downtime work. The background loop works the
top item; add new items as coverage gaps are found. An item is done when the
tests exist, pass, and are committed.

## Open items (top = next)

1. **campaign observer: real slow-friend via the rate-limit proxy.** The
   observer's --throttle-user uses CDP throttling, which does NOT apply to
   media range requests - the slow friend was never bandwidth-starved on the
   data path. Route the throttled observer through lib/rate-limit-proxy.mjs
   (login/browse at full speed, setRate mid-campaign, exactly like the NET
   stutter variant).
2. **idle-sweep timing spec.** P3 removes group members whose session lost
   its connection silently (grace ~180 s). No spec pins the timing: create a
   group, kill a member's socket without close frames (socat or raw socket
   drop), assert membership survives past ~60 s but is swept after the grace
   window (env-tunable grace must be respected).
3. **resume on the transcode path.** All resume specs use direct-play
   longvideo. Add a variant against TheHumanEquationFinal (HEVC -> transcode
   for the web client): position reports during transcoded playback, resume
   after mid-transcode quit, and the transcode session teardown on stop.
4. **android e2e as a campaign beat.** clients/android/e2e-roundtrip.mjs is
   green standalone; wire it as an optional beat in campaigns (e.g.
   ANDROID_E2E=1 runs the round trip alongside a campaign and records the
   PASS/FAIL into events.jsonl).

## Done

- campaign observer: position-drift sampling (browser-observer.mjs):
  savedPosS in every obs sample + 'resume-regressed' incident on a
  backward saved-position jump (>12s) without a matching video jump
  (seek-aware baseline; watched-clear excluded). Verified with two
  5-min campaigns (0 false incidents across 7 gremlin seeks).

- android: general app e2e (clients/android/e2e-roundtrip.mjs) -
  ROUNDTRIP PASS: boots the emulator headless, configures the app,
  signs in, browses, plays (native media3 DirectPlay, verified
  server-side), stops via media key; session survives. Key findings in
  the commit message (angle_indirect, bounded CDP, native player
  surface).

- sessions: browser lifecycle spec (session-lifecycle.spec.js, 3s,
  passing) - login registers a Jellyfin Web session; drawer sign-out
  removes it server-side; credentials cleared from storage. (Drawer
  chrome is zero-size in this layout - sign-out dispatched via DOM
  click; see spec comment.)

- setup/restart-drill.sh: server-restart drill as a script. Ran clean:
  healthy after restart, fresh login 200, library intact (3 movies),
  pre-restart sessions reaped.

- stutter env-gated verdicts: STUTTER_HEVC PASS (41s); STUTTER_NET
  reworked onto lib/rate-limit-proxy.mjs and PASS (41.8s) - CDP
  throttling does not apply to Chromium media range requests (finding
  documented in docs/testing-guide.md; SOAK --throttle-user only ever
  starved the command path).

- resume: abrupt-close position window (abrupt-close-position.spec.js,
  30s, passing) - kill a tab mid-play; saved position stays within one
  progress interval of the kill position, strictly past the seek, and a
  fresh session sees it un-regressed.

- lib/browser/helpers.mjs: generic browser helpers extracted from
  features/syncplay (login/playback/throttle/stall); syncplay helpers
  re-export them; features/resume imports the shared lib (layering fixed).

- sessions: api probe (sessions-test.mjs identity) - per-device session
  identity, token rotation, REST+ws one-session guard (P2/android P4
  regression class), clean ws close ends the session (REST token
  survives), logout cleanup. 12 asserts PASS.

- resume: browser spec for quitting near the end (near-end-quit.spec.js) -
  96% report marks watched + clears position; abrupt close cannot resurrect
  a stale position; fresh session sees the watched state. 31s, passing.

- features/resume: api probe (progress-races) + multi-tab browser spec; the
  pause-timer fix verified end to end (see SESSION.md).
