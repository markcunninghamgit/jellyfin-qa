// Playlist + instant-mix (the v12.4 "play queue" server surface) authz/behavior
// matrix, pinned against the real v12.4 routes in
// jellyfin-contrib/Jellyfin.Api/Controllers/PlaylistsController.cs,
// InstantMixController.cs and LibraryController.cs (DELETE /Items/{itemId},
// which is the ONLY way to delete a playlist - PlaylistsController has no
// delete route).
//
// Surface enumerated from the controllers (v12.4):
//   POST   /Playlists                              create; body {Name,Ids,UserId,MediaType,IsPublic}
//                                                   - IsPublic DTO default = TRUE -> new
//                                                     playlists are OPEN ACCESS (any user reads)
//                                                   - the obsolete query-param path
//                                                     (no IsPublic) creates PRIVATE ones
//   POST   /Playlists/{id}                         update name/ids/users/IsPublic (owner or CanEdit share)
//   GET    /Playlists/{id}                         {OpenAccess, Shares, ItemIds} - visible users only
//   GET    /Playlists/{id}/Users                   share list - OWNER ONLY
//   GET    /Playlists/{id}/Users/{userId}          owner sees self (CanEdit:true); share holders see
//                                                   themselves; CanEdit holders see others
//   POST   /Playlists/{id}/Users/{userId}          add/upgrade share {CanEdit} - OWNER ONLY
//   DELETE /Playlists/{id}/Users/{userId}          remove share (owner or CanEdit holder)
//   POST   /Playlists/{id}/Items?ids=              add items (owner or CanEdit holder)
//   POST   /Playlists/{id}/Items/{itemId}/Move/{i} move entry (owner or CanEdit holder)
//   DELETE /Playlists/{id}/Items?EntryIds=         remove entries (owner or CanEdit holder)
//   GET    /Playlists/{id}/Items                   entries, paged QueryResult (visible users)
//   DELETE /Items/{playlistId}                     delete playlist - Playlist.CanDelete =
//                                                   admin || owner; 401 if visible-but-forbidden,
//                                                   404 if the caller cannot see it
//   GET    /Items/{id}/InstantMix (+ Songs/Albums/ Playlists/Artists/MusicGenres variants,
//         InstantMixController, class [Authorize])  QueryResult<BaseItemDto>; non-audio items
//                                                   yield 200 with empty Items
//   (There is NO PlayQueue controller in v12.4 - the play queue is client-side;
//   /InstantMix is the whole server-side surface for it.)
//
// Findings pinned here (v12.4 build, probed live):
//   - Create via BODY defaults IsPublic=true -> OpenAccess=true: any user can
//     immediately READ someone else's new playlist and its items, but gets 403
//     on every write (add/update/move/remove/users) and 401 on DELETE /Items.
//   - Visibility, not permission, is the first gate: a user who cannot see the
//     playlist (private + not owner + no share) gets 404 on EVERY playlist
//     route. 403 only appears for visible-but-not-permitted writes.
//   - Share grants (POST /Users/{userId}) apply IMMEDIATELY (t+0): read access
//     for a CanEdit:false share, full edit for CanEdit:true. They SURVIVE a
//     metadata-save race [PINNED-BUG 1 FIXED - FLIP-ON-REBUILD]: on the current
//     v12.4 image a second save shortly (~10ms) after the share save wipes the
//     share (background refresh re-materializes from the create-time
//     snapshot); the playlist-share-fixes branch fixes the instance divergence
//     (PlaylistManager.GetPlaylistForUser now resolves through the library
//     cache, like the refresh pipeline). FLIPPED GREEN 2026-12-08 on the
//     jellyfin-mybuild:dev13 image (server my-build@b3920edb15).
//   - Sharing a playlist with a user who CANNOT see it (private, no share) is
//     a legal grant: 204, the target immediately gains access [PINNED-BUG 3
//     FIXED - FLIP-ON-REBUILD]: on v12.4 AddUserToShares re-resolved the
//     playlist FOR THE TARGET USER and NRE'd (500, also for nonexistent
//     users). Fixed branch resolves in the REQUESTING (owner) context and
//     404s unknown target users. FLIPPED GREEN 2026-12-08 on the dev13 rebuild.
//   - DELETE /Playlists/{id}/Users/{userId} actually removes the share at t+0
//     [PINNED-BUG 2 FIXED - FLIP-ON-REBUILD]: on v12.4 the manager re-fetched
//     the playlist and List.Remove fell back to reference equality on
//     PlaylistUserPermissions (204 but the share stayed listed). Fixed branch
//     removes by user id. FLIPPED GREEN 2026-12-08 on the dev13 rebuild.
//   - PlaylistItemId == the media item id (entries are not individually
//     addressable): DELETE Items?EntryIds=<id> removes ALL entries of that
//     item, including duplicates.
//   - Name updates and playlist items DO persist across the refresh; only the
//     share model (Shares/OpenAccess mutations via update) is affected by the
//     revert, and only when racing a pending refresh.
//   - Anon: every /Playlists + /InstantMix route is 401 (class [Authorize]).
//
// Usage: node features/playlists/api/playlists-test.mjs  (repo root)

