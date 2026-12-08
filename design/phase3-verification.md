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
