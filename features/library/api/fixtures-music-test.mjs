// STANDING fixture spec (wave-5 prep): the "Fixture Music" library.
//
// PINS a standing library provisioned once into the dev13 data dir by
// setup/fixtures-provision.mjs (tree under jellyfin-data13/cache/
// standing-music = container /cache/standing-music). NOT self-cleaning:
// it asserts the fixture is present so future specs can rely on it.
// If missing: node setup/fixtures-provision.mjs
//
// The fixture covers what music-related upstream issues need:
//   - 2 artists, 2 albums (one per artist), 3 tracks total;
//   - both ID3 (mp3) and Vorbis (flac) tags: title, artist, album,
//     track number, release year - all readable via the API;
//   - folder structure Artist/Album (Year)/NN - Title.ext.
//
// Usage: node features/library/api/fixtures-music-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'fixtures-music', body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'fixtures-music' };

const vfs = (await api('/Library/VirtualFolders', admin)).data || [];
const lib = vfs.find(v => v.Name === 'Fixture Music');
assert(!!lib, `the standing "Fixture Music" library exists (if not, run: node setup/fixtures-provision.mjs)`);
assert(vfs.some(v => v.Name === 'Movies'), `the standing Movies library is untouched (still present)`);

// Scoped to the fixture's own paths: a leftover throwaway library from a
// concurrent agent's crashed spec can leak stray artists into the recursive
// ParentId query (observed: an "Album Artist" from a qa-albnfo3-* leftover).
let items = (await api(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicArtist,MusicAlbum,Audio&Fields=Path,Album,AlbumArtists,Artists,IndexNumber,ProductionYear`, admin)).data?.Items || [];
items = items.filter(i => (i.Path || '').startsWith('/cache/standing-music'));
const of = (t) => items.filter(i => i.Type === t);

// ----------------------------------------------------------------- artists
const artists = of('MusicArtist').map(a => a.Name).sort();
assert(artists.length === 2 && artists[0] === 'Artist A' && artists[1] === 'Artist B',
    `both artists resolve from folder structure (got [${artists.join(', ')}])`);

// ------------------------------------------------------------------ albums
const albums = of('MusicAlbum');
assert(albums.length === 2, `two albums resolve (got ${albums.length})`);
const one = albums.find(a => a.Name === 'Album One');
const two = albums.find(a => a.Name === 'Album Two');
assert(one?.ProductionYear === 2010, `Album One carries its release year (got ${one?.ProductionYear})`);
assert((one?.AlbumArtists || []).some(p => p.Name === 'Artist A') || (one?.Artists || []).some(n => n === 'Artist A'),
    `Album One is attributed to Artist A`);
assert(two?.ProductionYear === 2011, `Album Two carries its release year (got ${two?.ProductionYear})`);

// ------------------------------------------------------------------ tracks
const tracks = of('Audio');
assert(tracks.length === 3, `three audio tracks resolve (got ${tracks.length})`);
const byFile = (f) => tracks.find(t => (t.Path || '').endsWith(f));
const t1 = byFile('01 - First Track.mp3');
assert(!!t1, `the mp3 track resolves`);
assert(t1.Name === 'First Track' && t1.Album === 'Album One' && (t1.Artists || []).includes('Artist A') && t1.IndexNumber === 1,
    `mp3 ID3 tags resolve: title/album/artist/track ("${t1.Name}" / "${t1.Album}" / [${(t1.Artists || []).join(', ')}] / #${t1.IndexNumber})`);
const t2 = byFile('02 - Second Track.flac');
assert(!!t2, `the flac track resolves`);
assert(t2.Name === 'Second Track' && t2.Album === 'Album One' && t2.IndexNumber === 2,
    `flac Vorbis tags resolve: title/album/track ("${t2.Name}" / "${t2.Album}" / #${t2.IndexNumber})`);
const t3 = byFile('01 - Solo Piece.mp3');
assert(t3?.Name === 'Solo Piece' && t3.Album === 'Album Two' && (t3.Artists || []).includes('Artist B'),
    `the Artist B track resolves with its tags ("${t3?.Name}" / "${t3?.Album}")`);

log('done. The standing Fixture Music library is present with parsed tags.');
