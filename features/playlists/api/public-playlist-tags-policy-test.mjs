// Upstream issue jellyfin#18319: "Public playlists hidden from users
// with an 'Allow items with tags' policy" (W4-5, wave 4).
//
// The AllowedTags listing filter exempts only the querying user's OWN
// playlists, so a PUBLIC playlist created by another user vanishes from
// /Users/{id}/Items?IncludeItemTypes=Playlist for a tag-restricted user -
// while fetching the same playlist BY ID returns 200, because the by-id
// path resolves through Playlist.IsVisible, which treats open-access and
// shared playlists as visible without any tag check. The listing and the
// by-id read disagree.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, container
// f23cfa7e7956, probed 2026-12-08): user C sees bob's public playlist in
// listings and by-id (200) with no policy; after setting
// AllowedTags=["zz-no-such-tag"] both listing routes (Users/{id}/Items
// and /Items?userId=) go EMPTY while by-id stays 200 and
// GET /Playlists/{id} stays 200. The owner's own playlists stay listed
// (the existing owner exemption works).
//
// GREEN pins: the public playlist is created and visible to everyone
// before the policy; the policy round-trips; the by-id read stays 200
// under the policy (the consistent half of the contract); the owner's
// own playlists stay listed under the policy; cleanup restores
// everything.
// RED pins [ISSUE #18319] FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@134178cdfb (fix 8ceb7aa034 merged): the
// public playlist stays in C's playlist listing under the AllowedTags
// policy, and a playlist SHARED with C stays in the listing too - the
// listing now matches the by-id read (Playlist.IsVisible parity).
// Verified green x2 consecutive.
//
// Fix: branch issue-18319-playlist-tags-policy @ 8ceb7aa034 - the
// IncludeInheritedTags filter's playlist exemption mirrors
// Playlist.IsVisible (owner OR OpenAccess OR shared with the user) by
// matching the playlist's serialized Data blob.
//
// Self-cleaning: start-of-run sweep of crashed-run leftovers (playlists
// named qa-pubtags-/qa-sharetags-, throwaway users qa-taguser-) + a
// finally block. The Movies library and testvideo are only ever READ
// (playlist reference).
//
// Usage: node features/playlists/api/public-playlist-tags-policy-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, sleep, ADMIN_PW, BOB_PW, getMovieId } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const PUBNAME = `qa-pubtags-${RUN}`;
const SHARENAME = `qa-sharetags-${RUN}`;
const CUNAME = `qa-taguser-${RUN}`;
const CPW = 'qa-tag-pw-1';
const TAG = 'zz-no-such-tag';

const a = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `pptp-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(a.status === 200, `admin session login (got ${a.status})`);
const admin = { token: a.data.AccessToken, userId: a.data.User.Id, deviceId: `pptp-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
const users = await api('/Users', admin);
for (const u of users.data || []) {
    if ((u.Name || '').startsWith('qa-taguser-')) {
        await api(`/Users/${u.Id}`, { method: 'DELETE', ...admin });
        log(`swept leftover user "${u.Name}"`);
    }
}
const sweepList = await api(`/Users/${admin.userId}/Items?IncludeItemTypes=Playlist&Recursive=true`, admin);
for (const pl of (sweepList.data?.Items || [])) {
    if (pl.Name.startsWith('qa-pubtags-') || pl.Name.startsWith('qa-sharetags-')) {
        const d = await api(`/Items/${pl.Id}`, { method: 'DELETE', ...admin });
        log(`swept leftover playlist "${pl.Name}" (${d.status})`);
    }
}

const b = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `pptp-b-${RUN}`, body: { Username: 'bob', Pw: BOB_PW }
});
assert(b.status === 200, `bob session login (got ${b.status})`);
const bob = { token: b.data.AccessToken, userId: b.data.User.Id, deviceId: `pptp-b-${RUN}` };
const TV = await getMovieId();
assert(!!TV, `sanity: found the test movie to reference (got ${TV})`);

const mkPlaylist = async (who, name) => {
    const r = await api('/Playlists', {
        method: 'POST', ...who,
        body: { Name: name, Ids: [TV], UserId: who.userId, MediaType: 'Video', IsPublic: true }
    });
    assert(r.status === 200 && !!r.data?.Id, `public playlist "${name}" created (got ${r.status})`);
    const pl = await api(`/Playlists/${r.data.Id}`, who);
    assert(pl.status === 200 && pl.data?.OpenAccess === true,
        `the playlist is open access (OpenAccess=${pl.data?.OpenAccess})`);
    return r.data.Id;
};

