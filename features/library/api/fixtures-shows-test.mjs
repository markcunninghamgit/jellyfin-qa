// STANDING fixture spec (wave-5 prep): the "Fixture Shows" library.
//
// Unlike the throwaway per-spec libraries, this pins a STANDING library
// provisioned once into the dev13 data dir by setup/fixtures-provision.mjs
// (tree under jellyfin-data13/cache/standing-shows = container
// /cache/standing-shows). It is NOT self-cleaning: it asserts the fixture
// is present and correct so future specs can rely on it. If the library is
// missing (fresh data dir), run: node setup/fixtures-provision.mjs
//
// The fixture covers the episode/season shapes past specs kept re-crafting
// ad hoc (W3-12 parser cluster, W4-8 NextUp, W4-12 virtual seasons):
//   - a multi-season series with episodes FLAT in the show folder
//     (virtual Season 1) and two PHYSICAL season folders;
//   - varied episode naming: "SxxEyy", "Show - S02E01 - Title",
//     and the leading "NN - Title" Kodi expression;
//   - per-episode NFOs (name-matched) with plots.
//
// Usage: node features/library/api/fixtures-shows-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'fixtures-shows', body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'fixtures-shows' };

const vfs = (await api('/Library/VirtualFolders', admin)).data || [];
const lib = vfs.find(v => v.Name === 'Fixture Shows');
assert(!!lib, `the standing "Fixture Shows" library exists (if not, run: node setup/fixtures-provision.mjs)`);
assert(vfs.some(v => v.Name === 'Movies'), `the standing Movies library is untouched (still present)`);

const q = async (types, fields = 'Path,Overview') =>
    (await api(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=${types}&Fields=${fields}`, admin)).data?.Items || [];

// ------------------------------------------------------------------ series
const series = (await q('Series', 'Path'))[0];
assert(series?.Name === 'Fixture Show', `the series resolves (got "${series?.Name}")`);

// ----------------------------------------------------------------- seasons
const seasons = (await q('Season', 'Path,IndexNumber,LocationType')).sort((a, b) => a.IndexNumber - b.IndexNumber);
assert(seasons.length === 3, `three seasons resolve (got ${seasons.length})`);
assert(seasons[0].IndexNumber === 1 && seasons[0].LocationType === 'Virtual',
    `Season 1 is VIRTUAL (episodes flat in the show folder; LocationType=${seasons[0].LocationType})`);
assert(seasons[1].IndexNumber === 2 && seasons[1].LocationType === 'FileSystem',
    `Season 2 is a physical season folder (LocationType=${seasons[1].LocationType})`);
assert(seasons[2].IndexNumber === 3 && seasons[2].LocationType === 'FileSystem',
    `Season 3 is a physical season folder (LocationType=${seasons[2].LocationType})`);

// ---------------------------------------------------------------- episodes
const eps = (await q('Episode', 'Path,Overview,ParentIndexNumber,IndexNumber'));
assert(eps.length === 4, `four episodes resolve (got ${eps.length})`);
const byFile = (f) => eps.find(e => (e.Path || '').endsWith(f));
const expect = [
    ['Fixture Show S01E01.mp4', 1, 1, 'fixture episode one plot'],
    ['Fixture Show S01E02.mp4', 1, 2, 'fixture episode two plot'],
    ['Fixture Show - S02E01 - The Return.mp4', 2, 1, 'fixture season two plot'],
    ['03 - A Simple Number.mp4', 3, 3, 'fixture season three plot'],
];
for (const [file, s, e, plot] of expect) {
    const ep = byFile(file);
    assert(!!ep, `episode "${file}" resolves`);
    assert(ep.ParentIndexNumber === s && ep.IndexNumber === e,
        `"${file}" parses as S${s.toString().padStart(2, '0')}E${e.toString().padStart(2, '0')} (got S${ep.ParentIndexNumber}E${ep.IndexNumber})`);
    assert(ep.Overview === plot, `"${file}" reads its NFO plot at scan ("${ep.Overview}")`);
}

log('done. The standing Fixture Shows library is present and correctly parsed.');
