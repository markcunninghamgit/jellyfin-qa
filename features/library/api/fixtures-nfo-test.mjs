// STANDING fixture spec (wave-5 prep): the "Fixture NFO" library.
//
// PINS a standing library provisioned once into the dev13 data dir by
// setup/fixtures-provision.mjs (tree under jellyfin-data13/cache/
// standing-nfo = container /cache/standing-nfo). NOT self-cleaning:
// it asserts the fixture is present so future specs can rely on it.
// If missing: node setup/fixtures-provision.mjs
//
// The fixture covers what metadata-saver/reader upstream issues need:
// a movie with a RICH crafted NFO (name-matched "Nfo Fixture.nfo" -
// a NFO whose name does not match the video file is not a reader
// candidate, see the W4-11 spec note) carrying plot, outline, tagline,
// genres, studio, country, tag, ratings, mpaa, director and two
// actors with roles - all provider-independent (nothing here needs a
// metadata provider or network).
//
// Usage: node features/library/api/fixtures-nfo-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'fixtures-nfo', body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'fixtures-nfo' };

const vfs = (await api('/Library/VirtualFolders', admin)).data || [];
const lib = vfs.find(v => v.Name === 'Fixture NFO');
assert(!!lib, `the standing "Fixture NFO" library exists (if not, run: node setup/fixtures-provision.mjs)`);
assert(vfs.some(v => v.Name === 'Movies'), `the standing Movies library is untouched (still present)`);

const movies = (await api(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=Movie&Fields=Path,Overview,Genres,Studios,Taglines,Countries,Tags,People,CommunityRating,OfficialRating,ProductionYear`, admin)).data?.Items || [];
assert(movies.length === 1, `exactly one movie resolves (got ${movies.length})`);
const m = movies[0];
assert(m.Name === 'Nfo Fixture', `the movie resolves by its NFO title ("${m.Name}")`);

assert(m.Overview === 'Fixture movie plot with provider-independent metadata.', `plot read from the NFO`);
assert((m.Taglines || [])[0] === 'A fixture tagline', `tagline read from the NFO ("${(m.Taglines || [])[0]}")`);
assert((m.Genres || []).length === 2 && m.Genres.includes('Fixture Genre One') && m.Genres.includes('Fixture Genre Two'),
    `both genres read from the NFO ([${(m.Genres || []).join(', ')}])`);
assert((m.Studios || []).some(s => s.Name === 'Fixture Studio'), `studio read from the NFO`);
assert((m.Tags || []).includes('fixturetag'), `tag read from the NFO`);
assert(m.CommunityRating === 7.5, `rating read from the NFO (got ${m.CommunityRating})`);
assert(m.OfficialRating === 'PG', `mpaa read from the NFO ("${m.OfficialRating}")`);
assert(m.ProductionYear === 2009, `year read from the NFO (got ${m.ProductionYear})`);

const people = m.People || [];
assert(people.some(p => p.Name === 'Fixture Actor One' && p.Role === 'Lead' && p.Type === 'Actor'),
    `actor one with role read from the NFO`);
assert(people.some(p => p.Name === 'Fixture Actor Two' && p.Role === 'Support' && p.Type === 'Actor'),
    `actor two with role read from the NFO`);
assert(people.some(p => p.Name === 'Fixture Director' && p.Type === 'Director'),
    `director read from the NFO`);

log('done. The standing Fixture NFO library carries provider-independent rich metadata.');