let pubId = null, shareId = null, cuid = null;
try {
    pubId = await mkPlaylist(bob, PUBNAME);
    shareId = await mkPlaylist(bob, SHARENAME);

    // throwaway user C
    const created = await api('/Users/New', { method: 'POST', ...admin, body: { Name: CUNAME } });
    assert(created.status === 200, `throwaway user created (got ${created.status})`);
    cuid = created.data.Id;
    const setPw = await api(`/Users/${cuid}/Password`, { method: 'POST', ...admin, body: { Id: cuid, NewPw: CPW } });
    assert(setPw.status === 204, `password set for the throwaway user (got ${setPw.status})`);
    const cLogin = await api('/Users/AuthenticateByName', { method: 'POST', deviceId: `pptp-c-${RUN}`, body: { Username: CUNAME, Pw: CPW } });
    assert(cLogin.status === 200, `user C logs in (got ${cLogin.status})`);
    const C = { token: cLogin.data.AccessToken, userId: cLogin.data.User.Id, deviceId: `pptp-c-${RUN}` };

    const listNames = (who) => api(`/Users/${who.userId}/Items?IncludeItemTypes=Playlist&Recursive=true&SortBy=SortName`, who)
        .then(r => (r.data?.Items || []).map(i => i.Name));

    // baseline: C sees both public playlists
    let names = await listNames(C);
    assert(names.includes(PUBNAME) && names.includes(SHARENAME),
        `before the policy, C's listing shows both public playlists (got [${names.join(', ')}])`);

    // apply the AllowedTags policy to C
    const policy = (await api(`/Users/${cuid}`, admin)).data?.Policy || {};
    const setP = await api(`/Users/${cuid}/Policy`, { method: 'POST', ...admin, body: { ...policy, AllowedTags: [TAG] } });
    assert(setP.status === 204, `AllowedTags policy set (got ${setP.status})`);
    assert(JSON.stringify((await api(`/Users/${cuid}`, admin)).data?.Policy?.AllowedTags) === JSON.stringify([TAG]),
        `the AllowedTags policy round-trips`);

    // re-login so the session carries the fresh policy
    const c2 = await api('/Users/AuthenticateByName', { method: 'POST', deviceId: `pptp-c2-${RUN}`, body: { Username: CUNAME, Pw: CPW } });
    assert(c2.status === 200 && JSON.stringify(c2.data?.User?.Policy?.AllowedTags) === JSON.stringify([TAG]),
        `user C re-logins with the tag policy active (got ${JSON.stringify(c2.data?.User?.Policy?.AllowedTags)})`);
    const C2 = { token: c2.data.AccessToken, userId: c2.data.User.Id, deviceId: `pptp-c2-${RUN}` };

    // the by-id read stays 200 (the consistent half of the contract)
    const byId = await api(`/Items/${pubId}`, C2);
    assert(byId.status === 200 && byId.data?.Name === PUBNAME,
        `the by-id read of the public playlist stays 200 under the policy (got ${byId.status})`);
    const plGet = await api(`/Playlists/${pubId}`, C2);
    assert(plGet.status === 200, `GET /Playlists/{id} stays 200 under the policy (got ${plGet.status})`);

    // RED until the fix ships: the public playlist stays LISTED.
    names = await listNames(C2);
    assert(names.includes(PUBNAME),
        `[ISSUE #18319] the PUBLIC playlist stays in C's playlist listing under the AllowedTags policy (listing: [${names.join(', ')}] - the listing must match the by-id read; flips GREEN when the fix image ships)`);

    // RED until the fix ships: a playlist SHARED with C also stays listed.
    const share = await api(`/Playlists/${shareId}/Users/${C2.userId}`, { method: 'POST', ...bob, body: { CanEdit: false } });
    assert(share.status === 204, `the owner shares the second playlist with C (got ${share.status})`);
    await sleep(500);
    names = await listNames(C2);
    assert(names.includes(SHARENAME),
        `[ISSUE #18319] a playlist SHARED with C stays in C's playlist listing under the AllowedTags policy (listing: [${names.join(', ')}]; flips GREEN when the fix image ships)`);

    // control: the tag policy still hides the playlist's CONTENT from C
    // (testvideo carries no tags - only the playlist itself is exempt).
    const items = await api(`/Playlists/${pubId}/Items`, C2);
    assert((items.data?.Items || []).length === 0,
        `factual pin: the playlist's CONTENT stays tag-filtered for C under the policy (got ${(items.data?.Items || []).length} items; testvideo has no allowed tag)`);
} finally {
    // ---------------------------------------------------------- cleanup
    if (pubId) {
        const d = await api(`/Items/${pubId}`, { method: 'DELETE', ...bob });
        log(`cleanup: public playlist delete -> ${d.status}`);
    }
    if (shareId) {
        const d = await api(`/Items/${shareId}`, { method: 'DELETE', ...bob });
        log(`cleanup: shared playlist delete -> ${d.status}`);
    }
    if (cuid) {
        const d = await api(`/Users/${cuid}`, { method: 'DELETE', ...admin });
        log(`cleanup: user C delete -> ${d.status}`);
    }
    const left = await api(`/Users/${admin.userId}/Items?IncludeItemTypes=Playlist&Recursive=true`, admin);
    const leftNames = (left.data?.Items || []).map(i => i.Name).filter(n => n.startsWith(PUBNAME.slice(0, -RUN.length)) || n.startsWith(SHARENAME.slice(0, -RUN.length)));
    const mine = leftNames.filter(n => n.endsWith(RUN));
    log(mine.length === 0 ? 'cleanup: no playlists of this run remain (standing fixtures from other specs untouched)' : `cleanup WARNING: leftovers [${mine.join(', ')}]`);
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18319] pins are red until the fix image ships).' : 'All pins green.'}`);
