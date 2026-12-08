// Upstream issue jellyfin#18651: "Jellyfin saves changes into a new
// movie.nfo file when <movie-name>.nfo already exists" (W4-2, wave 4).
//
// With the NFO saver enabled (SaveLocalMetadata), editing a movie whose
// folder already contains a valid `<movie-name>.nfo` writes a SECOND
// `movie.nfo` beside it, leaving two conflicting NFO files. Root cause:
// MovieNfoSaver.GetLocalSavePath takes GetMovieSavePaths().First() -
// for a folder-per-movie that is ALWAYS "movie.nfo" - without checking
// whether one of the other save-path candidates (the
// Path.ChangeExtension(item.Path, ".nfo") form) already exists on disk.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, 13.0.0, probed
// 2026-12-08 with a throwaway movies library under the /cache mount,
// NFO saver enabled via the options-update route): a crafted
// `<name>.nfo` is read correctly at scan (the item's overview equals
// the NFO's plot), a POST /Items/{id} edit returns 204 - and the
// folder then contains BOTH files: the original `<name>.nfo`
// untouched ("original probe plot") and a NEW movie.nfo with the
// edited plot.
//
// THE CONTRACT pinned here ([ISSUE #18651]) FLIPPED GREEN 2026-12-08 on
// the dev13 image built from server my-build@e07ec71fbd (fix
// 2125995225): the edit lands in the EXISTING `<name>.nfo` (updated
// plot) and NO movie.nfo appears beside it. Verified green x3
// consecutive (one setup scan-timing flake on the first post-swap
// run, clean on every rerun). GREEN pins: the crafted NFO is
// read at scan (local reader), the options update round-trips, the
// edit returns 204, a SECOND edit round-trips through the NFO
// (the updated NFO is re-read after a rescan - the saver and reader
// agree on one file), and cleanup restores everything.
//
// Fix: branch issue-18651-nfo-saver-collision @ 2125995225 -
// MovieNfoSaver.GetLocalSavePath prefers the first save-path
// candidate that already exists on disk (falling back to movie.nfo
// for fresh items).
//
// Setup: throwaway movies library under /cache (the Movies library
// and its options are NEVER touched). Self-cleaning: start-of-run
// sweep + finally-block library removal. testvideo is only ever READ.
//
// Usage: node features/library/api/nfo-saver-collision-test.mjs [port|url]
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
const STAGE = path.join(CACHE, `nfoqa-${RUN}`);
const LIB = `qa-nfo-${RUN}`;
const TITLE = `NfoColl ${RUN}`;
const FOLDER = `${TITLE} (2010)`;
const DIR = path.join(STAGE, FOLDER);
const PLOT1 = 'original probe plot';
const PLOT2 = 'edited probe plot';
const PLOT3 = 'second edited plot';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `nfoqa-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `nfoqa-${RUN}` };

// --------------------------------------------------- sweep crashed-run state
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-nfo-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('nfoqa-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

// ------------------------------------------------------------ craft the NFO
fs.mkdirSync(DIR, { recursive: true });
fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${FOLDER}.mp4`));
fs.writeFileSync(path.join(DIR, `${FOLDER}.nfo`),
`<?xml version="1.0" encoding="utf-8"?>
<movie>
  <title>${TITLE}</title>
  <plot>${PLOT1}</plot>
  <year>2010</year>
</movie>`);

// ------------------------------------------ create library + enable the saver
let r = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=movies&paths=${encodeURIComponent(`/cache/nfoqa-${RUN}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
assert(r.status === 204, `throwaway movies library created (got ${r.status})`);
let lib = null;
for (let i = 0; i < 15 && !lib; i++) { await sleep(2000); lib = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB); }
assert(!!lib, 'the throwaway library is listed');
const upd = await api('/Library/VirtualFolders/LibraryOptions', {
    method: 'POST', ...admin,
    body: { Id: lib.ItemId, LibraryOptions: { ...lib.LibraryOptions, SaveLocalMetadata: true } }
});
assert(upd.status === 204, `NFO saver enabled via the options-update route (got ${upd.status})`);
const lib2 = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB);
assert(lib2?.LibraryOptions?.SaveLocalMetadata === true, 'SaveLocalMetadata round-trips (the saver is active)');

// ------------------------------------------------------------ scan + verify
let item = null;
for (let i = 0; i < 30 && !item; i++) {
    await sleep(2000);
    const res = await api(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=Movie&Fields=Path,Overview`, admin);
    item = (res.data?.Items || []).find(x => (x.Path || '').includes(TITLE));
}
assert(!!item, 'the crafted movie scans into the throwaway library');
assert(item.Overview === PLOT1,
    `the crafted <name>.nfo is READ at scan (overview "${item.Overview}", want "${PLOT1}" - the local NFO reader works)`);