import { api, log, assert, sleep, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

// Every playlist this spec creates is named with this prefix, and the spec
// sweeps them at start and end: self-cleaning even across crashed runs.
const QA_PREFIX = 'qa-pl-matrix';
const created = [];
const cleanSweep = async (A) => {
    const res = await api(`/Items?recursive=true&includeItemTypes=Playlist&searchTerm=${QA_PREFIX}`, A);
    for (const item of res.data.Items ?? []) {
        await api(`/Items/${item.Id}`, { method: 'DELETE', ...A });
    }
    return (res.data.Items ?? []).length;
};
// deletes are async: the search index can lag a beat behind DELETE /Items.
const sweepClean = async (A, tries = 5) => {
    let found = 0;
    for (let i = 0; i < tries; i++) {
        found = await cleanSweep(A);
        if (found === 0) return 0;
        await sleep(500);
    }
    return found;
};

const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'playlists-matrix-admin',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'playlists-matrix-bob',
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(adminAuth.status === 200 && bobAuth.status === 200,
    `admin and bob both authenticate (got ${adminAuth.status}/${bobAuth.status})`);
const A = { token: adminAuth.data.AccessToken, deviceId: 'playlists-matrix-admin' };
const B = { token: bobAuth.data.AccessToken, deviceId: 'playlists-matrix-bob' };
const adminId = adminAuth.data.User.Id;
const bobId = bobAuth.data.User.Id;

// Only testvideo is ever touched (longvideo belongs to the chaos campaigns).
const libRes = await api('/Items?recursive=true&includeItemTypes=Movie', A);
const testvideo = (libRes.data.Items ?? []).find(i => i.Name === 'testvideo');
assert(Boolean(testvideo), 'testvideo exists in the library');
const TV = testvideo.Id;
log(`testvideo id: ${TV}`);

const swept = await cleanSweep(A);
if (swept) log(`pre-run sweep deleted ${swept} leftover ${QA_PREFIX} playlists`);

const expect = (res, status, label) =>
    assert(res.status === status, `${label}: expect ${status}, got ${res.status}`);

// ---------------------------------------------------------------------------
// Phase A: admin CRUD on own playlist (default create -> OpenAccess=true)
// ---------------------------------------------------------------------------
const create = await api('/Playlists', {
    method: 'POST', ...A,
    body: { Name: `${QA_PREFIX}-main`, Ids: [TV], UserId: adminId, MediaType: 'Video' }
});
expect(create, 200, 'admin create playlist (body, default IsPublic)');
const plId = create.data.Id;
created.push(plId);

const plGet = await api(`/Playlists/${plId}`, A);
expect(plGet, 200, 'admin GET playlist');
assert(plGet.data.OpenAccess === true,
    'body create defaults IsPublic=true -> OpenAccess=true (any user can read)');
assert(Array.isArray(plGet.data.Shares) && plGet.data.Shares.length === 0,
    'fresh playlist has no shares');
assert(Array.isArray(plGet.data.ItemIds) && plGet.data.ItemIds.length === 1 && plGet.data.ItemIds[0] === TV,
    'GET /Playlists/{id} shape: ItemIds lists the seed item');
assert(Object.keys(plGet.data).sort().join(',') === 'ItemIds,OpenAccess,Shares',
    'GET /Playlists/{id} returns exactly {OpenAccess, Shares, ItemIds} (no Name!)');

const items1 = await api(`/Playlists/${plId}/Items`, A);
expect(items1, 200, 'admin GET playlist items');
assert(items1.data.TotalRecordCount === 1 && items1.data.Items[0].Id === TV,
    'playlist items QueryResult lists testvideo');
assert(items1.data.Items[0].PlaylistItemId === TV,
    'PlaylistItemId == media item id (entries are not individually addressable)');

// owner self-permission cell
const ownPerm = await api(`/Playlists/${plId}/Users/${adminId}`, A);
expect(ownPerm, 200, 'owner GET own /Users entry');
assert(ownPerm.data.UserId === adminId && ownPerm.data.CanEdit === true,
    'owner always sees self as CanEdit:true');

const emptyUsers = await api(`/Playlists/${plId}/Users`, A);
expect(emptyUsers, 200, 'owner GET users list');
assert(Array.isArray(emptyUsers.data) && emptyUsers.data.length === 0,
    'fresh playlist users list is []');

// duplicates + paging
expect(await api(`/Playlists/${plId}/Items?ids=${TV}`, { method: 'POST', ...A }),
    204, 'admin add duplicate item');
const items2 = await api(`/Playlists/${plId}/Items`, A);
assert(items2.data.TotalRecordCount === 2,
    `duplicate add creates a second entry (TotalRecordCount=${items2.data.TotalRecordCount})`);
const paged = await api(`/Playlists/${plId}/Items?startIndex=1&limit=1`, A);
assert(paged.data.Items.length === 1 && paged.data.TotalRecordCount === 2,
    'GET Items paging: startIndex/limit window over TotalRecordCount');

// move (owner)
expect(await api(`/Playlists/${plId}/Items/${TV}/Move/0`, { method: 'POST', ...A }),
    204, 'owner move entry');

// remove by EntryIds: the entry id is the MEDIA id, so ALL duplicates go at once
expect(await api(`/Playlists/${plId}/Items?EntryIds=${TV}`, { method: 'DELETE', ...A }),
    204, 'owner remove entries by EntryIds');
const items3 = await api(`/Playlists/${plId}/Items`, A);
assert(items3.data.TotalRecordCount === 0,
    'remove-by-EntryIds removes ALL entries of the item (duplicates included)');
expect(await api(`/Playlists/${plId}/Items?ids=${TV}`, { method: 'POST', ...A }),
    204, 'admin re-add item');

// annotate (rename)
expect(await api(`/Playlists/${plId}`, { method: 'POST', ...A, body: { Name: `${QA_PREFIX}-renamed` } }),
    204, 'owner rename playlist');

// ---------------------------------------------------------------------------
// Phase B: bob's DEFAULT access to admin's (open) playlist + anon 401s
// ---------------------------------------------------------------------------
expect(await api(`/Playlists/${plId}`, B), 200,
    'bob GET admin\'s open playlist: 200 (open by default)');
expect(await api(`/Playlists/${plId}/Items`, B), 200,
    'bob GET items of admin\'s open playlist: 200');
expect(await api(`/Playlists/${plId}/Items?ids=${TV}`, { method: 'POST', ...B }), 403,
    'bob add item to admin\'s playlist: 403 (read is open, write is not)');
expect(await api(`/Playlists/${plId}`, { method: 'POST', ...B, body: { Name: 'bob-x' } }), 403,
    'bob update admin\'s playlist: 403');
expect(await api(`/Playlists/${plId}/Items/${TV}/Move/0`, { method: 'POST', ...B }), 403,
    'bob move item in admin\'s playlist: 403');
expect(await api(`/Playlists/${plId}/Items?EntryIds=${TV}`, { method: 'DELETE', ...B }), 403,
    'bob remove item from admin\'s playlist: 403');
expect(await api(`/Playlists/${plId}/Users`, B), 403,
    'bob GET users of admin\'s playlist: 403 (owner-only read)');
expect(await api(`/Playlists/${plId}/Users/${adminId}`, B), 403,
    'bob GET admin\'s share entry: 403 (not self, no CanEdit)');
expect(await api(`/Playlists/${plId}/Users/${adminId}`, { method: 'POST', ...B, body: { CanEdit: true } }), 403,
    'bob cannot grant himself a share: 403 (owner-only)');
expect(await api(`/Playlists/${plId}/Users/${bobId}`, { method: 'DELETE', ...B }), 403,
    'bob remove share without one: 403 (permission checked before lookup)');
expect(await api(`/Items/${plId}`, { method: 'DELETE', ...B }), 401,
    'bob DELETE admin\'s visible playlist: 401 (visible but not deletable)');

// anon: every route is 401 (class-level [Authorize])
const ANON_ROUTES = [
    ['GET', `/Playlists/${plId}`],
    ['GET', `/Playlists/${plId}/Items`],
    ['GET', `/Playlists/${plId}/Users`],
    ['POST', '/Playlists'],
    ['POST', `/Playlists/${plId}`],
    ['POST', `/Playlists/${plId}/Items?ids=${TV}`],
    ['DELETE', `/Playlists/${plId}/Items?EntryIds=${TV}`],
    ['POST', `/Playlists/${plId}/Users/${bobId}`],
    ['DELETE', `/Playlists/${plId}/Users/${bobId}`],
    ['POST', `/Playlists/${plId}/Items/${TV}/Move/0`],
    ['GET', `/Items/${TV}/InstantMix`],
];
for (const [method, path] of ANON_ROUTES) {
    const res = await api(path, { method, body: method === 'POST' ? {} : undefined });
    expect(res, 401, `anon ${method} ${path.replace(TV, '{testvideo}')}`);
}

// ---------------------------------------------------------------------------
// Phase C: the sharing model, t+0 window (before the ~0.5s revert)
// Each POST /Users triggers the refresh pipeline, so the t+0 assertions below
// run back-to-back IMMEDIATELY after the share POSTs.
// ---------------------------------------------------------------------------
expect(await api(`/Playlists/${plId}/Users/${bobId}`, { method: 'POST', ...A, body: { CanEdit: false } }),
    204, 'owner shares playlist with bob (CanEdit=false)');
expect(await api(`/Playlists/${plId}/Users/${bobId}`, B), 200,
    'shared bob GET own share entry: 200');
const bobPerm = await api(`/Playlists/${plId}/Users/${bobId}`, B);
assert(bobPerm.data.CanEdit === false, 'bob\'s share entry reads CanEdit:false');
expect(await api(`/Playlists/${plId}/Users/${adminId}`, B), 403,
    'shared bob GET admin\'s entry: 403 (no CanEdit, not self)');
expect(await api(`/Playlists/${plId}/Items?ids=${TV}`, { method: 'POST', ...B }), 403,
    'CanEdit:false bob add item: 403');
expect(await api(`/Playlists/${plId}`, { method: 'POST', ...B, body: { Name: 'bob-x' } }), 403,
    'CanEdit:false bob update playlist: 403');
expect(await api(`/Playlists/${plId}/Items/${TV}/Move/0`, { method: 'POST', ...B }), 403,
    'CanEdit:false bob move item: 403');
expect(await api(`/Playlists/${plId}/Items?EntryIds=${TV}`, { method: 'DELETE', ...B }), 403,
    'CanEdit:false bob remove item: 403');
expect(await api(`/Playlists/${plId}/Users`, B), 403,
    'shared bob GET users list: 403 (still owner-only)');
expect(await api(`/Playlists/${plId}/Users/${adminId}`, { method: 'POST', ...B, body: { CanEdit: true } }), 403,
    'shared bob share-update: 403 (owner-only)');
expect(await api(`/Playlists/${plId}/Users/${adminId}`, { method: 'DELETE', ...B }), 403,
    'shared bob DELETE admin\'s (nonexistent) share: 403 (not permitted)');
expect(await api(`/Playlists/${plId}/Users/${bobId}`, { method: 'DELETE', ...B }), 403,
    'CanEdit:false bob DELETE own share: 403 (not permitted)');

expect(await api(`/Playlists/${plId}/Users/${bobId}`, { method: 'POST', ...A, body: { CanEdit: true } }),
    204, 'owner upgrades bob to CanEdit=true');
expect(await api(`/Playlists/${plId}/Users/${bobId}`, B), 200,
    'CanEdit bob GET own share entry: 200');
const bobPerm2 = await api(`/Playlists/${plId}/Users/${bobId}`, B);
assert(bobPerm2.data.CanEdit === true, 'bob\'s share entry now reads CanEdit:true');
expect(await api(`/Playlists/${plId}/Users/${adminId}`, B), 404,
    'CanEdit bob GET admin\'s (nonexistent) share entry: 404 "User permissions not found"');
expect(await api(`/Playlists/${plId}/Items?ids=${TV}`, { method: 'POST', ...B }), 204,
    'CanEdit bob add item: 204');
expect(await api(`/Playlists/${plId}/Items/${TV}/Move/0`, { method: 'POST', ...B }), 204,
    'CanEdit bob move item: 204');
expect(await api(`/Playlists/${plId}`, { method: 'POST', ...B, body: { Name: `${QA_PREFIX}-bob-edited` } }), 204,
    'CanEdit bob rename playlist: 204');
expect(await api(`/Playlists/${plId}/Items?EntryIds=${TV}`, { method: 'DELETE', ...B }), 204,
    'CanEdit bob remove item: 204');
expect(await api(`/Playlists/${plId}/Users/${adminId}`, { method: 'DELETE', ...B }), 404,
    'CanEdit bob DELETE admin\'s (nonexistent) share: 404 (permitted, but no share record)');
expect(await api(`/Playlists/${plId}/Users/${bobId}`, { method: 'DELETE', ...B }), 204,
    'CanEdit bob DELETE own share: 204');

// [PINNED-BUG 2 FIXED - FLIPPED GREEN 2026-12-08] DELETE
// /Playlists/{id}/Users/{userId} used to be a silent 204 no-op at t+0: the
// share stayed listed because RemoveUserFromShares re-fetched the playlist
// and List.Remove fell back to reference equality on
// PlaylistUserPermissions. The playlist-share-fixes branch (2bee1354a4)
// removes by user id, so the share is GONE at t+0. Flipped consequence
// pinned below: bob's self-removal already deleted the ONLY share record,
// so the owner's follow-up DELETE of the same (now nonexistent) share is a
// permitted 404 - the same contract as the "nonexistent share: 404" assert
// above - instead of the old 204-on-second-remove.
const usersAfter = await api(`/Playlists/${plId}/Users`, A);
assert(!usersAfter.data.some(s => s.UserId === bobId),
    't+0 after bob\'s self-removal the share is GONE (was: STILL LISTED - RemoveUserFromShares List.Remove by reference equality) [FLIP-ON-REBUILD]');

expect(await api(`/Playlists/${plId}/Users/${bobId}`, { method: 'DELETE', ...A }), 404,
    'owner DELETE bob\'s share: 404 (bob\'s self-removal already removed it - fixed contract [FLIP-ON-REBUILD]');
const usersAfterOwner = await api(`/Playlists/${plId}/Users`, A);
assert(!usersAfterOwner.data.some(s => s.UserId === bobId),
    't+0 after the owner\'s removal the share is GONE (was: STILL LISTED - same no-op bug) [FLIP-ON-REBUILD]');

// [PINNED-BUG 1 FIXED - FLIP-ON-REBUILD] The share-wipe race: on the v12.4
// image a fresh playlist whose share grant was immediately followed by a
// metadata save (rename) lost the grant after settle. Mechanism (pinned with
// live xml/DB polling): PlaylistManager resolved playlists via GetItemList,
// which hands out FRESH database-deserialized instances, while the metadata
// refresh pipeline (the ForceSave refresh AddToPlaylistInternal queues for
// every item add) operates on the library CACHE instance - so the grant was
// invisible to the refresh, and the refresh's late save (~135ms after
// create) wrote the shareless create-time state back over the grant (DB blob
// AND playlist.xml). The playlist-share-fixes branch resolves
// GetPlaylistForUser through the library cache, so mutations and refreshes
// share one instance and the grant survives. Today the asserts below are RED
// FLIPPED GREEN 2026-12-08 on the jellyfin-mybuild:dev13 rebuild
// (server my-build@b3920edb15).

// ---------------------------------------------------------------------------
// Phase D: the share-wipe race (fresh playlist) + private playlists
// ---------------------------------------------------------------------------
const wipeCreate = await api('/Playlists', {
    method: 'POST', ...A,
    body: { Name: `${QA_PREFIX}-wipe`, Ids: [TV], UserId: adminId, MediaType: 'Video' }
});
expect(wipeCreate, 200, 'create fresh playlist for the share-wipe race');
const wipeId = wipeCreate.data.Id;
created.push(wipeId);
expect(await api(`/Playlists/${wipeId}/Users/${bobId}`, { method: 'POST', ...A, body: { CanEdit: true } }),
    204, 'share fresh playlist with bob (CanEdit=true)');
expect(await api(`/Playlists/${wipeId}`, { method: 'POST', ...A, body: { Name: `${QA_PREFIX}-wipe-raced` } }),
    204, 'back-to-back rename save (races the share save)');
await sleep(2500);
const wipeUsers = await api(`/Playlists/${wipeId}/Users`, A);
assert(Array.isArray(wipeUsers.data) && wipeUsers.data.length === 1
    && wipeUsers.data[0].UserId === bobId && wipeUsers.data[0].CanEdit === true,
    'after the racing save + settle the share SURVIVES (was: list REVERTED to [] - grant wiped by the create-time snapshot) [FLIP-ON-REBUILD]');
expect(await api(`/Playlists/${wipeId}/Items?ids=${TV}`, { method: 'POST', ...B }), 204,
    'post-race bob add item: 204 (CanEdit share intact after the racing save) [FLIP-ON-REBUILD]');

const privCreate = await api('/Playlists', {
    method: 'POST', ...A,
    body: { Name: `${QA_PREFIX}-private`, Ids: [TV], UserId: adminId, MediaType: 'Video', IsPublic: false }
});
expect(privCreate, 200, 'admin create private playlist (IsPublic:false)');
const privId = privCreate.data.Id;
created.push(privId);
const privGet = await api(`/Playlists/${privId}`, A);
assert(privGet.data.OpenAccess === false, 'explicit IsPublic:false -> OpenAccess=false at create');

expect(await api(`/Playlists/${privId}`, B), 404,
    'bob GET admin\'s private playlist: 404 (invisible - 404, not 403)');
expect(await api(`/Playlists/${privId}/Items`, B), 404,
    'bob GET items of private playlist: 404');
expect(await api(`/Playlists/${privId}/Users`, B), 404,
    'bob GET users of private playlist: 404');
expect(await api(`/Items/${privId}`, { method: 'DELETE', ...B }), 404,
    'bob DELETE private playlist: 404 (invisible -> not found, not 401)');
await sleep(1500);
expect(await api(`/Playlists/${privId}`, B), 404,
    'private state is stable after settle (create-time snapshot is consistent)');

// [PINNED-BUG 3 FIXED - FLIP-ON-REBUILD] Sharing a playlist with a user who
// cannot see it used to 500 (NullReferenceException):
// PlaylistManager.AddUserToShares re-resolved the playlist FOR THE TARGET
// user, who has no visibility yet, and dereferenced null (also 500 for a
// nonexistent target user). The playlist-share-fixes branch validates
// against the REQUESTING (owner) context - granting access to a user who
// cannot see the playlist yet is the point of the operation - and maps
// unknown target users to 404. Fixed contract asserted below; today these
// asserts FLIPPED GREEN 2026-12-08 on the jellyfin-mybuild:dev13 rebuild
// (server my-build@b3920edb15). The grant is revoked afterwards so the later Phase F
// instant-mix check still sees the playlist as invisible to bob.
expect(await api(`/Playlists/${privId}/Users/${bobId}`, { method: 'POST', ...A, body: { CanEdit: true } }),
    204, 'owner shares with a user who CANNOT see the playlist: 204 grant (was: 500 NRE) [FLIP-ON-REBUILD]');
expect(await api(`/Playlists/${privId}`, B), 200,
    'granted bob can now GET the private playlist: 200 (grant is effective at t+0) [FLIP-ON-REBUILD]');
const grantedPerm = await api(`/Playlists/${privId}/Users/${bobId}`, B);
assert(grantedPerm.status === 200 && grantedPerm.data.CanEdit === true,
    `granted bob's share entry reads CanEdit:true (got ${grantedPerm.status}) [FLIP-ON-REBUILD]`);
const ghostId = '11111111111111111111111111111111';
const ghostShare = await api(`/Playlists/${privId}/Users/${ghostId}`, { method: 'POST', ...A, body: { CanEdit: true } });
assert(ghostShare.status === 404,
    `share with a nonexistent user: 404 (was: 500 NRE) (got ${ghostShare.status}) [FLIP-ON-REBUILD]`);
expect(await api(`/Playlists/${privId}/Users/${bobId}`, { method: 'DELETE', ...A }), 204,
    'owner revokes bob\'s grant again: 204 (so the Phase F visibility checks stay 404)');
expect(await api(`/Playlists/${privId}`, B), 404,
    'after revocation bob cannot see the private playlist again: 404 [FLIP-ON-REBUILD]');

// obsolete query-param create path: no IsPublic -> PRIVATE (null -> false),
// the opposite of the body path default
const queryCreate = await api(`/Playlists?name=${QA_PREFIX}-query&ids=${TV}&userId=${adminId}&mediaType=Video`, { method: 'POST', ...A });
expect(queryCreate, 200, 'obsolete query-param create still works');
const queryId = queryCreate.data.Id;
created.push(queryId);
const queryGet = await api(`/Playlists/${queryId}`, A);
assert(queryGet.data.OpenAccess === false,
    'query-param create (no IsPublic) yields OpenAccess=false - body create defaults true, query create defaults false');

// ---------------------------------------------------------------------------
// Phase E: bob-owned playlists + cross-user delete matrix
// ---------------------------------------------------------------------------
const bobCreate = await api('/Playlists', {
    method: 'POST', ...B,
    body: { Name: `${QA_PREFIX}-bob-own`, Ids: [TV], UserId: bobId, MediaType: 'Video' }
});
expect(bobCreate, 200, 'bob creates his own playlist');
const bobPlId = bobCreate.data.Id;
created.push(bobPlId);
expect(await api(`/Playlists/${bobPlId}`, B), 200, 'bob GET own playlist');
expect(await api(`/Playlists/${bobPlId}/Items?ids=${TV}`, { method: 'POST', ...B }), 204,
    'bob adds to his own playlist');
expect(await api(`/Playlists/${bobPlId}`, { method: 'POST', ...B, body: { Name: `${QA_PREFIX}-bob-renamed` } }), 204,
    'bob renames his own playlist');
const bobUsers = await api(`/Playlists/${bobPlId}/Users`, B);
expect(bobUsers, 200, 'bob GET users of his own playlist (owner)');
expect(await api(`/Items/${bobPlId}`, { method: 'DELETE', ...B }), 204,
    'bob DELETE own playlist: 204 (owner)');
created.splice(created.indexOf(bobPlId), 1);

const bobCreate2 = await api('/Playlists', {
    method: 'POST', ...B,
    body: { Name: `${QA_PREFIX}-bob-second`, Ids: [TV], UserId: bobId, MediaType: 'Video' }
});
const bobPlId2 = bobCreate2.data.Id;
created.push(bobPlId2);
expect(await api(`/Items/${bobPlId2}`, { method: 'DELETE', ...A }), 204,
    'admin DELETE bob\'s playlist: 204 (Playlist.CanDelete: admin || owner)');
created.splice(created.indexOf(bobPlId2), 1);

// ---------------------------------------------------------------------------
// Phase F: instant mix (the v12.4 play-queue surface)
// ---------------------------------------------------------------------------
const mixFromVideo = await api(`/Items/${TV}/InstantMix`, A);
expect(mixFromVideo, 200, 'instant mix from testvideo');
assert(mixFromVideo.data.Items.length === 0 && mixFromVideo.data.TotalRecordCount === 0,
    'instant mix from a MOVIE: 200 with empty Items (music-only feature)');
assert('StartIndex' in mixFromVideo.data, 'instant mix shape: QueryResult {Items, TotalRecordCount, StartIndex}');
expect(await api(`/Playlists/${plId}/InstantMix`, A), 200,
    'instant mix from a playlist: 200 (empty for a video playlist)');
expect(await api(`/Items/${TV}/InstantMix`, B), 200,
    'bob instant mix on testvideo: 200 (item is visible to him)');
expect(await api(`/Playlists/${privId}/InstantMix`, B), 404,
    'bob instant mix on admin\'s PRIVATE playlist: 404 (visibility-filtered)');
expect(await api('/Items/1234567890abcdef1234567890abcdef/InstantMix', A), 404,
    'instant mix from a nonexistent item: 404');
expect(await api('/Items/00000000000000000000000000000000/InstantMix', A), 400,
    'instant mix with the empty guid: 400 (Guid can\'t be empty)');

// ---------------------------------------------------------------------------
// Phase G: persisted-vs-reverted content, cleanup, self-cleaning proof
// ---------------------------------------------------------------------------
const byName = await api(`/Items?recursive=true&includeItemTypes=Playlist&searchTerm=${QA_PREFIX}`, A);
const mainRow = (byName.data.Items ?? []).find(i => i.Id === plId);
assert(mainRow && mainRow.Name === `${QA_PREFIX}-bob-edited`,
    `item NAME persists across the revert (bob's CanEdit rename stuck: "${mainRow?.Name}")`);

for (const id of [...created]) {
    expect(await api(`/Items/${id}`, { method: 'DELETE', ...A }), 204, `cleanup DELETE ${id}`);
}
const leftovers = await sweepClean(A);
assert(leftovers === 0, `cleanup sweep: no ${QA_PREFIX} playlists remain (found ${leftovers})`);
expect(await api(`/Playlists/${plId}`, A), 404, 'deleted playlist GET: 404');

log(`playlists matrix complete: ${process.exitCode ? 'FAILURES ABOVE' : 'all green'}`);
