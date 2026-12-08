// jellyfin#12999: "Can't manipulate playlists with API tokens (no web
// session): Guid can't be empty" — API-key vs session-token matrix over the
// /Playlists mutation surface, pinned against the REBASED 13.0.0 server
// (container jellyfin-dev13, default base http://localhost:8097; override
// with TEST_BASE env or the port/URL as the first CLI arg).
//
// Root cause (reproduced live on 13.0.0, stack identical to the upstream
// report): an API key authenticates with NO user claim, so
// ClaimsPrincipal.GetUserId() returns Guid.Empty all the way down.
// PlaylistsController routes hand that empty Guid to
// PlaylistManager.GetPlaylistForUser -> GetPlaylists ->
// UserManager.GetUserById, which throws ArgumentException("Guid can't be
// empty") -> HTTP 400 "Error processing request." on every user-checked
// playlist route. The session-token row of the matrix does the identical
// calls and gets 200/204.
//
// Matrix pinned on 13.0.0 (deployed build, BEFORE the fix):
//   route                              session   API key   (today)
//   POST /Playlists (body w/ UserId)    200       200      works: the body
//                                                     supplies the owner id
//   GET  /Playlists/{id}                200       400      [ISSUE #12999]
//   POST /Playlists/{id} (update)       204       400      [ISSUE #12999]
//   GET  /Playlists/{id}/Items          200       400      [ISSUE #12999]
//   POST /Playlists/{id}/Items?ids=     204       400      [ISSUE #12999]
//   POST .../Items/{id}/Move/{i}        204       400      [ISSUE #12999]
//   GET  /Playlists/{id}/Users          200       400      [ISSUE #12999]
//   DELETE /Playlists/{id}/Items        204       204      already works:
//                                                     upstream master already
//                                                     has an explicit API-key
//                                                     branch here
//   DELETE /Items/{playlistId}          204       204      already works:
//                                                     LibraryController
//                                                     .DeleteItem bypasses
//                                                     user checks for API keys
//
// 13.0 API-key surface note: keys are managed at /Auth/Keys (POST with
// `app` as a QUERY param, GET list, DELETE /Auth/Keys/{key}); v12.4 had
// POST /Keys with a body {App}.
//
// *** FLIPPED GREEN 2026-12-08 *** The [ISSUE #12999] assertions are GREEN
// on the jellyfin-mybuild:dev13 image built from server my-build@b53a0ddc45
// (issue-12999-apikey-playlists a4babc9b48 merged as 7f108fd8af, PLUS the
// merge-line fix b53a0ddc45: the merge with playlist-share-fixes had kept
// the share-fixes library-cache body of GetPlaylistForUser and dropped the
// empty-user tolerance, restoring the "Guid can't be empty" 400 - the
// combined method now resolves through the library cache AND returns the
// playlist unfiltered for the userless API-key principal, while the
// controllers' User.GetIsApiKey() permission checks remain the gate).
// The header matrix above documents the PRE-FIX failure surface; the API
// key column now reads 200/204 like the session column. Do not "fix" this
// spec to regress to the old behavior.
//
// Usage: node features/library/api/apikey-playlist-test.mjs [port|url]

import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const QA_PREFIX = 'qa-12999';
const DEVICE = 'apikey-playlist-test';

