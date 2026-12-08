// Upstream issue jellyfin#18750: "Jellyfin does not use .nfo metadata
// properly when {edition-*} filename convention is used" (W5-7, wave
// 5) - REPRODUCED on the 13.0 line, RED pins on the POST-FIX
// contract (they FAIL on the current image and flip GREEN when the
// fix image ships).
//
// The report body is images-only; the repro is self-derived from the
// title + the documented edition convention. On 13.0 (probed
// 2026-12-08, container f701b3bd97fe, line my-build 914e5c1816):
//   - GOOD (green): a single "Movie {edition-X}.mkv" with a matched
//     NFO reads its NFO metadata; two "Movie (YYYY) - {edition-X}.mkv"
//     files in one folder GROUP as alternate versions of one movie,
//     and each edition's matched NFO is read for the item that
//     becomes primary.
//   - BROKEN (red): the "{edition-<name>}" token was never
//     recognized - item names carry the raw token ("Var Movie
//     {edition-Extended Cut}") and the version labels carved by
//     BaseItem.GetMediaSourceName leak the delimiters
//     ("Theatrical}" instead of "Theatrical").
//
// NOTE: the files must carry the folder-name prefix (incl. year) for
// version grouping eligibility ("Var Movie (2011) - {edition-X}.mkv"
// inside "Var Movie (2011)/"); a file without it resolves as its own
// movie.
//
// Fix: branch issue-18750-edition-nfo @ 1d79856b39 (off
// upstream/master b872d73030, worktree wt-issue-18750):
// NamingOptions.CleanStrings strips the token from names, and
// BaseItem.GetMediaSourceName labels a token-carrying source with the
// token's value. Unit tests: Jellyfin.Naming.Tests 710 pass incl. 6
// edition cases.
//
// [ISSUE #18750] red pins asserted the POST-FIX contract: clean version
// labels and clean titles. FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@e3b20bd175 (fix 1d79856b39 merged):
// the edition variants' labels are the token values
// ["Extended","Theatrical"] with no delimiters, and token-carrying
// files get clean filename-derived titles ("Ed Two"). Verified green
// x2.
//
// Environment note: the container has internet access, so the library
// is created WITHOUT scanning and its Movie metadata fetchers are
// restricted to Nfo (POST /Library/VirtualFolders/LibraryOptions)
// BEFORE the first scan - otherwise online providers stomp the
// filename-derived titles of the NFO-less edition files (observed
// live: "Ed Two" fuzzy-matched TMDb's "Casey the Co-Ed 2").
//
// Self-cleaning: start-of-run sweep + a finally block removing the
// throwaway library. All lookups are scoped to the throwaway library
// path (never the standing fixtures). testvideo is only READ.
//
// Usage: node features/library/api/edition-nfo-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CACHE = path.join(REPO, 'jellyfin-data13', 'cache'); // container /cache
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media (Movies - never touched)
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const LIB = `qa-ednfo-${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `ednfo-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `ednfo-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-ednfo-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-ednfo-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

const q = async (url) => (await api(url, admin)).data;
const nfo = (title, plot, year) => `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<movie>\n  <title>${title}</title>\n  <plot>${plot}</plot>\n  <year>${year}</year>\n</movie>\n`;

let created = false;
try {
    // movie A: single NON-DASHED edition file + matched NFO (title-junk case)
    const dirA = path.join(CACHE, LIB, 'Ed Movie (2010)');
    fs.mkdirSync(dirA, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dirA, 'Ed Movie {edition-Extended Cut}.mp4'));
    fs.writeFileSync(path.join(dirA, 'Ed Movie {edition-Extended Cut}.nfo'), nfo('Ed Movie', 'edition nfo plot for Ed Movie', 2010));
    created = true;

    // movie B: two DASHED edition variants (the documented convention) + per-edition NFOs
    const dirB = path.join(CACHE, LIB, 'Var Movie (2011)');
    fs.mkdirSync(dirB, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dirB, 'Var Movie (2011) - {edition-Theatrical}.mp4'));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dirB, 'Var Movie (2011) - {edition-Extended}.mp4'));
    fs.writeFileSync(path.join(dirB, 'Var Movie (2011) - {edition-Theatrical}.nfo'), nfo('Var Movie', 'theatrical edition nfo plot', 2011));
    fs.writeFileSync(path.join(dirB, 'Var Movie (2011) - {edition-Extended}.nfo'), nfo('Var Movie', 'extended edition nfo plot', 2011));

    // movie D: MIXED folder - two edition files without the folder-name prefix (no
    // version grouping eligibility, so each gets a filename-derived title)
    const dirD = path.join(CACHE, LIB, 'Ed Two (2013)');
    fs.mkdirSync(dirD, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dirD, 'Ed Two {edition-A}.mp4'));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dirD, 'Ed Two {edition-B}.mp4'));

    // movie C: control - plain file + matched NFO
    const dirC = path.join(CACHE, LIB, 'Plain Movie (2012)');
    fs.mkdirSync(dirC, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dirC, 'Plain Movie.mp4'));
    fs.writeFileSync(path.join(dirC, 'Plain Movie.nfo'), nfo('Plain Movie', 'plain nfo plot', 2012));

    // Create WITHOUT scanning first: the container has internet access, and an
    // unrestricted first scan lets online providers (TMDb) stomp the
    // filename-derived titles of the NFO-less edition files with arbitrary
    // search hits (observed live: "Ed Two" fuzzy-matched "Casey the Co-Ed 2").
    // Restrict the library's Movie metadata fetchers to Nfo BEFORE the scan,
    // so the token-carrying files keep their filename-derived (token-stripped)
    // names deterministically.
    const r = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=movies&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=false`, { method: 'POST', ...admin });
    assert(r.status === 204, `throwaway movies library created (got ${r.status})`);
    let lib = null;
    for (let i = 0; i < 30 && !lib; i++) {
        await sleep(2000);
        lib = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB) || null;
    }
    assert(!!lib, `the throwaway library is listed`);
    const optRes = await api(`/Library/VirtualFolders/LibraryOptions`, {
        method: 'POST', ...admin,
        body: { Id: lib.ItemId, LibraryOptions: { EnableRealTimeMonitor: false, TypeOptions: [{ Type: 'Movie', MetadataFetchers: ['Nfo'], ImageFetchers: [] }] } }
    });
    assert(optRes.status === 204, `movie metadata fetchers restricted to Nfo (got ${optRes.status})`);
    await api('/Library/Refresh', { method: 'POST', ...admin });

    let movies = [];
    for (let t = 0; t < 24 && movies.length < 3; t++) {
        await sleep(5000);
        movies = ((await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=Movie&Fields=Path,Overview,MediaSources`)).Items || [])
            .filter(m => (m.Path || '').startsWith(`/cache/${LIB}/`));
    }
    const inFolder = (f) => movies.filter(m => (m.Path || '').includes(`/${f}/`));
    assert(inFolder('Ed Movie (2010)').length === 1, `movie A (Ed Movie) scans in (got ${inFolder('Ed Movie (2010)').length} item(s))`);
    assert(inFolder('Var Movie (2011)').length === 1, `control: the two edition variants GROUP as versions of ONE movie (got ${inFolder('Var Movie (2011)').length} item(s))`);
    assert(inFolder('Plain Movie (2012)').length === 1, `movie C (Plain Movie control) scans in`);

    // ---------------- row 1 (THE BUG): clean version labels (post-fix contract)
    const varMovie = inFolder('Var Movie (2011)')[0];
    const sourceNames = (varMovie.MediaSources || []).map(s => s.Name).sort();
    assert(JSON.stringify(sourceNames) === JSON.stringify(['Extended', 'Theatrical']),
        `[ISSUE #18750] the edition variants' version labels are the token values (want ["Extended","Theatrical"], got ${JSON.stringify(sourceNames)} - the current image leaks the delimiters, e.g. "Theatrical}"); flips GREEN when the fix image ships`);

    // ------------- row 2 (THE BUG): clean titles for token-carrying files
    const edTwos = inFolder('Ed Two (2013)');
    assert(edTwos.length === 2, `movie D's two ungrouped edition files scan in as items (got ${edTwos.length})`);
    assert(edTwos.every(m => m.Name === 'Ed Two'),
        `[ISSUE #18750] a token-carrying file's TITLE has no edition token (want "Ed Two" x2, got [${edTwos.map(m => m.Name).join(', ')}] - the current image keeps the raw "{edition-...}" in filename-derived titles); flips GREEN when the fix image ships`);
    const edMovie = inFolder('Ed Movie (2010)')[0];

    // ---------------------------- rows 3-5: the NFO/metadata behavior (green)
    assert(edMovie.Overview === 'edition nfo plot for Ed Movie',
        `[REGRESSION #18750] the single edition file's matched NFO is read at scan ("${edMovie.Overview}")`);
    assert(typeof varMovie.Overview === 'string' && varMovie.Overview.includes('edition nfo plot'),
        `[REGRESSION #18750] the grouped edition movie reads its (primary) NFO plot ("${varMovie.Overview}")`);
    assert(inFolder('Plain Movie (2012)')[0].Overview === 'plain nfo plot',
        `control: the plain movie + matched NFO reads its plot (naming rules unaffected)`);
} finally {
    // ---------------------------------------------------------- cleanup
    if (created || ((await q('/Library/VirtualFolders') || []).some(v => v.Name === LIB))) {
        const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`cleanup: library delete -> ${d.status}`);
    }
    fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    assert(vfsEnd.some(v => v.Name === 'Movies'), `cleanup: the standing Movies library is untouched`);
    log(`cleanup: libraries now [${vfsEnd.map(v => v.Name).join(', ')}]`);
}

log('done. [ISSUE #18750] red pins assert the post-fix contract (fail on the current image); grouping/NFO controls green - fix branch issue-18750-edition-nfo flips them.');
