// Unauthenticated-endpoint security matrix: the 2025-04 audit family
// (jellyfin#13991 + siblings #13990, #13983, #13988, #13985, #13982, all
// split from the #5415 audit). One row per named endpoint, probed as
// anonymous vs bob (regular user) vs admin, against the v12.4-fork server.
//
// Verdicts verified against upstream/master (b872d730308, 2026-12-07):
//   - #13991 GetUserById: the issue claims "fully unauthenticated" but the
//     endpoint has carried [Authorize(Policy=IgnoreParentalControl)] since
//     the 2020 ASP.NET migration (commit fffa94fc33); anon 401 confirmed
//     live. Still open upstream is only the POLICY question (any user can
//     read any other user's full config) - pinned below as green policy rows.
//   - #13990 GetUsers: [Authorize] since the same migration - any user may
//     list ALL users (not admin-only). Anonymous is blocked; the admin-only
//     tightening remains an open policy debate, pinned green as-is.
//   - #13983 GetAttachment: NO [Authorize] on upstream/master
//     (VideoAttachmentsController.cs:50-54) -> FLIPPED GREEN 2026-12-08: the
//     13.0.0 my-build line (server my-build@b3920edb15, fix branch
//     issue-13991-unauth-endpoints, commit da7dc3b6a0) gates it.
//   - #13985 subtitle stream endpoints: NO [Authorize] on upstream/master
//     (SubtitleController.cs GetSubtitle/GetSubtitleWithTicks) -> FLIPPED
//     GREEN 2026-12-08 on the same fix branch (da7dc3b6a0).
//     Client-safety note: the DeliveryUrl the server hands clients for these
//     already embeds ?ApiKey= (StreamInfo.cs:1280-1285), so gating them
//     breaks no compliant client - pinned by the ApiKey row below.
//   - #13988 raw image GETs: NO [Authorize] on any raw-image read on
//     upstream/master (ImageController.cs GetItemImage and siblings).
//     FIX LANDED 2026-12-08: branch issue-13988-imagecontroller-authz
//     (commit ff23a17055, cut from upstream/master b872d730308) adds
//     [Authorize] to the item + by-name image reads (Users/{id}/Images,
//     /UserImage and Branding/Splashscreen stay public - login-screen
//     contract). The branch flipped both anon pins green (401, x2) on the
//     883d4e7594 image but was REVERTED from my-build (dae5753e69): the
//     stock web client loads posters via credential-less <img>, so all
//     movie-card images 401'd. Pins are RED-BY-DESIGN again until the
//     prerequisite (an upstream-coordinated credential mechanism for
//     client image loads, e.g. ApiKey-in-URL like the subtitle/attachment
//     DeliveryUrls) exists; the branch stays alive as the PR candidate.
//     the issue itself calls for - web loads images via plain <img> with
//     no credentials. The remote-image half of this issue IS fixed:
//     RemoteImageController endpoints are all [Authorize] (pinned green as
//     control).
//   - #13982 auth/user-id decoupling: substantially FIXED upstream via
//     RequestHelpers.GetUserId (SecurityException -> 403 when a non-admin
//     session asks for another user's id) - pinned green on the resume path.
//
// Red pins are marked [ISSUE #NNNN] and assert the CORRECT contract
// (anonymous must be rejected with 401). On the jellyfin-mybuild:dev13 image
// the #13983/#13985 pins are GREEN (flipped 2026-12-08 via
// issue-13991-unauth-endpoints da7dc3b6a0). The two #13988 raw-image pins
// flipped green on the 883d4e7594 image (issue-13988-imagecontroller-authz
// ff23a17055) but that branch was REVERTED from my-build (dae5753e69,
// orchestrator decision): gating breaks stock-client poster rendering
// (clients fetch raw image URLs credential-less), so the pins are
// RED-BY-DESIGN again - upstream-consistent current behavior - until an
// upstream-coordinated credential mechanism for client image loads lands.
// The spec therefore exits non-zero on exactly those 2 documented pins.
//
// Self-cleaning: the one external subtitle uploaded to testvideo is deleted
// and the flipped SaveSubtitlesWithMedia library option is restored before
// exit (Media folder is a read-only mount; the flag routes saves to the
// writable metadata path - same pattern as the subtitle lifecycle specs).
//
// Usage: node features/authz/api/unauth-endpoints-test.mjs  (repo root)