// ---------------------------------------------------------------- setup ---
const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-admin`,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(adminAuth.status === 200, `admin session login (got ${adminAuth.status})`);
const A = { token: adminAuth.data.AccessToken, deviceId: `${DEVICE}-admin` };
const adminId = adminAuth.data.User.Id;

// Sweep leftovers from crashed runs BEFORE minting this run's key (the
// sweep revokes every qa-12999 API key): qa-12999 playlists + keys.
const sweep = async () => {
    const res = await api(`/Items?recursive=true&includeItemTypes=Playlist&searchTerm=${QA_PREFIX}`, A);
    for (const item of res.data.Items ?? []) {
        await api(`/Items/${item.Id}`, { method: 'DELETE', ...A });
    }

    const keys = await api('/Auth/Keys', A);
    for (const k of keys.data.Items ?? []) {
        if ((k.AppName ?? '').startsWith(QA_PREFIX)) {
            await api(`/Auth/Keys/${k.AccessToken}`, { method: 'DELETE', ...A });
        }
    }
};
await sweep();

// Create the API key under test (NOT a session token).
const mkKey = await api(`/Auth/Keys?app=${QA_PREFIX}-key`, { method: 'POST', ...A });
assert(mkKey.status === 200 && typeof mkKey.data.AccessToken === 'string' && mkKey.data.AccessToken.length > 0,
    `create admin API key via POST /Auth/Keys?app= (got ${mkKey.status}: ${JSON.stringify(mkKey.data)})`);
const APIKEY = mkKey.data.AccessToken;
const K = { token: APIKEY, deviceId: `${DEVICE}-admin` };

// Only testvideo is ever touched (longvideo belongs to the chaos campaigns).
const libRes = await api('/Items?recursive=true&includeItemTypes=Movie', A);
const testvideo = (libRes.data.Items ?? []).find(i => i.Name === 'testvideo');
assert(Boolean(testvideo), 'testvideo exists in the library');
const TV = testvideo.Id;
const expect = (res, status, label) =>
    assert(res.status === status, `${label}: expect ${status}, got ${res.status}${res.status !== status ? ` (${typeof res.data === 'string' ? res.data : JSON.stringify(res.data)?.slice(0, 120)})` : ''}`);

// ------------------------------------------------- session-token row -------
// The control row: identical calls with a browser-style session token all
// succeed on the current build (GREEN today and after the fix).
const sCreate = await api('/Playlists', {
    method: 'POST', ...A,
    body: { Name: `${QA_PREFIX}-session`, Ids: [TV], UserId: adminId, MediaType: 'Video' }
});
expect(sCreate, 200, 'session: create playlist');
const sId = sCreate.data.Id;

const sGet = await api(`/Playlists/${sId}`, A);
expect(sGet, 200, 'session: GET playlist');
assert(Array.isArray(sGet.data.ItemIds) && sGet.data.ItemIds[0] === TV,
    'session: GET playlist lists the seed item');

expect(await api(`/Playlists/${sId}/Items?ids=${TV}`, { method: 'POST', ...A }),
    204, 'session: add item');
const sItems = await api(`/Playlists/${sId}/Items`, A);
assert(sItems.status === 200 && sItems.data.TotalRecordCount === 2,
    `session: playlist items list TotalRecordCount=2 (got ${sItems.status}/${sItems.data?.TotalRecordCount})`);

expect(await api(`/Playlists/${sId}/Items/${TV}/Move/0`, { method: 'POST', ...A }),
    204, 'session: move entry');
expect(await api(`/Playlists/${sId}/Items?EntryIds=${TV}`, { method: 'DELETE', ...A }),
    204, 'session: remove entries');
expect(await api(`/Playlists/${sId}`, { method: 'POST', ...A, body: { Name: `${QA_PREFIX}-session-renamed` } }),
    204, 'session: update playlist');
const sUsers = await api(`/Playlists/${sId}/Users`, A);
assert(sUsers.status === 200 && Array.isArray(sUsers.data) && sUsers.data.length === 0,
    `session: GET playlist users is [] (got ${sUsers.status})`);
expect(await api(`/Items/${sId}`, { method: 'DELETE', ...A }),
    204, 'session: delete playlist');

// ------------------------------------------------------ API-key row -------
// Same calls with the raw API key (Authorization: MediaBrowser Token="<key>",
// no session attached). [ISSUE #12999] rows assert the post-fix contract and
// are RED against the current build (400 "Error processing request." /
// server log: ArgumentException "Guid can't be empty" in
// UserManager.GetUserById via PlaylistManager.GetPlaylists).
const kCreate = await api('/Playlists', {
    method: 'POST', ...K,
    body: { Name: `${QA_PREFIX}-apikey`, Ids: [TV], UserId: adminId, MediaType: 'Video' }
});
expect(kCreate, 200, 'API key: create playlist (body supplies UserId)');
const kId = kCreate.data.Id;

const kGet = await api(`/Playlists/${kId}`, K);
// [ISSUE #12999] API key: GET playlist returns the playlist instead of 400.
expect(kGet, 200, '[ISSUE #12999] API key: GET playlist');
assert(kGet.status === 200 && Array.isArray(kGet.data.ItemIds) && kGet.data.ItemIds[0] === TV,
    '[ISSUE #12999] API key: GET playlist lists the seed item');

// [ISSUE #12999] API key: adding an item must work like the session row.
expect(await api(`/Playlists/${kId}/Items?ids=${TV}`, { method: 'POST', ...K }),
    204, '[ISSUE #12999] API key: add item');

const kItems = await api(`/Playlists/${kId}/Items`, K);
// [ISSUE #12999] API key: the playlist now contains two testvideo entries.
assert(kItems.status === 200 && kItems.data.TotalRecordCount === 2,
    `[ISSUE #12999] API key: playlist items list TotalRecordCount=2 (got ${kItems.status}/${kItems.data?.TotalRecordCount})`);

// [ISSUE #12999] API key: the reported repro (move) must work.
expect(await api(`/Playlists/${kId}/Items/${TV}/Move/0`, { method: 'POST', ...K }),
    204, '[ISSUE #12999] API key: move entry');

// [ISSUE #12999] API key: rename/update must work.
expect(await api(`/Playlists/${kId}`, { method: 'POST', ...K, body: { Name: `${QA_PREFIX}-apikey-renamed` } }),
    204, '[ISSUE #12999] API key: update playlist');

// [ISSUE #12999] API key: the owner-only share list must be readable.
const kUsers = await api(`/Playlists/${kId}/Users`, K);
assert(kUsers.status === 200 && Array.isArray(kUsers.data),
    `[ISSUE #12999] API key: GET playlist users returns a list (got ${kUsers.status})`);

// Already API-key-safe upstream: entry removal and playlist deletion.
expect(await api(`/Playlists/${kId}/Items?EntryIds=${TV}`, { method: 'DELETE', ...K }),
    204, 'API key: remove entries (already API-key-safe upstream)');
expect(await api(`/Items/${kId}`, { method: 'DELETE', ...K }),
    204, 'API key: delete playlist (already API-key-safe upstream)');

// ------------------------------------------------------------- cleanup ----
// Deletes are async: the search index can lag a beat behind DELETE /Items.
let found;
for (let i = 0; i < 5; i++) {
    const res = await api(`/Items?recursive=true&includeItemTypes=Playlist&searchTerm=${QA_PREFIX}`, A);
    found = (res.data.Items ?? []).length;
    if (found === 0) break;
    for (const item of res.data.Items ?? []) {
        await api(`/Items/${item.Id}`, { method: 'DELETE', ...A });
    }

    await sleep(500);
}
assert(found === 0, `cleanup: no ${QA_PREFIX} playlists remain (found ${found})`);
expect(await api(`/Auth/Keys/${APIKEY}`, { method: 'DELETE', ...A }),
    204, 'cleanup: revoke the API key');
const keysAfter = await api('/Auth/Keys', A);
assert(!(keysAfter.data.Items ?? []).some(k => (k.AppName ?? '').startsWith(QA_PREFIX)),
    'cleanup: no qa-12999 API keys remain');

log(`[${DEVICE}] done; exitCode=${process.exitCode ?? 0} ([ISSUE #12999] pins green on server my-build@b53a0ddc45)`);
