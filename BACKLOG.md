# Jellyfin QA — coverage backlog

Standing backlog for background/downtime work. The background loop works the
top item; add new items as coverage gaps are found. An item is done when the
tests exist, pass, and are committed.

## Open items (top = next)

1. **cross-device resume overwrite semantics.** The multi-tab specs cover
   one profile in several tabs; the same last-write-wins question exists
   ACROSS devices (watch on the phone, continue on the web, the phone's
   stale session must not overwrite). Extend features/resume with a
   two-client spec (browser + REST-harness "device") asserting the fresher
   device wins.
2. **tabs campaign with the resume-regressed detector.** The observer can
   now see position regressions, but no long campaign has exercised the
   tabs persona + the detector together. Run a 2-3 h TABS campaign and
   triage any resume-regressed incidents.
3. **campaign runs disk hygiene.** campaigns/runs/ accumulates
   screenshots and events across runs; add a quota/prune helper
   (setup/prune-campaign-runs.sh) and note it in the testing guide.

## Done

- resume on the transcode path (transcode-resume.spec.js, PASS 51s):
  PlayMethod Transcode + ffmpeg delta while playing, position saved
  mid-encode, survives abrupt close, encode torn down after.

- android e2e as a campaign beat (ANDROID_E2E=1, verified end to end
  with E2EBEAT4: 12 events + verdict exit:0, all 55 lines valid
  JSON). Found+fixed: e2e-roundtrip never exited (open CDP ws kept
  node alive - two zombies from earlier runs); monitor `grep -c ||
  echo 0` double-zero bug broke JSONL on incident-free campaigns.

- campaign observer: real slow-friend via lib/rate-limit-proxy.mjs
  (1d5caa): --throttle-user's whole client routes through the proxy
  (CDP throttling never reached media range requests); unthrottled
  join, then 50 KB/s with 30 s recovery windows every cycle. Verified
  with the SLOWPROXY campaign: group waits while starved, resumes in
  the recovery window (drift 0.09s).

- syncplay: idle-sweep timing spec (features/syncplay/api/
  idle-sweep-test.mjs, PASS): REST-only member still present before
  grace, swept ~250s after join, group intact. (Also documented:
  Participants = user names, Members[].SessionId = session ids.)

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
