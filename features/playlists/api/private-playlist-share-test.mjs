// Upstream issue jellyfin#18534: "Sharing a private playlist with a user
// fails with a NullReferenceException" (W3-2, wave 3).
//
// The report: `POST /Playlists/{id}/Users/{userId}` on a PRIVATE playlist
// returns HTTP 500 (NullReferenceException in
// PlaylistManager.AddUserToShares). The controller resolves the playlist
// as the CALLING user (the owner), but AddUserToShares looked it up again
// as the user being ADDED - who cannot see a private playlist yet - so the
// lookup returned null and `playlist.Shares` dereferenced it. Public
// playlists shared fine (204).
//
// VERDICT on our line: DOES NOT REPRODUCE - ALREADY-FIXED BY OUR OWN
// playlist-share-fixes stack (the exact code path the issue flags):
// PlaylistManager.AddUserToShares resolves the playlist for the
// REQUESTING user with an explicit NRE guard ("Resolve the playlist for
// the *requesting* user, not the share target: ... dereferencing it below
// crashed with a NullReferenceException (HTTP 500)"). Upstream
// (b872d73030) still has the target-user lookup and the NRE; our commit
// is a PR candidate.
//
// All pins are GREEN regression guards: a red [REGRESSION #18534] pin
// means the owner-context resolve was lost (a merge from upstream would
// do it - the upstream AddUserToShares still looks up the playlist as the
// share TARGET) and the NRE is back.
//
// Setup: bob owns the playlist; a THROWAWAY NON-ADMIN user is the share
// target (admins are always visible-side, so the pre-share visibility
// contrast needs a regular user). Self-cleaning: both playlists and the
// throwaway user are deleted on exit.
//
// Usage: node features/playlists/api/private-playlist-share-test.mjs [port|url]

