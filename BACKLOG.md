# Jellyfin QA — coverage backlog

Standing backlog for background/downtime work. The background loop works the
top item; add new items as coverage gaps are found. An item is done when the
tests exist, pass, and are committed.

## Open items (top = next)

1. **campaign observer: position-drift sampling.** Extend
   features/syncplay/campaigns/browser-observer.mjs to sample each observer's
   saved resume position (REST /Users/{id}/Items/{id}) over time and flag
   regressions beyond one progress interval — turns the multi-tab position
   bug class into a campaign-detectable incident.
2. **android: general app e2e.** The drivers exist (clients/android/) but only
   feature-specific smokes use them. Add a login -> browse -> play -> stop
   round trip spec runnable headless against the emulator, wired into a
   `ANDROID=1` campaign beat.

## Done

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
