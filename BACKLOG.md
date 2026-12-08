# Jellyfin QA — coverage backlog

Standing backlog for background/downtime work. The background loop works the
top item; add new items as coverage gaps are found. An item is done when the
tests exist, pass, and are committed.

## Open items (top = next)

3. **upstream-issue hunting pipeline (standing directive).** Harvest open
   bug issues from jellyfin/jellyfin + jellyfin/jellyfin-web, triage into
   repro candidates for our harness, then per-issue: probe -> spec (pin
   actual behavior; if the bug reproduces, FIX-THROUGH: fix on the right
   base + PR-candidate branch + spec flips green) -> commit. Queue lives in
   workspace design/upstream-issues-triage.md; work the ranked list top-down.

3a. **Wave 3 triage: the "Possible candidates" pool.** design/upstream-issues-triage.md
   lists 60 possible candidates (pointer list) not yet shortlisted. Triage
   them top-down with the same STRONG criteria; produce concrete specs for
   the top picks; per-issue fix-through as before. Also refresh the harvest
   (new upstream issues since 2026-12-08) when the pool runs dry.

3b. **Wave 4: refresh the upstream harvest + triage.** The 2026-12-08
   harvest is fully consumed (waves 2-3 closed: 19 issues worked, 9 fixed
   on branches, 10 green guards). Re-harvest open bug issues from
   jellyfin/jellyfin + jellyfin/jellyfin-web (new since 2026-12-08; cache
   under /tmp/jf-issues/, mind the 60/hr GitHub API budget), triage with
   the STRONG criteria into a wave-4 shortlist, then run the per-issue
   pipeline top-down (probe -> spec -> fix-through -> TRIAGED line).



3f. **Wave-6: harvest refresh + remaining deferred pool.** Re-check for
   new upstream issues (last refresh ~06:40 UTC found zero); continue
   the deferred-pool triage (286 keep-items, 11 consumed by wave 5).

