# Phase 3 verification — jellyfin-qa battery against the 13.0.0 my-build line

Run: 2026-12-08 (migration-verification agent, upstream-rebase plan §5).
Server under test: container `jellyfin-dev13` on **http://localhost:8097**, image
`jellyfin-mybuild:dev13` = `sha256:9597febffc0a065fa4278200ea40a48910afcef93043980184af627fc0464a97`
(image labels: server `my-build@2a9b37fcf4`, web `my-build@4e86be3846`, packaging
`my-build@faad124`; `JELLYFIN_VERSION=13.0.0` build arg; `/System/Info` reports 13.0.0).
Fresh data dir `jellyfin-qa/jellyfin-data13`; media = the shared
`jellyfin-qa/jellyfin-data/media` (testvideo/longvideo/TheHumanEquationFinal),
mounted read-only; users admin/adminadmin + bob/bobbob, one Movies library.
The container is **left running** for orchestrator follow-ups.
Build provenance script: `setup/build-server-image-dev13.sh` (= `setup/build-server-image.sh`
with `JELLYFIN_VERSION=13.0.0`; the original script is untouched).

## How the battery is run against :8097

Harness BASE overrides (committed 300af7e): api specs honor `TEST_BASE`, playwright
configs + browser helpers honor `JF_BASE`. Both must be set for the browser suites —
the specs drive the UI through `JF_BASE` but their api-side helpers
(uploads/baselines/trims) go through `lib/api.mjs` (`TEST_BASE`); pointing only one
of them at :8097 silently splits the run across two servers (that produced phantom
baseline failures during bring-up). `features/resume/browser`'s transcode-resume spec
also needs `CONTAINER=jellyfin-dev13` for its in-container ffmpeg count (it defaults
to the shared `jellyfin-dev`). Invocation:

    cd features/<area>/browser && \
      JF_BASE=http://localhost:8097 TEST_BASE=http://localhost:8097 \
      [CONTAINER=jellyfin-dev13] npx playwright test          # one suite at a time
    TEST_BASE=http://localhost:8097 node features/<area>/api/<spec>.mjs   # api specs

## API battery (all suites green except by-design red pins)

