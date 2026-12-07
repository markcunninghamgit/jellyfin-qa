# Jellyfin QA — coverage backlog

Standing backlog for background/downtime work. The background loop works the
top item; add new items as coverage gaps are found. An item is done when the
tests exist, pass, and are committed.

## Open items (top = next)

1. **sessions: browser lifecycle spec.** The api half of the sessions area is
   done (identity scenario, 12 asserts). Remaining: browser spec - login
   creates a "Jellyfin Web" session visible in /Sessions, sign out via the
   user menu removes it (features/sessions/browser/; config copied, specs
   dir exists). NOTE: never run two playwright instances concurrently -
   they share test-results/ and the server, and stomp each other's
   artifacts (this caused two false failures this session).
2. **server-restart drill as a script.** The manual procedure from the daytime
   campaign (note groups, docker restart, wait for health, assert clients
   recover: REST rejoin vs stuck) as setup/restart-drill.sh + assertions.
3. **stutter env-gated variants: run once against the current image.**
   STUTTER_HEVC=1 PASSED (41s, both members synced within 10s through the
   HEVC transcode). STUTTER_NET=1 re-running after the timeout fix (spec
   bug: 600s expect vs 180s test cap). Record final verdicts in
   docs/testing-guide.md.
4. **campaign observer: position-drift sampling.** Extend
   features/syncplay/campaigns/browser-observer.mjs to sample each observer's
   saved resume position (REST /Users/{id}/Items/{id}) over time and flag
   regressions beyond one progress interval — turns the multi-tab position
   bug class into a campaign-detectable incident.
5. **android: general app e2e.** The drivers exist (clients/android/) but only
   feature-specific smokes use them. Add a login -> browse -> play -> stop
   round trip spec runnable headless against the emulator, wired into a
   `ANDROID=1` campaign beat.

## Done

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