## Done
3e. **DONE (2026-12-08) Wave-5 PR descriptions.** prs/43-49 for the wave-5 branches
   (#18081, #18712, #18029, #18162, #18750 server; #8486, #17215 web)
   in the established format; update the README index.
   Done: prs/43-49 + README wave-5 index (workspace 4cea30fc).

3d. **DONE (fixtures + shortlist; pipeline running) Wave-5 prep: deferred-pool triage needs expanded fixtures.** The
   remaining 188-issue deferred pool mostly needs Shows/Music/Books
   libraries and NFO/provider-metadata fixtures the harness lacks. Build
   the fixture setup (media crafting + library provisioning scripts in
   jellyfin-qa/setup), then triage the deferred pool top-down for STRONG
   candidates and start the wave-5 pipeline.
   Done: 4 standing fixtures (jellyfin-qa c9c20b1, Movies untouched) +
   Wave 5 ranked shortlist (11 items, workspace 081749d). The wave-5
   pipeline itself continues as standing item 3.

3c. **DONE (2026-12-08) PR descriptions for waves 2-4 branches.** ~18 upstream PR candidates
   exist (issue-fix branches, server + web), none with a drafted
   description. Write prs/NN-*.md files in the workspace repo (existing
   prs/01-09 are the format): problem, approach, test evidence pointers
   into jellyfin-qa specs + campaign results. Commit.
   Done: prs/17-42 (26 entries: 22 server + 3 web + 13988 entry with
   prerequisite) + README P1-P16 summary + 17-42 index + merge-order
   notes. Workspace 02766cbd.

6. **DONE (2026-12-08) #13988 residual: raw-image anon endpoints.** Extend the unauth fix to
   ImageController (the 13991 branch gated only attachment + subtitle
   stream endpoints); the 2 red pins in the authz spec then flip. Cut
   issue-13988-imagecontroller-authz off upstream/master, merge + rebuild
   + flip.
   Post-report: merged, then REVERTED off the line (dae5753e69) - the gating
   breaks stock-client poster rendering; branch ff23a17055 preserved as
   upstream PR candidate with credential-mechanism prerequisite. The 2
   [#13988] pins are the only reds left in the battery (by design).

5. **DONE (2026-12-08) merge issue-12999 + rebuild + flip its 7 pins + full battery.** Merge
   issue-12999-apikey-playlists @ a4babc9b48 into server my-build, rebuild
   dev13, flip the 7 [ISSUE #12999] pins in
   features/library/api/apikey-playlist-test.mjs, rerun the FULL API battery
   on the final image (incl. resume-limit #18369 guard) and append results
   to design/phase3-verification.md, regenerate PUSH-READY.
   Update: merge-regression vs playlist-share-fixes found by the flip specs
   and fixed on the line (b53a0ddc45); #12999 pins 7/7 GREEN x2; full
   battery 23/25 (residuals = items 6-7 only). Image f0f52e1bc8ce.

7. **#17681 survivor renumber DONE (2026-12-08, no fix needed).**
   CONTRACT DECIDED: renumber is CORRECT. jellyfin-web addresses a
   subtitle by indexing the MediaStreams ARRAY BY POSITION
   (htmlVideoPlayer plugin.js `MediaStreams[DefaultSubtitleStreamIndex]`
   ~609/~629, playbackmanager.js ~2617/~2839/~2840), so a stable-but-
   gapped survivor index would make `MediaStreams[3]` undefined and
   silently disable subtitles for every web client; a session's
   MediaSource is an immutable snapshot (no mid-session renumber), and
   the only cross-session stale carrier (userData.SubtitleStreamIndex)
   is re-validated server-side against the CURRENT array on the next
   PlaybackInfo. Spec updated: the survivor pin flipped GREEN on the
   renumber contract (survivor -> first free slot after embeddedMax) +
   new gapless-invariant pin (MediaStreams[i].Index === i after delete);
   22/22 green x2 against dev13 (my-build 7f108fd8af). No server change.
2. **playlist-share-fixes green-run DONE (2026-12-08).** Satisfied by item
   4's image flip: all 9 [FLIP-ON-REBUILD] asserts green x2 against the
   rebuilt dev13 image (server my-build b3920edb15 incl. playlist-share-fixes
   e9d1404328), incl. owner-DELETE re-pinned 204->404. Specs @ jellyfin-qa
   3018549.

4. **merge + image flip DONE (2026-12-08, rebuild-verify agent).** Image
   jellyfin-mybuild:dev13 sha256:651afa9d50cb (server my-build@b3920edb15,
   web 4e86be3846, packaging faad124) swapped healthy on :8097. Flips GREEN:
   #18787 x3, #18604, playlist FLIP x9 (owner-DELETE re-pinned 204->404),
   #13983/#13985 (bob's read moved to token auth), #13991 attachment
   ApiKey DeliveryUrl 200 credential-less / bare 401. Regression sweep:
   subtitles/api + authz/api green (Stream.srt anon re-pinned 401).
   Specs @ jellyfin-qa 3018549. STILL RED BY DESIGN (documented residuals):
   2x #13988 raw-image anon pins (13991 branch does not gate ImageController)
   + #17681 survivor-index pin (deleting first of two externals renumbers
   the survivor).

1. **REBASE PROJECT DONE (2026-12-08).** All forks on latest upstream
   master (server my-build b3920edb15 contains upstream b872d73030, web
   4e86be3846 contains e249c5fc2c, android on master tip, packaging
   13.0.0). Phase 3 verification COMPLETE: API battery 555 pass / 14
   by-design red pins; browser 34 pass / 0 fail / 3 by-design skips
   against dev13 on :8097; design/phase3-verification.md @ jellyfin-qa
   440fbb5. Old v12.4 lines archived (archive/*-v12.4).
- api: playlists + play-queue matrix (BACKLOG item 1, done 2026-12-08):
  features/playlists/api/playlists-test.mjs (108 asserts, green x8
  consecutive runs; sessions-test/remote-control/churn re-run green after).
  Surface enumerated from PlaylistsController.cs + InstantMixController.cs
  (v12.4 has NO PlayQueue controller and no playlist-delete route - delete is
  DELETE /Items/{id} via LibraryController, Playlist.CanDelete = admin ||
  owner). Pinned: body-create defaults IsPublic=true -> OpenAccess=true, so
  ANY user reads admin's new playlist + items immediately (writes stay 403,
  DELETE /Items 401); the obsolete query-param create path defaults PRIVATE
  (opposite of the body path); visibility is the first gate (invisible users
  get 404 on every route, 403 only for visible-but-not-permitted writes);
  share model t+0 cells (CanEdit:false = read-only, CanEdit:true = full edit
  incl. rename, owner-only /Users reads+grants); [PINNED-BUG] share grants
  are wiped by a metadata-save race (back-to-back save after the share POST
  reverts Shares to the create-time snapshot - deterministic on a fresh
  playlist); [PINNED-BUG] DELETE /Users/{userId} is a silent no-op (204 but
  share still listed - List.Remove by reference equality);
  [PINNED-BUG] sharing a playlist with a user who cannot see it = 500
  NullReferenceException (AddUserToShares re-resolves for the TARGET user);
  PlaylistItemId == media id so EntryIds-remove deletes all duplicates;
  name/items persist while Shares/OpenAccess mutate-race reverts; anon 401
  on all routes; instant-mix shapes (movie -> 200 empty QueryResult,
  private playlist -> 404 for bob, nonexistent id 404, empty guid 400).
  Self-cleaning: qa-pl-matrix* playlists swept at start and end; testvideo
  only, longvideo untouched.
- verify: OSD keyboard fix + subtitle live-menu in one rebuild (BACKLOG item
  1, done 2026-12-08 ~04:10 UTC): osd-dialog-keyboard (d68b337102) merged
  into web my-build as merge commit 4ac539a469, worktree removed (branch
  kept as upstream PR candidate). Image jellyfin-mybuild:dev rebuilt
  (sha256:66505918bbf2, labels server my-build@52fec3953e, web
  my-build@4ac539a469, packaging my-build@934c14b), container swapped
  healthy with no probes running. features/subtitles/browser: 7/7 GREEN
  (live-menu, mid-deletion incl. pinned-404 contract, subtitle-editor).
  features/syncplay/browser full directory: 18 passed, 3 skipped
  (env-gated soak/stutter), 0 failed - group-dialog-keyboard.spec.js FLIPPED
  GREEN (typed "fm abc" lands in the group-name input; no fullscreen, mute
  or play/pause side effect). PUSH-READY regenerated (web my-build 4ac539a469
  to push, first in push order).
- api: remote-control session-command matrix (BACKLOG item 2, done
  2026-12-08): features/sessions/api/remote-control-test.mjs rewritten as the
  full admin-controls-bob matrix (100 asserts, green x5 consecutive runs) -
  supersedes and CORRECTS the earlier 17-assert protocol spec: capabilities
  are declared via the supportsMediaControl QUERY param (the old spec's body
  POST was a no-op), delivery is NOT gated on capabilities at all, and the
  earlier claim that only opted-in sessions receive commands was wrong.
  Pinned: /Playing family enumerated from SessionController.cs (v12.4 has no
  separate /Playing/Seek route - Seek is Playing/{command}+seekPositionTicks
  query); ws delivery shapes (Play/Playstate/GeneralCommand, ControllingUserId
  on everything except Message -> DisplayMessage which carries all-zeros);
  remote /Playing does NOT set NowPlayingItem (record flips only when the
  target obeys and reports); no-ws target: 204 + silent drop, record
  untouched; authz cells bob->admin 403 / anon 401 / unknown session id 404
  for everyone (lookup precedes permission); missing/bad params 400;
  capabilities persist per device id across sessions (spec uses per-run
  device ids); SupportsRemoteControl (declared + live ws) gates only the
  controllableByUserId discovery filter. Playback stopped and all spec
  sessions cleaned up by the spec itself; sessions-test/churn still green.
- android: Maestro multi-header editor stress + persistence flows (item 1,
  done 2026-12-08): multi-header-stress-flow.yaml (5 entries, every pair
  bound to its own row via below-chains, Connect/Choose server stay
  reachable, 2 deletions re-asserted) + headers-persistence-flow.yaml
  (3 headers persisted by a real connect, force-stop + relaunch, all pairs
  read back from the editor - Room round trip through the real UI); full
  maestro suite 5/5 green on org.jellyfin.mobile.mc.debug.
- verify: mid-deletion [PINNED-BUG] flip (BACKLOG item 3, done 2026-12-08
  ~01:35): image jellyfin-mybuild:dev rebuilt (server my-build@52fec3953e,
  web my-build@9fda36ea87 incl. subtitle-track-errors 5813f98efa), container
  swapped, full features/subtitles/browser suite 5/5 GREEN. The spec's
  pinned block now asserts the FIXED contract: no unhandled rejection, the
  fix's own console.error on the page, the error toast visible, the dead
  track explicitly mode=disabled, playback alive, seek renders nothing.
- api: Quick Connect state machine (BACKLOG item 2, done 2026-12-08):
  features/quickconnect/api/quickconnect-test.mjs - 16 checks green. Full
  TV flow pinned: anonymous-device Initiate (token NOT required - the TV is
  unauthenticated by definition; only a bare no-header request 400s),
  anon secret-keyed Connect polling, Authorize defaulting to the calling
  user, token exchange (also tokenless) yielding the AUTHORIZING user's
  session, exchanged token passing /Users/Me. Edge pins: secret is NOT
  one-time (reusable until server expiry); cross-user authorize is 401
  (doc comment claims 403); no-header Initiate is 400 (doc claims 401).
- api: authz endpoint matrix (BACKLOG item 2, done 2026-12-08):
  features/authz/api/endpoint-matrix-test.mjs - 43 checks green. Pins the
  admin/non-admin/anon status for 13 endpoints + config-write elevation +
  /Sessions content filtering (bob sees only his sessions) + the
  open-by-design reads any authenticated user gets (full /System/Info,
  /System/Configuration GET, user list incl. other users - class
  [Authorize], verified against the v12.4 controller attributes). This is
  the server-side reference for the "UI affordances vs backend policy"
  class of bugs.
- browser spec: issue-3 mid-playback subtitle deletion (BACKLOG item 2):
  mid-deletion.spec.js PASS in the full features/subtitles/browser suite
  (5/5) - cues already fetched keep rendering after a second-session delete,
  a seek still works and lands on the exact cached cue, the re-fetch hits
  the fixed 404 (asserted precisely with the observed handling, see the new
  open web-bug item above), and a fresh session's OSD offers no subtitle
  menu (button hidden with zero streams); testvideo restored to 0 subtitle
  streams and SaveSubtitlesWithMedia restored each run.

- tab-leadership handover position regression: root-caused (QueueCore
  double-counted play time since the last queue change when advancing
  StartPositionTicks), fixed in web syncplay-fork (1fa1724cd9, cherry-picked
  d5027cb03b), spec tab-handover-position.spec.js verified GREEN on the
  rebuilt+swapped image.

- waiting-strip-stuck trend 8 -> 15 -> 31 (TABSDET 1/3/4): RESOLVED as
  observer over-counting, NOT a product bug. Reconstructed every
  waiting-strip window from all three events.jsonl: the strip was visible
  in 100% of samples where the server group state was Waiting and 0% of
  Playing/Paused samples (0 mismatches in ~1150 samples) - it clears
  promptly on group resume (every flagged window's next sample: waiting
  gone, group Playing/Paused). Web code agrees:
  jellyfin-web-contrib src/plugins/syncPlay/ui/groupBanner.js shows the
  strip on group-state-change only for state === 'Waiting' and removes it
  on any other state. The trend was two observer artifacts:
  (a) the incident refired on EVERY sample past the 8-sample threshold
  (no dedupe), so counts were per-sample, not per-window - real windows
  were 2 -> 5 -> 6 (TABSDET4's 26-sample window alone produced 19 of the
  31); (b) the threshold counted legitimate load-induced Waiting:
  gremlin set-queue churn (17 -> 31 -> 38 per run; each flagged window
  bracketed by 2-5 set-queues) legitimately keeps the group Waiting for
  minutes. Fix in features/syncplay/campaigns/browser-observer.mjs:
  "stuck" now means the strip lingers while the server says the group is
  NOT Waiting (genuine client-side failure to clear), threshold 2
  consecutive samples (guards the state-fetch/strip-read race), one
  incident per episode (latched), unknown group state never counts, and
  the sample event now records groupWaiting. Replayed the new detector
  over all three runs' samples: 0 incidents. No web/server change; no
  rebuild needed.
- android vs the headers-double (BACKLOG item 3): the TRUE client E2E stands
  and passes green - features/headers/android/e2e-double.mjs (~7 min, fully
  re-runnable: emulator prep incl. hosts + CA-into-zygote's-Conscrypt-view,
  APK install, then all asserts scripted). Full run PASS: connect through
  the header-enforcing TLS edge via the app's real editor (2-entry CF pair),
  the WebView served jellyfin-web through the new CF_Authorization cookie
  bridge (not the login.test rejection page), web login + browse, NATIVE
  media3 playback of longvideo verified server-side (PositionTicks 1.0s ->
  30.9s across a 30s window), clean stop, in-session tunnel down surfaces
  as a network error and recovers when frpc returns, wrong-secret /
  tunnel-down / reject403 connect attempts all render the clean "Tried N
  candidates..." error with the app alive and retryable, boundary intact
  before and after. TWO genuine app bugs found + fixed on the android fork
  (my-build 93d71b4a): (1) a malformed header name (stray space) crashed
  the app at connect time - IllegalArgumentException from
  CustomHeadersInterceptor on the OkHttp dispatcher thread -> FATAL
  EXCEPTION (logcat captured twice); the editor now trims/drops incomplete
  entries and the interceptor skips headers okhttp would reject. (2) the
  CloudflareAccessManager token->cookie exchange required a 2xx response,
  but Cloudflare Access answers a valid service token with a REDIRECT
  carrying the CF_Authorization cookie (and jellyfin's own GET / answers
  302 -> web/), so the exchange could never succeed behind real Access;
  success is now the cookie, not the status class. The double's caddy edge
  gained the matching Access fidelity: valid service-token headers are
  answered with Set-Cookie: CF_Authorization=<jwt> and a valid cookie alone
  is accepted (the WebView path; double-test.mjs still 37/37). API-35
  emulator notes in features/headers/android/README.md (zygote mount
  namespace + SELinux labels on copied certs - the two CA-trust traps).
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
  PASS 17 asserts): Playstate ws delivery, query-param seek position,
  obey-then-report semantics, REST-only sessions receive nothing.
  (Superseded 2026-12-08 by the full remote-control matrix above, which
  also corrected its capabilities claim: delivery is NOT opt-in - the
  spec's body-based /Sessions/Capabilities call was a no-op, the flag is
  the supportsMediaControl QUERY param and only feeds the discovery
  filter.)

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