import { api, setBase, log, assert, sleep, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const DEVICE = 'qa-18534';
const GRANTEE_NAME = `qa-share-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
const GRANTEE_PW = 'qa-share-password-1';
const ZERO = '00000000000000000000000000000000';

const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-admin`,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(adminAuth.status === 200, `admin session login (got ${adminAuth.status})`);
const admin = { token: adminAuth.data.AccessToken, userId: adminAuth.data.User.Id, deviceId: `${DEVICE}-admin` };

const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-bob`,
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(bobAuth.status === 200, `bob session login (got ${bobAuth.status})`);
const bob = { token: bobAuth.data.AccessToken, userId: bobAuth.data.User.Id, deviceId: `${DEVICE}-bob` };

const movieId = (await api('/Items?recursive=true&includeItemTypes=Movie&searchTerm=testvideo', bob))
    .data.Items.find(i => i.Name === 'testvideo')?.Id;
assert(!!movieId, 'testvideo found for playlist content');

// The user-facing visibility gate is the Playlists ROUTE family
// (GetPlaylistForUser -> 404 for non-visible users), not the raw /Items
// listing (which is not share-filtered).
const granteeSees = async (grantee, playlistId) =>
    (await api(`/Playlists/${playlistId}`, grantee)).status === 200;

let grantee = null;
let granteeId = null;
const createdPlaylists = [];
try {
    // ------------------------------------------------- throwaway grantee user
    const created = await api('/Users/New', { method: 'POST', ...admin, body: { Name: GRANTEE_NAME } });
    assert(created.status === 200, `throwaway grantee user created (got ${created.status})`);
    granteeId = created.data?.Id;
    await api(`/Users/${granteeId}/Password`, { method: 'POST', ...admin, body: { Id: granteeId, NewPw: GRANTEE_PW } });
    const granteeAuth = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId: `${DEVICE}-grantee`,
        body: { Username: GRANTEE_NAME, Pw: GRANTEE_PW }
    });
    assert(granteeAuth.status === 200, `grantee can log in with the set password (got ${granteeAuth.status})`);
    grantee = { token: granteeAuth.data.AccessToken, userId: granteeId, deviceId: `${DEVICE}-grantee` };

    // ------------------------------------------------------ the private share
    const priv = await api('/Playlists', {
        method: 'POST', ...bob,
        body: { Name: `QA private ${GRANTEE_NAME}`, IsPublic: false } // CreatePlaylistDto.IsPublic defaults to true
    });
    assert(priv.status === 200, `private playlist created (got ${priv.status})`);
    const privId = priv.data?.Id;
    createdPlaylists.push(privId);

    const addItem = await api(`/Playlists/${privId}/Items?ids=${movieId}`, { method: 'POST', ...bob });
    assert(addItem.status === 204, `movie added to the playlist (got ${addItem.status})`);

    // The created playlist really is private (OpenAccess=false via IsPublic=false).
    const privView = await api(`/Playlists/${privId}`, bob);
    assert(privView.status === 200 && privView.data?.OpenAccess === false,
        `created playlist is PRIVATE (OpenAccess=${privView.data?.OpenAccess} - CreatePlaylistDto.IsPublic defaults to true, so the body must say false)`);

    // Pre-share: the private playlist is invisible to the (non-admin) grantee.
    assert(!(await granteeSees(grantee, privId)),
        'pre-share: the grantee does NOT see the private playlist (visibility contract)');

    // THE #18534 call: the owner shares the private playlist with the grantee.
    const share = await api(`/Playlists/${privId}/Users/${granteeId}`, {
        method: 'POST', ...bob, body: { UserId: granteeId, CanEdit: false }
    });
    assert(share.status === 204,
        `[REGRESSION #18534] sharing a PRIVATE playlist with a user succeeds (owner-context resolve; got ${share.status} - upstream returns 500 NullReferenceException here)`);

    // The share is stored and grants access.
    const sharesRes = await api(`/Playlists/${privId}/Users`, bob);
    const shares = sharesRes.data || [];
    assert(shares.some(s => s.UserId === granteeId && s.CanEdit === false),
        `[REGRESSION #18534] the share is stored (CanEdit=false for the grantee; [${JSON.stringify(shares)}])`);
    assert(await granteeSees(grantee, privId),
        '[REGRESSION #18534] the grantee SEES the private playlist after being shared on it');
    const granteeItems = await api(`/Playlists/${privId}/Items`, grantee);
    const itemNames = (granteeItems.data?.Items || []).map(i => i.Name);
    assert(itemNames.includes('testvideo'),
        `[REGRESSION #18534] the grantee can read the shared playlist's items (got [${itemNames.join(', ')}])`);

    // ------------------------------------------------------- contrast rows
    const pub = await api('/Playlists', {
        method: 'POST', ...bob,
        body: { Name: `QA public ${GRANTEE_NAME}`, IsPublic: true }
    });
    assert(pub.status === 200, `public playlist created (got ${pub.status})`);
    createdPlaylists.push(pub.data?.Id);
    const sharePub = await api(`/Playlists/${pub.data.Id}/Users/${granteeId}`, {
        method: 'POST', ...bob, body: { UserId: granteeId, CanEdit: false }
    });
    assert(sharePub.status === 204,
        `contrast: sharing a PUBLIC playlist also succeeds (got ${sharePub.status})`);

    // Negative guards (the fix's ArgumentException paths, not NREs).
    const ghostPlaylist = await api(`/Playlists/${ZERO}/Users/${granteeId}`, {
        method: 'POST', ...bob, body: { UserId: granteeId, CanEdit: false }
    });
    assert(ghostPlaylist.status === 404,
        `guard: sharing a nonexistent playlist id is a clean 404, not an NRE (got ${ghostPlaylist.status})`);
    const ghostUser = await api(`/Playlists/${privId}/Users/${ZERO}`, {
        method: 'POST', ...bob, body: { UserId: ZERO, CanEdit: false }
    });
    assert(ghostUser.status === 404,
        `guard: sharing with a nonexistent user id is a clean 404, not an NRE (got ${ghostUser.status})`);
} finally {
    // ------------------------------------------------------------- cleanup
    for (const pid of createdPlaylists.filter(Boolean)) {
        const del = await api(`/Items/${pid}`, { method: 'DELETE', ...bob });
        assert(del.status === 204, `cleanup: playlist ${pid.slice(0, 8)} deleted (got ${del.status})`);
    }
    if (granteeId) {
        const del = await api(`/Users/${granteeId}`, { method: 'DELETE', ...admin });
        assert(del.status === 204, `cleanup: throwaway user deleted (got ${del.status})`);
    }
    log('cleanup done');
}

log(`done. ${process.exitCode ? 'FAILURES above.' : 'All pins green.'}`);