| Suite | Spec | Pass/Fail | Notes |
|---|---|---|---|
| syncplay | syncplay-test phase21/22/25/26 | 27/0 | membership, ghost groups, waiting, heartbeat |
| syncplay | permissions-test | 58/0 | private groups, invites, revoke/decline, solo |
| syncplay | idle-sweep-test (180/60) | 9/0 | ghost member swept in window, group kept alive |
| sessions | sessions-test (identity) | 12/0 | per-device sessions, token rotation, ws merge |
| sessions | churn-test | 4/0 | rapid auth/logout churn, no stale sessions |
| sessions | remote-control-test | 100/0 | delivery matrix, no-ws drop, authz, capabilities |
| resume | progress-races | 5/0 | last-writer, stale-tab bug pinned, played gates |
| resume | userdata-dedup-test | 27/0 | [#18385] regression pins GREEN (upstream fix in 13.0) |
| library | item-details / items-query / watched-state | 55/0 | details, search/sort/paging, played machine |
| library | alt-versions-test | 16 pass / **3 red [#18787]** | clean grouping path green; FK-failure pins red |
| subtitles | subtitle-lifecycle-test | 41/0 | incl. [RED-until-rebuild] pins GREEN on this line (SubtitleChanged push, surfaced download failures, 404 deleted streams — server commit ae7e351bec IS in this line) |
| subtitles | subtitle-permissions-test | 25/0 | after re-pin, see below |
| subtitles | mks-first-request-test | 6 pass / **1 red [#18604]** | first .mks request 404, retry recovers |
| subtitles | stream-index-stability-test | 16 pass / **5 red [#17681]** | embedded index renumbering on external add/remove/delete |
| authz | endpoint-matrix-test | 45/0 | one transient 500, see findings; rerun green |
| authz | unauth-endpoints-test | 31 pass / **5 red [#13983/#13988/#13985]** | unauth attachment/image/subtitle-stream cells |
| quickconnect | quickconnect-test | 20/0 | initiate/authorize/exchange, edge codes |
| playlists | playlists-test | 108/0 | incl. the 3 known playlist-share bug pins reproducing as documented (share-wipe race, remove-share no-op, 500 NRE) |

API totals: **555 pass / 14 red**, every red a by-design [ISSUE #NNNN] pin (see below).

## Browser battery (chromium, one suite at a time, workers=1)

| Suite | Result | Notes |
|---|---|---|
| subtitles | **7 passed / 0 failed** | live-menu x2, mid-deletion x2, subtitle-editor x3; 1 spec re-pinned (see re-pins) |
| syncplay | **20 passed / 0 failed / 3 skipped** | banner, group lifecycle, permissions UI, playback, tab leadership/handover, stutter basic; skips = soak (SOAK_MINUTES) + HEVC/net stutter variants, skip by design |
| resume | **5 passed / 0 failed** | abrupt-close, cross-device, multi-tab stale, near-end-quit, transcode-resume (with CONTAINER=jellyfin-dev13) |
| sessions | **1 passed / 0 failed** | session lifecycle |
| library | **1 passed / 0 failed** | watched badge |

Browser totals: **34 passed / 0 failed / 3 skipped**.

## Re-pins to the 13.0 contract (intentional behavior, committed)

1. `features/subtitles/api/subtitle-permissions-test.mjs` (commit 300af7e): an
   invalid remote-subtitle DOWNLOAD id no longer returns the v12.4 false-204 — it
   surfaces an error (observed 500). Intentional on this line: server commit
   `ae7e351bec` "Subtitles: push SubtitleChanged to sessions, surface download
   failures, 404 deleted streams" rethrows after logging. Two assertions re-pinned
   204 → >=400; verified green.
2. `features/subtitles/browser/specs/live-menu.spec.js` (this commit): the
   button-appears-live poll now summons the OSD (`mouse.move`) while polling. The
   feature itself is intact on 13.0 — the `hide` class lifts within ~2 s of the
   SubtitleChanged push — but the bare `isVisible()` poll races the *upstream OSD
   idle-hide* (`hideMainOsdControls` → `.videoOsdBottom-hidden`, code unchanged
   v12.4 → 13.0): on 13.0 the player init takes longer, so the OSD auto-hides
   before the poll catches the button. Polling with the OSD summoned keeps the
   contract "appears without a reload" and is how a user sees it. Verified green.

## By-design red pins still outstanding (flip when the issue-fix branches merge)

All of these are [ISSUE #NNNN] red-by-design pins whose fix branches are NOT in
this image yet. They go green when the server `my-build` line absorbs the fix
branches (being merged in parallel):

| Pin | Spec(s) | Red cells |
|---|---|---|
| [#18787] alt-versions FK loss | library/api alt-versions-test | 3 (plain-Folder phase loses the version; scan errors) |
| [#18604] .mks first-request 400/404 | subtitles/api mks-first-request-test | 1 |
| [#17681] MediaStreams index instability | subtitles/api stream-index-stability-test | 5 |
| [#13983/#13988/#13985] unauth endpoint family | authz/api unauth-endpoints-test | 5 |
| playlist share model (3 bugs) | playlists/api playlists-test | pinned as documented reproductions (assertions pass while the bug reproduces) |

## Findings (recorded, product code NOT touched)

1. **Transient 500 on /System/Info** (observed once, rerun green): on the first
   touch of a fresh cache dir, `GetTranscodePath()` → `CreateAndCheckMarker` →
   `FileHelper.CreateEmpty` opens the `.jellyfin-transcode` marker with
   `FileShare.None` and no concurrency guard; two concurrent first calls both
   pass the `File.Exists` check and the loser's IOException bubbles up as a 500
   on whichever request resolved `TranscodingTempPath` first. Code is identical on
   v12.4 (pre-existing upstream race, only exposed by a fresh data dir + parallel
   first requests). Low severity, self-healing after the marker exists.
2. **Harness, not product**: transcode-resume's ffmpeg probe defaults to the
   shared `jellyfin-dev` container; against any second server it needs
   `CONTAINER=<name>`. Worked around via env (spec already supports it).
3. **Harness, not product**: browser specs whose api-side helpers read
   `lib/api.mjs` require BOTH `JF_BASE` and `TEST_BASE` when pointed at a
   non-default server (documented above; the split produced phantom
   zero-baseline/upload failures during bring-up).

## Verdict

The 13.0.0 my-build line (server 2a9b37fcf4 + web 4e86be3846 + packaging faad124)
passes the full jellyfin-qa battery: 555 API + 34 browser assertions green, zero
unexpected failures; every red is a by-design issue pin whose fix lands with the
five issue-fix branches. The two intentional-contract re-pins are committed. The
line is READY for the image flip step; `jellyfin-dev13` stays up on :8097 for
follow-ups (re-verify the [#NNNN] pins there after the fix branches merge).

## Closing: post-fix-merge battery (2026-12-08, final image)

Image flip after the six fix branches merged into server `my-build`. Final
image `jellyfin-mybuild:dev13` = `sha256:f0f52e1bc8ce...` (labels: server
`my-build@b53a0ddc45`, web `my-build@4e86be3846`, packaging
`my-build@faad124`; `JELLYFIN_VERSION=13.0.0`). `jellyfin-dev13` swapped on
:8097 (same `jellyfin-data13`), healthy, 13.0.0.

Note on `b53a0ddc45`: the merge of `issue-12999-apikey-playlists` (7f108fd8af)
was verified BROKEN first — the earlier merge with `playlist-share-fixes` had
kept the share-fixes library-cache body of `PlaylistManager.GetPlaylistForUser`
and dropped the #12999 empty-user tolerance, so every user-checked
`/Playlists` route still 400'd with "Guid can't be empty" for API keys
(apikey-playlist spec 7/7 red on image 696ac532e130 / server 7f108fd8af).
Fixed on the merge line (`b53a0ddc45`: library-cache resolution AND
empty-user tolerance combined; controllers' `User.GetIsApiKey()` checks
remain the gate), image rebuilt, spec flipped 7/7 green x2.

Full API battery on the final image (node from repo root,
`TEST_BASE=http://localhost:8097`; one spec at a time, syncplay slowest last;
no playwright by design):

| Suite | Spec | Result |
|---|---|---|
| library | item-details / items-query / watched-state | 3x green |
| library | alt-versions-test | green ([#18787] pins green, x2) |
| library | apikey-playlist-test | green (7/7 [#12999] pins flipped, x2) |
| playlists | playlists-test | green (9 [FLIP-ON-REBUILD] share-model asserts green) |
| subtitles | subtitle-lifecycle / subtitle-permissions / language-match | 3x green |
| subtitles | mks-first-request-test | green ([#18604] pin green) |
| subtitles | stream-index-stability-test | 4/5 [#17681] pins green; 1 residual red (below) |
| authz | endpoint-matrix-test | green |
| authz | unauth-endpoints-test | [#13983]/[#13985] pins green; 2 residual reds (below) |
| quickconnect | quickconnect-test | green |
| sessions | sessions-test / churn-test / remote-control-test | 3x green |
| resume | progress-races / userdata-dedup-test / resume-limit-test | 3x green (incl. the #18369 resume-limit guard) |
| headers | double-test | green |
| syncplay | syncplay-test / permissions-test | 2x green |
| syncplay | session-cleanup-test (fast) / idle-sweep-test (180/60) | 2x green |

Residual reds, all BY DESIGN and documented in their spec headers (the only
nonzero exits in the battery):

1. `unauth-endpoints-test`: 2x [#13988] raw-image anonymous pins - the merged
   issue-13991 branch (da7dc3b6a0) gates only attachment + subtitle-stream
   endpoints, not ImageController; a #13988 branch is still outstanding.
2. `stream-index-stability-test`: 1x [#17681] survivor-index pin - the fix
   recomputes external indexes from embeddedMax+1 on every refresh, so
   deleting the FIRST of two externals still renumbers the survivor
   (3->2 observed); persisting external indexes across deletes is the
   remaining work.

Everything else green: 23/25 specs exit 0, zero unexpected failures, zero
regressions from the six merges (the earlier-flipped specs all stayed green
on this image). The 13.0.0 line (server b53a0ddc45 + web 4e86be3846 +
packaging faad124) is verified ready; PUSH-READY regeneration can list
server `my-build` (b53a0ddc45) as to-push.

## Closing cycle: final rebuild + full verification (2026-12-08)

Final image `jellyfin-mybuild:dev13` = `sha256:3b1508d5d814...` (labels:
server `my-build@883d4e7594`, web `my-build@4e86be3846`, packaging
`my-build@faad124`). `jellyfin-dev13` swapped on :8097, healthy, 13.0.0.

**#18077 regression found and fixed on the branch:** the first rebuild
(image `112b20c46924`, server `340bc9ee8b`) flipped the #13988 pins green
but the hidden-dir-scan spec's CONTROL row went red - dot-named folders
NESTED inside a top-level folder escaped the hidden glob because
`ItemResolveArgs.GetActualFileSystemChildren()` filters a top-level
folder's children with that folder's own parent (the library folder,
`IsTopParent=true`), so the exemption also matched them; they leaked into
`MovieResolver.FindMovie`'s `multiDiscFolders` and demoted ordinary movie
folders to plain Folders (the movie lost its folder-derived name; any
movie folder containing a hidden subfolder would hit the same). Narrowed
on the branch: the dot-dir must sit DIRECTLY inside the library folder
(branch commit `00c4d31de0`, unit tests pin it; 39/39 green), re-merged
as `883d4e7594`, rebuilt.

**Pin flips (all x2 consecutive):** [#18077] dot-dir scans + control row
+ junk/nested guards all green ("All pins green"); both [#13988]
raw-image anon pins green (401) with the bob token rows. **Full API
battery: 26/26 specs exit 0** (two known transients - the
LibraryChanged websocket window and the documented one-off /System/Info
500 - both rerun green; the #17681 survivor pin was re-pinned green per
the contract decision aabc5e9).

**Browser pass (5 suites, JF_BASE+TEST_BASE=:8097, one at a time):**
subtitles 7 passed; syncplay 20 passed / 3 skipped (env-gated);
resume 5 passed; sessions 1 passed; library 1 passed - **34 passed /
0 failed / 3 skipped**.

**IMAGE-LOAD FINDING (issue-13988 caveat - captured, NOT fixed; the
orchestrator decides):** on the authenticated Movies screen every
poster request 401s:

    GET /Items/{id}/Images/Primary?fillHeight=180&fillWidth=320&quality=96&tag=...
      -> 401 (e.g. item e3d213d5..., 6128b5f9...=testvideo, 3e5f5b42...;
      4/4 observed requests all 401)

The web client renders images via plain `<img src>` with NO credentials
(no Authorization header, no api_key query param), so gating
ImageController breaks poster/backdrop rendering for the stock web UI -
all 5 browser suites still pass because none assert images. The login
page itself is clean (no branding/splash configured; /UserImage and
/Branding/Splashscreen were deliberately left public). Options for the
orchestrator: web-side credentials on image URLs (the same
ApiKey-in-URL mechanism StreamInfo/MediaInfoHelper already use for
subtitle/attachment DeliveryUrls), or a narrower server gate.

**Verdict:** server line `883d4e7594` is API- and browser-green with the
image-load caveat above. PUSH-READY: GO for everything EXCEPT the
`issue-13988-imagecontroller-authz` branch, which needs the image-URL
credential decision first (its raw-image gating breaks stock web UI
posters as merged).

## Addendum: #13988 reverted from my-build (orchestrator decision, 2026-12-08)

The image-load finding above is decisive: every official client loads raw
image URLs credential-less (plain `<img>`), so gating ImageController
breaks stock-client poster/backdrop rendering. `git revert -m 1
340bc9ee8b` on my-build = **`dae5753e69`** ("Revert \"Merge
issue-13988-imagecontroller-authz into my-build\""); ImageController.cs
verified byte-identical to the pre-branch state. The branch
**`issue-13988-imagecontroller-authz` is preserved as the upstream PR
candidate** (recreated at `ff23a17055`, the merge's second parent, after
the merge agent had deleted the local branch ref). Prerequisite for
re-landing it: an upstream-coordinated credential mechanism for client
image loads (e.g. ApiKey-in-URL like the subtitle/attachment DeliveryUrl
mechanism StreamInfo/MediaInfoHelper already use).

Verification on the reverted image `sha256:c6a4a3f87da2...` (labels:
server `my-build@dae5753e69`, web `my-build@4e86be3846`, packaging
`my-build@faad124`), build gate `dotnet build
Emby.Server.Implementations -c Debug` zero errors:

- authz unauth-endpoints: exits non-zero on EXACTLY the 2 [#13988]
  red-by-design pins (anon raw image 200 + JPEG bytes; by-name handler
  runs without auth), x2 consecutive; #13983/#13985 and token rows green.
- library apikey-playlist: 7/7 [#12999] pins green x2.
- library hidden-dir-scan: All pins green x2 ([#18077] dot-dir scans,
  control row, junk/nested guards).
- Poster spot-check on testvideo: authenticated GET
  /Items/{id}/Images/Primary -> 200 (9402-byte JPEG, renders); anonymous
  -> 200 (documented #13988 bug, upstream-consistent).

Final line state: server `my-build@dae5753e69` (all six issue fixes
except the reverted #13988 image gating), web `my-build@4e86be3846`,
packaging `my-build@faad124` - GO for PUSH-READY regeneration
(`issue-13988-imagecontroller-authz` listed as the PR-candidate branch
pending the client-credential prerequisite, not as part of my-build).

## Addendum: web merge batch — final image cycle (2026-12-08)

Web `my-build` @ `5fa2e7f779`: merged `issue-18851-markwatched`
(`19c8b598fa`, resume-query invalidation after mark played/unplayed) as
`4d1fd3d720` and `issue-8399-search-xss` (`df3799296e`, search section
title rendered as text) as `5fa2e7f779` — both `--no-ff`, one merge
commit per branch. Semantic check: disjoint areas (emby-playstatebutton
vs SearchResultsRow, zero shared files). Web gate: eslint on the two
changed files rc=0; `tsc --noEmit` rc=0. Worktrees wt-issue-18851 and
wt-issue-8399 removed; both branches kept as upstream PR candidates.

Final image `sha256:d9aa2e6914cd...` (labels: server `my-build@dae5753e69`,
web `my-build@5fa2e7f779`, packaging `my-build@faad124`); `jellyfin-dev13`
swapped on :8097, healthy.

**#18851 flip (2/2 pins green x2):** the card leaves Continue Watching
within the refresh window, and no reload resurrects it. Flip nuance: with
the fix bob's resume list is empty after the click, so the section
itself legitimately hides — the spec's reload step no longer requires
the section visible (count() on the hidden section; the pre-fix spec's
waitFor(visible) was itself a stale-card artifact).

**No web-merge regressions:** #8399 guard green (features/search/browser
search-xss.spec.js, 10 asserts); full features/resume/browser 6/6 passed
(incl. the flipped dashboard-markwatched); playlists API matrix all
green.

**Final line:** server `my-build@dae5753e69` + web `my-build@5fa2e7f779`
+ packaging `my-build@faad124`. Zero red pins remain anywhere in the
battery except the 2 documented, deliberate #13988 red-by-design anon
pins (branch preserved as PR candidate pending an upstream-coordinated
client image-credential mechanism). **GO for PUSH-READY regeneration.**

## Addendum: wave-3 first merge batch (2026-12-08)

Server `my-build` @ `c8390cf152`: merged `issue-12927-admin-empty-password`
(`62633e039d`, UserManager.UpdatePolicyAsync passwordless-promotion
guard) as `714fa88707` and `issue-18652-stopencoding-openapi`
(`801e50de14`, per-operation IgnoreApi so StopEncodingProcess is
documented while the internal legacy hls getters stay hidden) as
`c8390cf152` — both `--no-ff`, disjoint areas (UserManager vs
HlsSegmentController, zero shared files; both hunks verified). Gate:
`dotnet build Jellyfin.Api -c Debug` 0 errors; `UserManagerUpdateUserTests`
6/6 green. Worktrees wt-issue-12927 / wt-issue-18652 removed; branches
kept as upstream PR candidates.

Image `sha256:e46773fbaf7c...` (labels: server `my-build@c8390cf152`, web
`my-build@5fa2e7f779`, packaging `my-build@faad124`); `jellyfin-dev13`
swapped in a probe-quiet window, healthy on :8097.

**Flips: 5/5 pins green x2** — [#12927] promotion rejected (400),
IsAdministrator stays false, empty-password session stays non-admin (plus
the with-password promotion regression rows); [#18652]
"/Videos/ActiveEncodings" documented with its DELETE operation, internal
/hls/ routes stay hidden (guard green).

**Regression spot-suites:** authz endpoint-matrix green; playlists API
all green; unauth-endpoints exits non-zero on exactly the 2 documented
[#13988] red-by-design anon pins (the steady state since the revert —
no new reds).

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-3 second batch — #18387 user-updated WS (2026-12-08)

Server `my-build` @ `50e0fa3f88`: merged `issue-18387-user-updated-ws`
(`0c5a190e3f`, publish UserUpdatedEventArgs in the profile-image paths -
new IUserManager.UpdateProfileImageAsync for uploads,
ClearProfileImageAsync for delete/replace; the general UpdateUserAsync
deliberately does NOT publish, SessionManager stamps through it) as
`50e0fa3f88` — `--no-ff`. Semantic check: the branch's 2-line
ImageController hunk (PostUserImage swap to UpdateProfileImageAsync)
touches a different region than the reverted #13988 attributes (base =
the reverted blob), and its UserManager hunks (UpdateProfileImageAsync /
ClearProfileImageAsync) don't overlap the #12927 UpdatePolicyAsync
guard. Gate: `dotnet build Jellyfin.Api -c Debug` 0 errors. Worktree
wt-issue-18387 removed; branch kept as the upstream PR candidate.

Image `sha256:c69cabab4078...` (labels: server `my-build@50e0fa3f88`,
web `my-build@5fa2e7f779`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097.

**Flip: 4/4 pins green x2** — a "UserUpdated" WS message carrying the
changed user's Id arrives on the user's socket after BOTH profile-image
operations (upload and delete); the green control rows (PrimaryImageTag
set/cleared, authz enforced, contrast publisher, socket plumbing) all
stay green.

**Regression spot-suites:** sessions churn-test green; sessions
remote-control-test green (100-assert matrix, no FAIL lines).

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-3 third batch — #17908 date-added replace (2026-12-08)

Server `my-build` @ `83eb455105`: merged `issue-17908-date-added-replace`
(`baf23f9054`, Folder.ValidateChildrenInternal2 +23: a same-named
replacement video at a new path inherits the removed item's DateCreated
before CreateItems, date-scanned mode only) as `83eb455105` — `--no-ff`.

**Semantic check (critical, passed):** the #18787 alternate-version
reparent fix lives in Video.cs (RefreshMetadataForVersions) — a
DIFFERENT file and scan stage from the #17908 Folder.cs removed-item
loop; my-build's Folder.cs was byte-identical to the branch's upstream
base pre-merge, so the merge is a clean application with zero text
interaction. The two mechanisms compose: #17908 fires only when a
removed Video has a same-Name replacement among newItems (the Radarr
quality-upgrade shape); the #18787 stale-cached-child scenario has no
same-named new item, so the matcher cannot fire there. Post-merge both
hunk families verified present in the tree.

Gates: `dotnet build MediaBrowser.Controller` and `Jellyfin.Api`
(-c Debug) both 0 errors. Worktree wt-issue-17908 removed; branch kept
as the upstream PR candidate.

Image `sha256:50974cee59ba...` (labels: server `my-build@83eb455105`,
web `my-build@5fa2e7f779`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097.

**Flip: 2/2 pins green x2** — DateAdded preserved across a path-changing
(.mkv -> .mp4) replacement, and the replaced movie stays at its ORIGINAL
Recently Added position (not pushed to the front).

**Regression spot-run:** alt-versions green (both the [#18787]
stale-cache pins and the clean grouping path — the composition proof),
apikey-playlist 7/7 green, hidden-dir-scan all-green. No FAIL lines
anywhere.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-3 fourth batch — #18306 + #18286 (2026-12-08)

Server `my-build` @ `a8e407e4cd`: merged
`issue-18306-version-label-brackets` (`3be5652693`,
BaseItem.GetCommonVersionPrefix boundary-cut: when the shared prefix ends
at a token boundary and a version continues with a version delimiter right
at the divergence, cut there so the shared descriptor cannot leak into
every label) as `9e05610738`, and `issue-18286-rc-sessions-broadcast`
(`bb78780e2c`, SessionInfoWebSocketListener own-sessions filter carve-out
for users holding EnableRemoteControlOfOtherUsers - mirrors the permission
SessionManager.AssertCanControl checks) as `a8e407e4cd` — both `--no-ff`,
disjoint files (BaseItem.cs+tests vs SessionInfoWebSocketListener.cs,
zero shared files; hunks verified). Gate: `dotnet build Jellyfin.Api -c
Debug` 0 errors; BaseItemTests **64/64 green**. Worktrees
wt-issue-18306 / wt-issue-18286 removed; branches kept as PR candidates.

Ops note: the first swap attempt crashed on startup - the host disk had
filled to 100% (1010MiB free) and the server's 2GiB free-space guard
refused to start. `docker builder prune` reclaimed 5.27GB (per the
workspace disk rule); the swap then succeeded.

Image `sha256:1c76160b57fd...` (labels: server `my-build@a8e407e4cd`,
web `my-build@5fa2e7f779`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097.

**Flips: 2/2 pins green x2** — [#18306] the bracket case shortens to
"480p" / "[Fullscreen] - 480p" (control/descriptor/midword cases stay
green); [#18286] the controlled session appears in the non-admin
controller's Sessions broadcast.

**Regression spot-run:** sessions churn green, remote-control-test green
(100-assert matrix), library sort-order green; BaseItemTests 64/64. No
FAIL lines anywhere.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-3 final batch — #18379 episode-parser cluster (2026-12-08)

Server `my-build` @ `07698c7870`: merged `issue-18379-episode-parser`
(`418be62caf`, +54/-2: leading "NN - Title" Kodi expression anchored to
the final segment, SeasonPathParser parent-strip for channel-id folders,
SeriesResolver fullName check) as `07698c7870` — `--no-ff`. Semantic
check: parser-side only, zero other parser changes on the line (empty
log vs the upstream base for Jellyfin.Naming/Emby.Naming). Gate:
`dotnet build Emby.Server.Implementations -c Debug` 0 errors;
**Jellyfin.Naming.Tests 709/709 green**. Worktree wt-issue-18379
removed; branch kept as the upstream PR candidate.

Ops: the rebuild refilled the disk to 99% (2.1GB free, under the 2GiB
guard) - `docker builder prune --all` reclaimed 56.1GB per the workspace
disk rule (next builds pay a full dotnet publish). Swap in a clean
window; healthy.

Image `sha256:c5670b36e034...` (labels: server `my-build@07698c7870`,
web `my-build@5fa2e7f779`, packaging `my-build@faad124`);
`jellyfin-dev13` healthy on :8097.

**Flip: 7/7 pins green across the 4 cluster rows** (verified green x3
consecutive; the first post-swap run hit a cold-scan linkage lag -
Sundefined/Eundefined - clean on every rerun): [#18379] "02 - Spanish
101.mkv" is episode 2 of Season 1 (title number not read as 1x01);
[#18792] the channel-id folder's two videos are two separate episodes,
no inherited season/episode numbers, no merged versions; [#18522] the
A-Team year-less season folder does not spawn a duplicate season;
[#18793] the mixed movies-and-shows library detects the series with
both episodes.

**Regression spot-run (library-scan adjacent, all green):**
hidden-dir-scan, alt-versions, date-added-replace — RC=0 each, no FAIL
lines: the parser fix did not disturb the scan-path fixes.

**Wave-3 pipeline closed.** Final line: server `my-build@07698c7870` +
web `my-build@5fa2e7f779` + packaging `my-build@faad124`. All wave-3
branches verified merged with their pins green; branches preserved as
upstream PR candidates. Ready for the morning PUSH-READY regeneration.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-4 first batch — #18205 + #18651 (2026-12-08)

Server `my-build` @ `e07ec71fbd`: merged
`issue-18205-version-date-info` (`2a98221647`, nullable
MediaSourceInfo.DateCreated populated in BaseItem.GetVersionInfo) as
`66fdfa4ec7`, and `issue-18651-nfo-saver-collision` (`2125995225`,
MovieNfoSaver prefers the existing candidate NFO instead of writing a
second movie.nfo) as `e07ec71fbd` — both `--no-ff`, disjoint file sets.

**Semantic check (passed):** #18205's BaseItem hunk (GetVersionInfo,
line ~1242 area) is disjoint from the merged #18306 boundary-cut
machinery (GetCommonVersionPrefix at ~1456/1477, boundary comment at
~1348) — both hunk families verified present in the merged tree; the
version-date spec's own #18306-guarded label rows double as the live
composition proof. #18651 is XbmcMetadata-only, no interaction. Gate:
`dotnet build Emby.Server.Implementations -c Debug` 0 errors (its unit
suite 41/41 was verified by the branch author). Worktrees removed;
branches kept as PR candidates.

Image `sha256:f8efb2bbd76b...` (labels: server `my-build@e07ec71fbd`,
web `my-build@5fa2e7f779`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097.

**Flips: 7/7 pins green** — [#18205] every MediaSource exposes its own
DateCreated, the versions keep their arrival order, and PlaybackInfo
parity holds (x2); [#18651] no second movie.nfo, the existing
`<name>.nfo` carries both edits, rescan agrees (green x3 consecutive —
one setup scan-timing flake on the first post-swap run, clean on every
rerun).

**Regression spot-run:** version-label-brackets green (the #18306
neighbor), sort-order green; alt-versions' own pins all green — its
teardown saw a transient 4th movie that was a leftover from a
concurrently running probe (library verified back to exactly the 3
baseline items immediately after; rerun RC=0).

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-4 second batch — #18809 + #18362 (2026-12-08)

Server `my-build` @ `57e92643ff`: merged
`issue-18362-person-rename` (`147b7fb164`, PeopleRepository.UpdatePeopleName
carries the credit rows over on a person rename; GetPerson/GetPersonId name
fallbacks) first as `4e2c4ee94b` (clean), then
`issue-18809-rename-collection-drop` (`1bd4f55268`, Folder.cs deferred
deletion + RerouteLinkedChildReferencesAsync) as `57e92643ff` — both
`--no-ff`, worktrees removed, branches kept as PR candidates.

**Folder.cs conflict resolution (consolidated):** #18809 inserted in the
same `item.IsFileProtocol` region of `ValidateChildrenInternal2` as the
merged #17908 DateCreated-inheritance block. Per the branch author's
analysis, the #18809 deferred path subsumes the #17908 inheritance (same
guarded condition, merge-order-insensitive), so the resolution kept the
single #18809 consolidated block and dropped the redundant #17908 block.
The live composition proof is below: the #17908 spec stays green on this
image. No both-blocks flag needed.

Gates: `dotnet build` on Emby.Server.Implementations AND Jellyfin.Server
(`-c Debug`) — 0 errors each (the branch author's suites: 1184/1184 for
#18362).

Image `sha256:62ab275814d2...` (labels: server `my-build@57e92643ff`,
web `my-build@5fa2e7f779`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097.

**Flips: 6/6 pins green** — [#18362] the movie's cast lists the person
after the person rename, /Persons finds it under its new name, PersonIds
still resolves the referencing movies (x2); [#18809] the renamed movie
stays in its collection, ChildCount unchanged, rename-back keeps the
membership (green x3 consecutive — the first post-swap run hit the usual
cold-scan membership lag, members: [none], clean on every rerun).

**Critical regression spot-run (Folder.cs composition, all green):**
date-added-replace (#17908 pins stay green — the consolidation proof),
alt-versions, shows-parser — RC=0 each, no FAIL lines.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-4 third batch — #18319 + #18539, server + web (2026-12-08)

Server `my-build` @ `134178cdfb`: merged
`issue-18319-playlist-tags-policy` (`8ceb7aa034`, TranslateQuery.cs — the
playlist-only AllowedTags exemption now mirrors Playlist.IsVisible: owner
OR OpenAccess OR shared-with-user) as `bc14b4dd20`, and
`issue-18539-collection-person-guard` (`48bb9a7e30`, CollectionManager
ignores Person ids with a warning) as `134178cdfb` — both `--no-ff`,
disjoint files, clean merges. Web `my-build` @ `5130575b20`: merged
`issue-18539-actor-addcollection` (`c34370131b`, itemHelper invalidTypes
+= 'Person', the web root cause) as `5130575b20` — eslint gate rc=0.
Worktrees wt-issue-18319 / wt-issue-18539 / wt-issue-18539-web removed;
all three branches kept as upstream PR candidates.

Gates: `dotnet build` on Emby.Server.Implementations AND
Jellyfin.Server.Implementations (`-c Debug`) — 0 errors each.

Image `sha256:8cd5256ba696...` (labels: server `my-build@134178cdfb`,
web `my-build@5130575b20`, packaging `my-build@faad124`); both fix
markers verified present in the compiled DLLs (UTF-16 grep) before the
swap. `jellyfin-dev13` healthy on :8097.

**Swap incident (resolved, no data impact):** the first re-run of the
container mounted `jellyfin-data13/media` (an empty docker-created dir)
instead of the shared `jellyfin-data/media` the 13.0 line documents.
The server skipped the "inaccessible or empty" library folder without
pruning any DB rows; the actor spec's scan-setup pins caught it
immediately (crafted movie never appeared). Re-swapped with the correct
mount; baseline library intact (longvideo, testvideo,
TheHumanEquationFinal), all suites green on the corrected container.

**Flips: 4/4 pins green** — [#18319] the public playlist and a shared
playlist both stay in the tag-restricted user's listing (x2);
[#18539] adding the person id leaves ChildCount unchanged and a mixed
[movie, person] payload adds only the movie (x2).

**Regression spot-run (all green):** playlists API matrix
(collection-lock, playlists, private-playlist-share,
public-playlist-tags-policy) + rename-collection-drop + nfo-saver-collision
— RC=0 each, no FAIL lines in the fresh logs.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-4 fourth batch — #15151 + #18341 (fix-the-fix cycle, 2026-12-08)

First merges: `issue-15151-nextup-deleted-episode` (`de9f79d385`,
NextUpService placeholder-userdata recovery) as `482e9c05b3` (clean),
and `issue-18341-parental-tags-episodic` (`074ff63890`, whitelist-wins-
over-blocked-ancestor in IsVisibleViaTags + the SQL filter; the
expected TranslateQuery conflict with #18319 auto-merged per the
recipe — the 3-way playlist exemption stayed intact) as `5bb99e5673`.
First image `aecb4a59ae21` — **both specs stayed red**, and neither pin
was a merge artifact: two genuine branch-fix bugs.

**Fix-the-fix (both on their branches, re-merged, no flag):**
1. #15151 `dd7094445c`: the recovery lookup read
   `SeriesPresentationUniqueKey` off the SERIES row, where the column is
   always null (it is an episode-level copy of the series'
   `PresentationUniqueKey`, the key the Next Up join actually groups
   by). Live-DB proof: the placeholder UserData row exists with the
   42-char episode key; the series row carries PresentationUniqueKey.
2. #18341 `16cf2e9038`: the by-id (GetItemById → IsVisibleStandalone)
   and listing (Folder.GetItems post-filter) paths also run
   IsVisibleStandalone, whose ancestor walk re-checked every parent
   with the blocked-tags policy — a blocked series/season still doomed
   the whitelisted episode. `skipBlockedTagsCheck` is now threaded
   through IsVisible/IsParentalAllowed/IsVisibleViaTags (+ the six
   IsVisible overrides) and the walk skips the blocked-tags check (tag
   inheritance stays enforced on the item itself — its inherited tags
   cover every ancestor). Pinned by 2 new unit tests (BaseItemTests,
   264/264 Controller tests).

**Spec setup bug found and fixed (parental-tags-episodic-test.mjs):**
a SERIES tag edit PROPAGATES the tag into its seasons'/episodes' OWN
tags (ItemUpdateController), so the original order (E01 tagged first,
series second) stamped the block tag into E01's own tags — the
upstream-pinned case where an item's own blocked tag always hides it
even under a whitelist (GetQueryFilters_AllowedTags_OnlyIncludesAllowed
Items). The series is now tagged FIRST, so E01's own tags stay exactly
[ALLOW_TAG] and the block reaches it only via inheritance — the issue's
actual scenario. The spec now asserts E01's own tags contain no block
tag (guards the scenario against reordering regressions).

Second image `sha256:4069348c0f6e...` (labels: server
`my-build@c59751c733`, web `my-build@5130575b20`, packaging
`my-build@faad124`; the deployed DLLs were decompiler-verified to
carry both fixes). `jellyfin-dev13` healthy on :8097, media mount
verified before the swap (batch-3 lesson).

**Flips: 3/3 pins green** — [#15151] the GLOBAL Next Up keeps E02
after E01's file is deleted (x3 consecutive); [#18341] the whitelisted
episode is reachable by id (200) and listed for bob under
AllowedTags+BlockedTags (x2 consecutive).

**Critical regression spot-run (all green):**
public-playlist-tags-policy — the #18319 pins stay green on the merged
TranslateQuery (the conflict-resolution proof); library sort-order
green; authz endpoint-matrix green (43 checks; one first-run FAIL was
a transient /System/Info 500 — a transcode-dir file lock from a
concurrent probe, clean on rerun).

Server `my-build` advanced to `19fb325cde` (test-only commit carrying
the 2 unit tests, no runtime impact; the image was built from
`c59751c733`). Branches kept as upstream PR candidates:
`issue-15151-nextup-deleted-episode` @ `dd7094445c`,
`issue-18341-parental-tags-episodic` @ `a3fecc02ba` (cherry-picked
unit tests). Worktrees removed earlier; gates green (ESI + JSI Debug
0 errors; Controller tests 264/264).

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-4 final batch — #18596 virtual season refresh (2026-12-08)

Server `my-build` @ `186a98bb96`: merged
`issue-18596-virtual-season-refresh` (`6606c188d2`, Folder.cs +6/-2 —
the recursive child refresh falls back to `validChildren` when no
per-child accessibility filtering ran, i.e. non-file-protocol folders
like a virtual season; regression from upstream 43a1523 which switched
the lists to `accessibleChildren`) — clean `--no-ff` merge, worktree
removed, branch kept as an upstream PR candidate.

**Folder.cs semantic check (passed):** the merged tree carries both
Folder.cs fix families intact — the #17908/#18809 consolidated
deferred-replacement block (replacedItems, DateCreated inheritance,
deferred deletion + RerouteLinkedChildReferencesAsync, ~lines 520-700)
and the #18596 ternary fallbacks (ValidateSubFolders +
RefreshMetadataRecursive, ~lines 820/861). They operate in different
phases of ValidateChildrenInternal2 and on disjoint conditions: the
deferred-replacement path runs inside the file-protocol scan region,
while the fallback only engages for non-file-protocol folders — a
virtual season (Path == null) never enters the deferred block, and for
file-protocol folders the ternary keeps the previous `accessibleChildren`
behavior exactly, so the deferred path's inputs are unchanged. The live
proof is the Folder.cs regression battery below.

Gates: `dotnet build` Emby.Server.Implementations `-c Debug` — 0 errors.
Image `sha256:6fc4c29e6e04...` (labels: server `my-build@186a98bb96`,
web `my-build@5130575b20`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a clean window (no probes), healthy on
:8097, volume flags verified via docker inspect before the swap.

**Flip: 1/1 pin green** — [#18596] the virtual season's "replace all"
refresh rebuilds its episodes (E2's overview changes away from the
scanned value), matching the series-level control (x2 consecutive).

**Folder.cs regression battery (all green):** date-added-replace
(#17908 pins stay green), rename-collection-drop (#18809 pins green —
one first-run cold-scan membership lag as in prior cycles, clean on
rerun), shows-parser, hidden-dir-scan — RC=0 each.

**Wave 4 closed.** Final line: server `my-build@186a98bb96` + web
`my-build@5130575b20` + packaging `my-build@faad124`. All wave-4 branches (#18205, #18651, #18362, #18809,
#18319, #18539 server+web, #15151, #18341, #18596) verified merged
with their pins green; branches preserved as upstream PR candidates.
Ready for the morning PUSH-READY regeneration.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-5 first batch — #18081 multi-episode versions (2026-12-08)

Server `my-build` @ `ecb6c0ec36`: merged
`issue-18081-multiep-versions` (`1bee7e12f2`, VideoListResolver +20/-4 —
the version-grouping key parses with `fillExtendedInfo: true` and
includes the ending episode, so "S1E1-2" never merges with "S1E1" while
true re-encodes of the same range still group) — clean `--no-ff` merge,
worktree removed, branch kept as an upstream PR candidate.

**Semantic check (passed):** the fix lives entirely in
`Emby.Naming/Video/VideoListResolver.cs` (grouping service); the merged
#18379 parser machinery (EpisodePathParser/SeasonPathParser/SeriesResolver)
is untouched — the resolver only calls the parser with a flag. Naming
tests 711/711 (includes the 2 new rows plus the line's other naming
changes); build gate ESI `-c Debug` 0 errors; the #18379 spec cluster
reran green on the rebuilt image (below).

Image `sha256:73f5f151ab35...` (labels: server `my-build@ecb6c0ec36`,
web `my-build@5130575b20`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097,
volume flags verified via docker inspect before the swap.

**Flip: 1/1 pin green (x2)** — the range file resolves as its OWN
episode item (2 items, no merged sources), so episode 2 stays reachable;
the same-range re-encode control stays grouped. Note: the original
red-pin condition was inverted (it asserted the merged state,
`eps.length === 1 && one merged item`); a live probe against the fixed
image proved the fix working (2 items, 1 source each), so the pin was
corrected to the fixed contract (`2 items, no merged sources, range
item present`) at flip time.

**Regression + fixture spot-run (all green):** shows-parser (#18379
cluster), virtual-season-refresh (#18596), and the four standing
fixture specs (music, books, nfo, shows) — RC=0 each; the standing
libraries survived the container swap intact.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-5 second batch — #18712 + #18029 music fixes (2026-12-08)

Server `my-build` @ `914e5c1816`: merged
`issue-18712-album-sortname` (`29638dd0e7`, OrderMapper AlbumArtist ->
MusicArtist SortName join with raw-value fallback; new ordering tests,
project 1185) as `ed998d7cf8`, and `issue-18029-artist-delimiter`
(`c0422ecd2f`, shared TagValueSplitter for the tag reader + the
metadata-editor path; Controller tests 270 incl. 9 new, Providers 541)
as `914e5c1816` — both clean `--no-ff`, disjoint file sets, worktrees
removed, branches kept as upstream PR candidates.

**Semantic check (passed):** OrderMapper's DatePlayed MAX-subquery arm
(the line's #18369-era code) is untouched — the #18712 change is
confined to the AlbumArtist switch arm; TagValueSplitter is new shared
code wired into AudioFileProber (existing behavior extracted) and
ItemUpdateController (the fix), no other interaction.

Gates: `dotnet build` ESI + Jellyfin.Api `-c Debug` — 0 errors each.
Image `sha256:fc956116c5f6...` (labels: server `my-build@914e5c1816`,
web `my-build@5130575b20`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097,
volume flags verified before the swap.

**Flips: 2/2 pins green (x2 each)** — [#18712] AlbumArtist sorting
honors the artist's SortName (Artist B's album orders first);
[#18029] the metadata-editor path splits delimited artist values like
the tag reader. Note: BOTH original red-pin conditions were inverted
(each asserted the buggy state while its message stated the fixed
want — the same authoring flaw as #18081 last cycle); live runs
against the fixed image proved both fixes working, and the pins were
corrected to the fixed contracts at flip time.

**Spec hardening (external pollution, not a regression):** a leftover
`qa-albnfo3-*` library from a concurrent agent's crashed spec leaks a
stray "Album Artist" into recursive ParentId artist queries. The
album-sortname and fixtures-music specs are now path-scoped to the
fixture library (`/cache/standing-music`). The leftover library itself
was left alone (the parallel agent's artifact).

**Regression + fixture spot-run (all green):** sort-order (OrderMapper
adjacent), fixtures-music (after hardening), fixtures-books,
fixtures-nfo, fixtures-shows, sessions churn — RC=0 each.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-5 third batch — #18162 artist name source (2026-12-08)

Server `my-build` @ `31780a13d6`: merged
`issue-18162-artist-name-source` (`55a70ca5e2`, ArtistMetadataService
+40 — UpdateMetadataFromChildren adopts the children's agreed artist
tag name over the folder-derived name; locked items and multi-artist
folders keep the folder name) — clean `--no-ff` merge, worktree
removed, branch kept as an upstream PR candidate.

**Semantic check (passed):** the change is confined to
`MediaBrowser.Providers/Music/ArtistMetadataService.cs`; the line's
other music changes (#18712 OrderMapper, #18029
TagValueSplitter/AudioFileProber/ItemUpdateController) do not touch
it. Build gate ESI `-c Debug` 0 errors.

Image `sha256:372911d61b3d...` (labels: server `my-build@31780a13d6`,
web `my-build@5130575b20`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097,
volume flags verified before the swap.

**Flip: 1/1 pin green (x2)** — the folder artist adopts the children's
agreed tag name ("Tag Artist"); the multi-artist scope guard keeps the
folder name (now also target-refreshed to make the guard meaningful);
the API-edit-survives-rescan control stays green. Spec-flow note: the
adoption runs in the artist's metadata refresh, which the creation
scan does not perform — live probes showed a plain library rescan
races the creation scan and is unreliable, so the spec now issues a
TARGETED full refresh of the artist item as the deterministic trigger
(the original spec polled for a name change that no code path would
produce; the fix itself was correct and needed no change).

**Fixture + music regression spot-run (all green):** fixtures-music,
fixtures-books, fixtures-nfo, fixtures-shows, album-sortname (#18712),
artist-delimiter (#18029 — one first-run tag-scan timing flake as in
prior cycles, clean on rerun) — RC=0 each.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-5 fourth batch — #18750 edition NFO + #8486 book titles (2026-12-08)

Server `my-build` @ `e3b20bd175`: merged `issue-18750-edition-nfo`
(`1d79856b39`, NamingOptions CleanStrings edition-token strip +
BaseItem.GetEditionName label derivation; Naming 717/717 incl. the new
probe tests). Web `my-build` @ `9facaf7eb7`: merged
`issue-8486-book-titles` (`e37bfc8bf0`, cardBuilder adds Book to
parentTitleUnderneath — the book name is the prominent card line); the
web eslint gate rc=0. Worktrees removed; branches kept as upstream PR
candidates.

**BaseItem semantic check (passed):** the #18750 edition-label hunks
(~1340-1455, GetEditionName + the label-derivation terms) and the
merged #18205 GetVersionInfo date population (~1242) are both intact
in the merged tree — disjoint regions, both proven live by their specs
on the rebuilt image (edition-nfo + version-date-info green). Build
gate ESI `-c Debug` 0 errors.

Image `sha256:bfd2c1981e76...` (labels: server `my-build@e3b20bd175`,
web `my-build@9facaf7eb7`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a probe-quiet window, healthy on :8097,
volume flags verified before the swap.

**Flips: 3/3 pins green (x2 each)** — [#18750] the edition variants'
labels are the token values ["Extended","Theatrical"] with no
delimiters, and token-carrying files get clean filename-derived titles
("Ed Two"); [#8486] the folder page's book cards render the BOOK NAME
as the first line (playwright chromium, green x2), with the Books-tab
guards staying green. Environment find: the container has internet
access, and the unrestricted first scan let TMDb stomp the NFO-less
edition files' titles (live evidence: "Ed Two" fuzzy-matched "Casey
the Co-Ed 2", TMDb id 597663); the edition-nfo spec now creates its
library without scanning and restricts the Movie metadata fetchers to
Nfo (POST /Library/VirtualFolders/LibraryOptions) before the first
scan, making the filename-derived-title pin deterministic. The fix
itself was correct and needed no change.

**Naming-family + fixture regression spot-run (all green):**
version-date-info (#18205 neighbor), multi-episode-versions (#18081),
version-label-brackets (#18306), fixtures-books — RC=0 each.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>

## Addendum: wave-5 final batch — #17215 artist scoping (web, 2026-12-08)

Web `my-build` @ `d76a0e5cb8`: merged `issue-17215-artist-scoping`
(`9cd7e705cf`, itemsByName.js — the artist page's Albums section
queries `ParentId: item.Id`, the artist's per-library children, instead
of the unscoped cross-library AlbumArtistIds query) — clean `--no-ff`,
eslint gate rc=0 on the changed file, worktree removed, branch kept as
an upstream PR candidate. Server unchanged `my-build@e3b20bd175`.

Image `sha256:3a5c920181bb...` (labels: server `my-build@e3b20bd175`,
web `my-build@d76a0e5cb8`, packaging `my-build@faad124`);
`jellyfin-dev13` swapped in a clean window, healthy on :8097, volume
flags verified before the swap.

**Flip: 1/1 pin green (x2)** — the artist page opened from the fixture
library shows only its own library's albums ("Album One", never the
second library's "Second Album"); playwright chromium, green x2, with
the fixture's own-album pin green.

**Regression spot-run (green):** artist-library-scoping API spec — its
10 green asserts all stayed green (the server-side per-library
children contract the web fix relies on); album-sortname (#18712)
green.

## Wave-5 closing summary (2026-12-08)

Wave-5 totals: 11/11 triaged — **7 reproduced and fixed, 4 triaged as
no-repro/by-design green guards**.

Fixed and flipped green (branch -> merge, all branches kept as upstream
PR candidates):
- #18081 multi-episode versions (`1bee7e12f2` -> `ecb6c0ec36`)
- #18712 album sortname (`29638dd0e7` -> `ed998d7cf8`)
- #18029 artist delimiter (`c0422ecd2f` -> `914e5c1816`)
- #18162 artist name source (`55a70ca5e2` -> `31780a13d6`)
- #18750 edition NFO (`1d79856b39` -> `e3b20bd175`)
- #8486 book titles (web, `e37bfc8bf0` -> web `9facaf7eb7`)
- #17215 artist scoping (web, `9cd7e705cf` -> web `d76a0e5cb8`)

No-repro/by-design guards (green, documented in their specs): the four
remaining triage items landed as regression guards rather than fixes —
their contracts already held on the 13.0 line and the specs pin them
against regressions.

Final line: server `my-build@e3b20bd175` + web `my-build@d76a0e5cb8` +
packaging `my-build@faad124`, image
`sha256:3a5c920181bb...`, all wave-5 pins green on it. Wave-5 pipeline
closed; ready for the morning PUSH-READY regeneration.

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>
