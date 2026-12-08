// Upstream issue jellyfin#18712: "Sorting albums by Album Artist
// ignores the artist's SortName" (W5-2, wave 5) - REPRODUCED on the
// 13.0 line; FLIPPED GREEN 2026-12-08 on the dev13 image built from
// server my-build@914e5c1816 (fix 29638dd0e7 merged): AlbumArtist
// sorting honors the album artist's SortName (Artist B's album first),
// falling back to the raw name when no artist item exists. Verified
// green x2. Note: the original red-pin condition was inverted (it
// asserted the baseline order while its message stated the fixed
// want); corrected to the fixed contract at flip time. The artist and
// album queries are path-scoped to the fixture library because a
// leftover library from a concurrent agent's crashed spec can leak
// stray artists into the recursive ParentId query.
//
//
// Album views sorted by Album Artist order albums by the raw artist
// STRING (ItemValue CleanValue = diacritics + lowercase only), not by
// the artist item's SortName - so "The Beatles" sorts under T, and a
// ForcedSortName set on the artist has no effect on album ordering.
// Root cause: OrderMapper maps ItemSortBy.AlbumArtist straight to the
// album's AlbumArtist ItemValue CleanValue; the artist item's
// SortName (which honors ForcedSortName and strips sort words like
// "the") is never consulted.
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, container
// 13eedc0cb2d4, 2026-12-08) against the STANDING "Fixture Music"
// library (setup/fixtures-provision.mjs): with Artist B's
// ForcedSortName set to "000 Artist B" (verified: the artist items
// query SortBy=SortName puts Artist B first), the albums sorted by
// AlbumArtist STILL come out [Album One <Artist A>, Album Two
// <Artist B>] - the SortName is ignored. Note: the item-update route
// maps the DTO field ForcedSortName (SortName is recomputed and
// ignores a direct value).
//
// Fix: branch issue-18712-album-sortname @ 29638dd0e7 (off
// upstream/master b872d73030, worktree wt-issue-18712): OrderMapper
// sorts AlbumArtist by the matching MusicArtist item's SortName
// (CleanName join, the same pattern the ByName queries use), falling
// back to the raw value when no artist item exists. Unit tests:
// BaseItemRepositoryAlbumArtistOrderingTests x3.
//
// This spec edits the standing fixture's Artist B ForcedSortName and
// RESTORES it in the finally block (self-restoring, not
// self-cleaning: the standing library persists). It never writes to
// the fixture FILES or the Movies library.
//
// Usage: node features/music/api/album-sortname-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'albumsort-a', body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'albumsort-a' };
const q = async (url) => (await api(url, admin)).data;

const vfs = (await q('/Library/VirtualFolders')) || [];
const lib = vfs.find(v => v.Name === 'Fixture Music');
assert(!!lib, `the standing "Fixture Music" library exists (if not, run: node setup/fixtures-provision.mjs)`);

// Scoped to the fixture's own paths: a leftover throwaway library from a
// concurrent agent's crashed spec can leak stray artists into the
// recursive ParentId query (observed: an "Album Artist" from qa-albnfo3-*).
const albumOrder = async () =>
    ((await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicAlbum&SortBy=AlbumArtist&Fields=AlbumArtists,Path`)).Items || [])
        .filter(al => (al.Path || '').startsWith('/cache/standing-music'))
        .map(al => `${al.Name} <${(al.AlbumArtists || [])[0]?.Name || al.Name}>`);
const artistOrder = async (sortBy) =>
    ((await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicArtist&SortBy=${sortBy}&Fields=SortName,Path`)).Items || [])
        .filter(x => (x.Path || '').startsWith('/cache/standing-music'))
        .map(x => x.Name);

// ------------------------------------------------------ baseline (no edit)
assert(JSON.stringify(await albumOrder()) === JSON.stringify(['Album One <Artist A>', 'Album Two <Artist B>']),
    `baseline: albums sort by the raw artist name ([${(await albumOrder()).join(', ')}])`);

let restored = false;
try {
    // ------------------------ give Artist B a SortName that orders it FIRST
    const artists = (await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicArtist&Fields=SortName`)).Items || [];
    const b = artists.find(x => x.Name === 'Artist B');
    assert(!!b, `Artist B resolves in the fixture library`);
    const before = (await q(`/Items/${b.Id}`));

    const upd = await api(`/Items/${b.Id}`, { method: 'POST', ...admin, body: { ...before, ForcedSortName: '000 Artist B' } });
    assert(upd.status === 204, `the ForcedSortName edit is accepted (got ${upd.status})`);
    await sleep(1500);

    const sortedArtists = await artistOrder('SortName');
    assert(JSON.stringify(sortedArtists) === JSON.stringify(['Artist B', 'Artist A']),
        `control: the artist items query honors SortName (${sortedArtists.join(', ')}) - the edit took effect`);

    // ------------------------------------------- THE BUG ROW
    const order = await albumOrder();
    assert(JSON.stringify(order) === JSON.stringify(['Album Two <Artist B>', 'Album One <Artist A>']),
        `[ISSUE #18712] AlbumArtist sorting must honor the artist's SortName: with Artist B's SortName ordering it first, the albums must come out [Album Two <Artist B>, Album One <Artist A>] (got [${order.join(', ')}]); flips GREEN when the fix image ships`);
} finally {
    // -------------------------------------------------------- restore
    const artists = (await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicArtist`)).Items || [];
    const b = artists.find(x => x.Name === 'Artist B');
    if (b) {
        const dto = (await q(`/Items/${b.Id}`));
        const restore = await api(`/Items/${b.Id}`, { method: 'POST', ...admin, body: { ...dto, ForcedSortName: null } });
        log(`restore ForcedSortName -> ${restore.status}`);
        await sleep(1000);
        const after = (await q(`/Items/${b.Id}`));
        assert(!after.ForcedSortName, `cleanup: Artist B's ForcedSortName is restored (got ${JSON.stringify(after.ForcedSortName)})`);
    }
    assert(JSON.stringify(await albumOrder()) === JSON.stringify(['Album One <Artist A>', 'Album Two <Artist B>']),
        `cleanup: the album order is back to the raw-name baseline`);
    restored = true;
}

log('done. [ISSUE #18712] red pin stands on the current image; fixture restored - fix branch issue-18712-album-sortname flips it.');
