// Upstream issue jellyfin#18630: "[12.4] Search not showing Albums"
// (W5-6, wave 5) - DOES NOT REPRODUCE on the 13.0 line: GREEN
// REGRESSION GUARD.
//
// On 12.2-12.4 the web search stopped returning MusicAlbums (only
// songs). On 13.0 every probed request shape returns albums:
//   - plain /Items?SearchTerm=... (all types and IncludeItemTypes=
//     MusicAlbum);
//   - the EXACT request jellyfin-web's search page sends (recursive,
//     limit 800/100, the PrimaryImageAspectRatio/CanDelete/
//     MediaSourceCount fields, EnableTotalRecordCount=false,
//     ImageTypeLimit=1, the default and music item-type sets from
//     getItemTypesFromCollectionType);
//   - the same scoped to the music library (ParentId).
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, container
// f701b3bd97fe, line my-build 914e5c1816, 2026-12-08) against the
// STANDING "Fixture Music" library, whose album/artist/track names
// are unique to it ("Album One", "Album Two", "Artist A",
// "First Track") - so a search hit can only come from that library
// and NO fixture content is modified (read-only queries; this spec
// has no cleanup phase by design).
//
// Usage: node features/music/api/search-albums-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'searchalbums-a', body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'searchalbums-a' };

const vfs = (await api('/Library/VirtualFolders', admin)).data || [];
const music = vfs.find(v => v.Name === 'Fixture Music');
assert(!!music, `the standing "Fixture Music" library exists (if not, run: node setup/fixtures-provision.mjs)`);

const search = async (term, extra) => {
    const res = await api(`/Items?userId=${admin.userId}&Recursive=true&SearchTerm=${encodeURIComponent(term)}${extra || ''}`, admin);
    return (res.data?.Items || []).map(i => `${i.Type}:${i.Name}`);
};

// ------------------------------------------- plain search shapes (green)
assert(JSON.stringify(await search('Album One')) === JSON.stringify(['MusicAlbum:Album One']),
    `[REGRESSION #18630] a plain all-types search for an album name returns the MusicAlbum ("Album One")`);

assert((await search('Album')).filter(x => x.startsWith('MusicAlbum:')).length === 2,
    `[REGRESSION #18630] searching a generic term finds BOTH albums ([${(await search('Album')).join(', ')}])`);

assert(JSON.stringify(await search('Album One', '&IncludeItemTypes=MusicAlbum')) === JSON.stringify(['MusicAlbum:Album One']),
    `[REGRESSION #18630] an IncludeItemTypes=MusicAlbum search returns the album`);

// ------------------- the exact request the web search page sends (green)
const webTypesDefault = 'Movie,Series,Episode,Playlist,MusicAlbum,Audio,TvChannel,PhotoAlbum,Photo,AudioBook,Book,BoxSet';
const webTypesMusic = 'Playlist,MusicAlbum,Audio';
const webSearch = async (term, types, parentId) =>
    (await api(`/Items?userId=${admin.userId}&Recursive=true&Limit=800&Fields=PrimaryImageAspectRatio,CanDelete,MediaSourceCount&EnableTotalRecordCount=false&ImageTypeLimit=1&SearchTerm=${encodeURIComponent(term)}&IncludeItemTypes=${types}${parentId ? `&ParentId=${parentId}` : ''}`, admin))
        .data?.Items || [];

assert((await webSearch('Album One', webTypesDefault)).some(i => i.Type === 'MusicAlbum' && i.Name === 'Album One'),
    `[REGRESSION #18630] the web search request (default item-type set) returns the album`);

assert((await webSearch('Album One', webTypesMusic)).some(i => i.Type === 'MusicAlbum' && i.Name === 'Album One'),
    `[REGRESSION #18630] the web search request (music item-type set) returns the album`);

assert((await webSearch('Album', webTypesMusic, music.ItemId)).filter(i => i.Type === 'MusicAlbum').length === 2,
    `[REGRESSION #18630] the web search request scoped to the music library returns both albums`);

// --------------------------------------------------- non-album controls
assert((await search('First Track')).some(x => x === 'Audio:First Track'),
    `control: track search still returns the song`);
assert((await search('Artist A')).some(x => x === 'MusicArtist:Artist A'),
    `control: artist search still returns the artist`);

log('done. All pins green - #18630 does not reproduce on the 13.0 line; album search works in every probed request shape.');
