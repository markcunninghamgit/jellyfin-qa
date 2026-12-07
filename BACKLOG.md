# Jellyfin QA — coverage backlog

Standing backlog for background/downtime work. The background loop works the
top item; add new items as coverage gaps are found. An item is done when the
tests exist, pass, and are committed.

## Open items (top = next)

1. **android: Maestro multi-header editor stress + persistence flow.** The
   custom-headers regression flow covers one entry; the actual layout bug
   (garbled editor) only shows with several rows. Add a flow that creates
   4-5 entries via "Add header", asserts every name/value pair is bound to
   its own row and the bounded scroll list keeps "Connect" reachable, then
   force-stops + relaunches the app to assert the entries persist (the
   Room DB round trip through the real UI — headers-smoke.sh only proves
   it by seeding the DB out-of-band).
2. **browser-level subtitle specs (features/subtitles/browser).** The API
   triage (features/subtitles/FINDINGS.md, api specs both green) pinned the
   server contracts; the real-UI behavior is still untested. Three specs:
   (a) issue-1 live-refresh repro — subtitle editor open in one session,
   download/delete in another: today the open dialog NEVER refreshes (no
   server push exists; LibraryChanged is batched 30 min) and a failed
   download still toasts "Download queued." — pin the broken behavior so a
   server-push fix flips it green; (b) issue-2 menu gating — bob in the real
   UI: "Edit subtitles" absent from the context menu
   (EnableSubtitleManagement=false), OSD subtitle menu lists only
   selectable streams, no fetching-spinner-to-nowhere (searchForSubtitles/
   downloadRemoteSubtitles in subtitleeditor.js have no .catch — a 403
   leaves the loading overlay up); (c) issue-3 mid-playback deletion —
   play testvideo with an uploaded external sub selected, delete the sub
   from a second admin session: cues keep rendering, seek survives,
   re-select after delete hits the 500 delivery route (assert the client
   shows a handled failure, not a silent no-op), fresh sessions no longer
   list the track. NOTE: must NOT run while a chaos campaign holds the
   server (needs the browser + testvideo) — check `campaigns/runs/` and the
   campaign guard first, and clean up any uploaded subtitles afterwards.
2. **tabs campaign with the resume-regressed detector.** IN FLIGHT:
   TABSDET/TABSDET2 both aborted (TABSDET2 invalidated - server image
   rebuilt 02:50 UTC from the wrong checkout was missing the fork's
   GroupInfoDto fields; every membership-lost was an observer misread).
   Image rebuilt from syncplay-fork + provenance labels added; relaunch
   as TABSDET3 after the rebuild completes, then triage as planned.
2. DONE this pass: run-campaign.sh wind-down now runs
   setup/prune-campaign-runs.sh (active-hours rule protects the live dir).
3. DONE this pass: watched-badge.spec.js PASS. Findings: the movies view
   renders React cards (badge = .playedIndicator .indicatorIcon on a MUI
   svg, no .check class) and the React Query cache is IndexedDB-persisted
   (60s staleTime), so out-of-band REST unmarks need the UI Watched button
   (mutation invalidation) rather than a reload.
4. **observer: verify replay-raced-player fix.** IN FLIGHT: TABSDET3
   (launched 19:27 UTC on the provenance-labeled syncplay-fork image;
   early samples healthy: inGroup true, drift 0, 0 incidents). Root cause found by
   correlating TABSDET events: every hidden-card failure follows
   browse-back-replay - the group's auto-opened player covers the cards
   mid-playMovie. Fixed (replay catch paths now treat an appeared video as
   success, 'replay-raced-player' beat). Verify in the next campaign that
   interact/replay failures drop.

## Open items (new)

7. **android app vs the headers-double (true client E2E).** Once Maestro
   flows exist: boot the emulator, install the debug APK, point the app at
   https://jellyfin.test:8443 (hosts entry + CA trust via the QA network
   security config or system store), configure the CF header pair in the
   app's header editor, and verify login + browse + playback through the
   boundary; then verify the reject modes surface as clean errors (302
   HTML must not crash the app). This is the app-side half the double
   cannot cover - the interceptors on every transport in a REAL build.

## Done

- android: Maestro UI suite stands (clients/android/maestro + run-maestro.sh,
  3/3 flows PASS in ~1m15s): connect-flow (address -> WebView login screen),
  custom-headers editor regression guard for the layout fix (add entry,
  assert fields hold the text, delete, assert removal) and a full-login
  browse-to-movies smoke; output gitignored under test-results/maestro.
- subtitles: API triage specs (features/subtitles, both PASS):
  subtitle-lifecycle-test.mjs (upload -> list -> stream -> duplicate ->
  delete on testvideo, websocket inventory = ZERO server pushes, unauth'd
  delivery route, 500-on-deleted-stream re-fetch, index renumbering,
  duplicate "English - SUBRIP" stacking) and subtitle-permissions-test.mjs
  (admin vs bob matrix for search/download/upload/delete + policy flip;
  403s gated on EnableSubtitleManagement, delete admin-only, failed
  downloads still 204). Verdicts + file/line evidence in
  features/subtitles/FINDINGS.md; browser specs queued as open item 1.
- subtitles: server lifecycle fixes (jellyfin-contrib syncplay-fork):
  SubtitleChanged session broadcast on upload/download-completed/delete
  (payload { ItemId }), failed remote downloads now return an error status
  instead of a false 204, deleted-stream delivery re-fetch 404s.
  subtitle-lifecycle-test.mjs updated to the fixed contract — its
  [RED-until-rebuild] assertions fail against the currently running old
  image and flip green at the next image rebuild + container swap (all
  pre-existing assertions still pass against it).

- server: /SyncPlay/New IsMember quirk FIXED (202e1cfd3a on jellyfin-contrib
  syncplay-fork, cherry-picked to the group-info stack branches): NewGroup
  now passes the creating session to GetInfo, so the New response reports
  IsMember=true and marks the creator IsSelf (spec assertions in
  features/syncplay/api/syncplay-test.mjs flip green on the rebuilt image).


- headers-double: Envoy edge (EDGE_IMPL=envoy) - Cloudflare's idle ws
  disconnect now modeled (envoy matrix 36/36, caddy fallback 37/37).

- sessions: remote control protocol spec (remote-control-test.mjs,
  PASS 17 asserts): capabilities opt-in, Playstate ws delivery,
  query-param seek position, obey-then-report semantics, REST-only
  sessions receive nothing.

- library: item details round trip (item-details-test.mjs, PASS 18
  asserts): full item media sources/streams (hevc mov confirmed),
  Similar (paged shape), Ancestors chain, PlaybackInfo.

- library: items query surface (items-query-test.mjs, PASS 23
  asserts): type filters, case-insensitive search, SortName both
  ways, gapless paging, fields projection.

- sessions: rapid-churn consistency probe (churn-test.mjs, PASS):
  24 auth/rotate/interleave cycles, one session per device at a
  time, token rotation never splits a device, stable sessions
  unaffected by third-device churn.

- resume: cross-device position overwrite spec (cross-device-position
  .spec.js, PASS 1.3 min) - a paused browser never re-reports its
  stale position, so a watching device (REST "phone") wins; resume
  hands ownership back (last-write-wins across devices documented).

- campaign runs disk hygiene (setup/prune-campaign-runs.sh, dry-run
  verified): keeps the newest 15 runs + last 14 days, prunes old
  screenshots, never touches recently-active runs; noted in the
  testing guide.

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