try {
    // --------------------------------------------- the edit that triggers the saver
    const dto = await api(`/Items/${item.Id}`, admin);
    const edit = await api(`/Items/${item.Id}`, { method: 'POST', ...admin, body: { ...dto.data, Overview: PLOT2 } });
    assert(edit.status === 204, `the item edit is accepted (got ${edit.status})`);
    await sleep(500);

    const files = fs.readdirSync(DIR);
    const nameNfo = fs.readFileSync(path.join(DIR, `${FOLDER}.nfo`), 'utf8');
    const movieNfoExists = files.includes('movie.nfo');

    // THE CONTRACT: the edit lands in the existing <name>.nfo; no movie.nfo appears.
    assert(!movieNfoExists,
        `[ISSUE #18651] NO movie.nfo is created beside the existing <name>.nfo (folder: [${files.join(', ')}] - pre-fix the saver writes a second movie.nfo, leaving two conflicting NFO files; flips GREEN when the fix image ships)`);
    assert(nameNfo.includes(PLOT2),
        `[ISSUE #18651] the EXISTING <name>.nfo carries the edited metadata (still "${PLOT1}" - the saver must update the file the reader uses; flips GREEN when the fix image ships)`);
    assert(!nameNfo.includes(PLOT1),
        `[ISSUE #18651] the <name>.nfo reflects the CURRENT metadata (still contains the pre-edit plot; got: ${nameNfo.replace(/\n/g, ' ').slice(0, 120)}; flips GREEN when the fix image ships)`);

    // ------------------------------- saver/reader agreement: rescan + re-read
    await api('/Library/Refresh', { method: 'POST', ...admin });
    for (let i = 0; i < 25; i++) {
        await sleep(2000);
        const res = await api(`/Items/${item.Id}`, admin);
        if (res.data?.Overview === PLOT2) break;
    }
    assert((await api(`/Items/${item.Id}`, admin)).data?.Overview === PLOT2,
        'after a rescan the item still reads the edited plot (the single NFO stays authoritative - no flip-flop between the two files)');

    // a SECOND edit round-trips through the same file
    const dto2 = await api(`/Items/${item.Id}`, admin);
    await api(`/Items/${item.Id}`, { method: 'POST', ...admin, body: { ...dto2.data, Overview: PLOT3 } });
    await sleep(500);
    const files2 = fs.readdirSync(DIR);
    const nameNfo2 = fs.readFileSync(path.join(DIR, `${FOLDER}.nfo`), 'utf8');
    assert(!files2.includes('movie.nfo') && nameNfo2.includes(PLOT3),
        `[ISSUE #18651] a second edit also lands in the <name>.nfo (movie.nfo present: ${files2.includes('movie.nfo')}, <name>.nfo has "${PLOT3}": ${nameNfo2.includes(PLOT3)}) - flips GREEN when the fix image ships`);
} finally {
    // ------------------------------------------------------------- cleanup
    await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    fs.rmSync(STAGE, { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });

    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    assert(vfsEnd.every(v => v.Name !== LIB),
        'cleanup: the throwaway virtual folder is removed (only the Movies library remains)');
    const moviesOpts = vfsEnd.find(v => v.Name === 'Movies')?.LibraryOptions;
    assert(moviesOpts?.SaveLocalMetadata === false,
        'cleanup: the Movies library options were never touched (SaveLocalMetadata still false)');
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18651] pins are red until the fix image ships).' : 'All pins green.'}`);