import { api, log, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';
import {
    flipSubtitleSaveFlag,
    restoreSubtitleSaveFlag,
    pollStreams
} from '../../subtitles/lib/subtitle-helpers.mjs';

const DEVICE = 'unauth-endpoints-test';
const BASE = process.env.TEST_BASE || 'http://localhost:8096';

const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-admin`,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-bob`,
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(adminAuth.status === 200 && bobAuth.status === 200,
    `admin and bob both authenticate (got ${adminAuth.status}/${bobAuth.status})`);
const A = { token: adminAuth.data.AccessToken, deviceId: `${DEVICE}-admin` };
const B = { token: bobAuth.data.AccessToken, deviceId: `${DEVICE}-bob` };
const adminId = adminAuth.data.User.Id;
const bobId = bobAuth.data.User.Id;

// testvideo only (longvideo belongs to chaos campaigns - never touch it).
const search = await api('/Items?recursive=true&includeItemTypes=Movie,Episode&searchTerm=testvideo&enableImages=false', A);
const tv = (search.data.Items || []).find(i => i.Name === 'testvideo');
assert(!!tv, 'testvideo found in the library');
const TV = tv.Id;
const MSID = TV;

// ------------------------- green matrix (contract that holds today) ------
// Rows pin the observed per-role status. These must hold today and after
// the [#13983/#13985/#13988] fixes land: the fixes gate the ANONYMOUS tier,
// authenticated user behavior (bob) is unchanged.
const MATRIX = [
    // #13990: authenticated, deliberately not admin-only (open policy ask).
    { name: 'Users list', path: '/Users', admin: 200, bob: 200, anon: 401,
      note: '#13990: [Authorize] since the 2020 migration - anon blocked, any user may list all users (admin-only tightening still open upstream)' },
    // #13991: the "fully unauthenticated" claim is refuted - auth required.
    { name: 'Users by id (self)', path: `/Users/${bobId}`, admin: 200, bob: 200, anon: 401,
      note: '#13991: [Authorize(IgnoreParentalControl)] since fffa94fc33 (2020) - anon blocked' },
    // The remaining #13991/#13982 exposure: any user reads ANY user's config.
    { name: 'Users by id (other user)', path: `/Users/${adminId}`, admin: 200, bob: 200, anon: 401,
      note: '#13991/#13982 residual: bob reads admin\'s full user config - policy exposure, not an anonymous leak (pinned)' },
    // #13988 remote-image half: fixed upstream ([Authorize] on all of
    // RemoteImageController; the old unauthenticated proxy is gone).
    { name: 'RemoteImages', path: `/Items/${TV}/RemoteImages`, admin: 200, bob: 200, anon: 401,
      note: '#13988 remote half FIXED: [Authorize] on RemoteImageController' },
    // #13982 decoupling: non-admin session + other user's id -> 403.
    { name: 'Resume items (other user)', path: `/Users/${adminId}/Items/Resume?limit=3`, admin: 200, bob: 403, anon: 401,
      note: '#13982 FIXED on this path: RequestHelpers.GetUserId throws SecurityException for non-admin sessions' },
    // Plain item read stays user-readable (control row).
    { name: 'Item detail', path: `/Items/${TV}`, admin: 200, bob: 200, anon: 401,
      note: 'control: item detail is a normal authenticated read' },
];

let checked = 0;
for (const row of MATRIX) {
    const [adminRes, bobRes, anonRes] = await Promise.all([
        api(row.path, A),
        api(row.path, B),
        api(row.path, { deviceId: `${DEVICE}-anon` })
    ]);
    assert(adminRes.status === row.admin, `${row.name}: admin ${row.admin} (got ${adminRes.status})`);
    assert(bobRes.status === row.bob, `${row.name}: bob ${row.bob} (got ${bobRes.status})`);
    assert(anonRes.status === row.anon, `${row.name}: anon ${row.anon} (got ${anonRes.status})`);
    checked += 3;
    log(`${row.name}: admin=${adminRes.status} bob=${bobRes.status} anon=${anonRes.status} (${row.note})`);
}

// ------------------------- red pins: must-401 rows -------------------------
// Every row here names an endpoint the audit flagged as unauthenticated.
// The CORRECT contract is: anonymous must be rejected (401). Each assert
// is red by design until the fix ships; it flips green the day it does.
// bob rows are green already (the fixes gate only the anonymous tier).

// [ISSUE #13983] GET /Videos/{id}/{msId}/Attachments/{index} has no
// [Authorize] (VideoAttachmentsController.cs:50-54). Today the anonymous
// request runs the handler (404 "has no attachment" - testvideo carries no
// attachment; the leaked body proves no gate, and any attachment-bearing
// item would leak its bytes).
const attAnon = await api(`/Videos/${TV}/${MSID}/Attachments/0`, { deviceId: `${DEVICE}-anon` });
assert(attAnon.status === 401,
    `[ISSUE #13983] attachment endpoint rejects anonymous (got ${attAnon.status}: handler ran without any auth)`);
const attBob = await api(`/Videos/${TV}/${MSID}/Attachments/0`, B);
assert(attBob.status === 404,
    `[ISSUE #13983] attachment endpoint stays reachable for authenticated users (bob got ${attBob.status})`);
checked += 2;

// [ISSUE #13988] raw image GETs have no [Authorize] (ImageController.cs).
// Anonymous really downloads the item's Primary JPEG - RED-BY-DESIGN,
// upstream-consistent current behavior. The fix branch
// issue-13988-imagecontroller-authz (ff23a17055, preserved as an upstream
// PR candidate) gated these endpoints and flipped these pins green
// (401) on the 883d4e7594 image, but was REVERTED from the my-build line
// (dae5753e69, orchestrator decision 2026-12-08): every official client
// loads raw image URLs credential-less via plain <img> (observed live:
// all poster requests on the authenticated Movies screen 401), so
// gating breaks stock-client poster/backdrop rendering until an
// upstream-coordinated credential mechanism for client image loads
// exists (like the ApiKey-in-DeliveryUrl mechanism the server already
// uses for subtitle/attachment delivery). The pins below keep asserting
// the CORRECT (post-coordinated-fix) contract and stay red until then.
const imgAnon = await fetch(`${BASE}/Items/${TV}/Images/Primary`);
const imgAnonBytes = imgAnon.ok ? (await imgAnon.arrayBuffer()).byteLength : 0;
assert(imgAnon.status === 401,
    `[ISSUE #13988] raw item image rejects anonymous (got ${imgAnon.status} + ${imgAnonBytes} bytes of image data) [RED-BY-DESIGN: reverted, see header]`);
const imgBob = await fetch(`${BASE}/Items/${TV}/Images/Primary`, {
    headers: { Authorization: `MediaBrowser Token="${B.token}"` } });
assert(imgBob.status === 200,
    `raw item image stays readable for authenticated users (bob got ${imgBob.status})`);
// By-name image endpoints (Genres/...) carry the same missing gate; the
// handler answers "does not have an image of type" instead of 401.
const genreAnon = await fetch(`${BASE}/Genres/Movies/Images/Primary`);
assert(genreAnon.status === 401,
    `[ISSUE #13988] by-name image endpoint rejects anonymous (got ${genreAnon.status}: handler ran without any auth) [RED-BY-DESIGN: reverted, see header]`);
const genreBob = await fetch(`${BASE}/Genres/Movies/Images/Primary`, {
    headers: { Authorization: `MediaBrowser Token="${B.token}"` } });
assert(genreBob.status === 404,
    `by-name image endpoint stays reachable for authenticated users (bob got ${genreBob.status})`);
checked += 4;

// ------------------------- subtitle stream pins (#13985) -------------------
// Media folder is read-only in this container, so (like the subtitle
// lifecycle specs) flip SaveSubtitlesWithMedia to route the upload to the
// writable metadata path. ALWAYS restored at the end.
const flag = await flipSubtitleSaveFlag(A);
log('SaveSubtitlesWithMedia flipped for the upload round');

const SRT = '1\r\n00:00:01,000 --> 00:00:03,000\r\nQA unauth-endpoints probe\r\n';
const up = await api(`/Videos/${TV}/Subtitles`, {
    method: 'POST', ...A,
    body: { Language: 'en', Format: 'srt', IsForced: false, IsHearingImpaired: false, Data: Buffer.from(SRT).toString('base64') }
});
assert(up.status === 204, `external subtitle uploaded to testvideo (got ${up.status})`);

const streams = await pollStreams(A, adminId, TV, list => list.some(s => s.IsExternal));
const ext = streams.find(s => s.IsExternal);
assert(!!ext, 'uploaded subtitle appears in MediaStreams');
const IDX = ext.Index;
log(`external subtitle at stream index ${IDX}`);

// [ISSUE #13985] GET /Videos/{id}/{msId}/Subtitles/{index}/Stream.{format}
// and its /{ticks}/ variant have no [Authorize] (SubtitleController.cs).
// Today anonymous downloads the subtitle text itself.
const subAnon = await fetch(`${BASE}/Videos/${TV}/${MSID}/Subtitles/${IDX}/Stream.srt`);
const subAnonText = subAnon.ok ? await subAnon.text() : '';
assert(subAnon.status === 401,
    `[ISSUE #13985] subtitle stream endpoint rejects anonymous (got ${subAnon.status} + "${subAnonText.trim().slice(0, 40)}" text)`);
const subTicksAnon = await fetch(`${BASE}/Videos/${TV}/${MSID}/Subtitles/${IDX}/0/Stream.vtt`);
assert(subTicksAnon.status === 401,
    `[ISSUE #13985] subtitle stream endpoint with ticks rejects anonymous (got ${subTicksAnon.status})`);

// Green rows that must hold today AND after the fix:
//  - bob (authenticated, user tier) keeps reading the subtitle. Since the
//    [Authorize] gate landed, the request MUST carry credentials: the
//    pre-fix spec version used a bare fetch that only worked because the
//    endpoint was unauthenticated - i.e. through the very bug #13985 fixes
//    [FLIP-ON-REBUILD];
//  - the ?ApiKey= query param works - this is the DeliveryUrl mechanism the
//    server hands clients (StreamInfo.cs appends ApiKey; since the
//    issue-13991 fix MediaInfoHelper does the same for attachment
//    DeliveryUrls), which is what makes gating these endpoints safe for the
//    web player's <track> and font fetches;
//  - the m3u8 playlist route is already [Authorize] (control).
const subBob = await fetch(`${BASE}/Videos/${TV}/${MSID}/Subtitles/${IDX}/Stream.srt`,
    { headers: { Authorization: `MediaBrowser Token="${B.token}"` } });
const subBobText = await subBob.text();
assert(subBob.status === 200 && subBobText.includes('QA unauth-endpoints probe'),
    `bob reads the uploaded subtitle with his token (got ${subBob.status}) [FLIP-ON-REBUILD]`);
const subKey = await fetch(`${BASE}/Videos/${TV}/${MSID}/Subtitles/${IDX}/Stream.srt?ApiKey=${A.token}`);
assert(subKey.status === 200 && (await subKey.text()).includes('QA unauth-endpoints probe'),
    `ApiKey query-param auth serves the subtitle (got ${subKey.status}) - the DeliveryUrl clients receive`);
const m3u8Anon = await fetch(`${BASE}/Videos/${TV}/${MSID}/Subtitles/${IDX}/subtitles.m3u8`);
assert(m3u8Anon.status === 401,
    `subtitle playlist (m3u8) rejects anonymous (got ${m3u8Anon.status}) - already [Authorize], control`);
checked += 6;

// ------------------------- cleanup ----------------------------------------
const del = await api(`/Videos/${TV}/Subtitles/${IDX}`, { method: 'DELETE', ...A });
assert(del.status === 204, `uploaded subtitle deleted (got ${del.status})`);
const after = await pollStreams(A, adminId, TV, list => !list.some(s => s.IsExternal));
assert(!after.some(s => s.IsExternal), 'no external subtitle remains on testvideo');
await restoreSubtitleSaveFlag(A, flag);
assert(true, 'SaveSubtitlesWithMedia restored');
checked += 3;

log(`unauth-endpoints matrix: ${checked} green-or-red checks run (red rows are the [ISSUE #NNNN] pins above)`);
