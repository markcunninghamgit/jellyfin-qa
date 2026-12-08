// Upstream issue jellyfin#18476: "Locking metadata loses data on
// rescan (NFO + locks)" (W4-11, wave 4) - GREEN REGRESSION GUARD:
// does NOT reproduce on the 13.0 line.
//
// On 12.2, items locked (IsLocked) in an NFO-saving library lost
// their metadata when the library was rescanned. On 13.0 the lock is
// enforced in both directions:
//   - the locked item's edited metadata SURVIVES a full library scan
//     (the scan does not re-import over it), and the LockData flag
//     survives too;
//   - the lock also protects against NFO re-import: hand-editing the
//     NFO file and rescanning does NOT change the locked item.
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, containers
// 7644e716e311 + 18f0b5ac0bfe, 2026-12-08): crafted `<name>.nfo`
// next to a `<name>.mp4` (the reader's name-match convention - same
// as the W4-2 nfo-saver-collision spec; a NFO whose name does NOT
// match the video file is not a reader candidate) is scanned in
// (plot "original lock probe plot"); edit sets
// Overview="edited locked plot" + LockData=true; full library scan
// -> Overview and LockData intact; hand-edit of the NFO + another
// scan -> still intact.
//
// This spec pins that working contract so a regression of the lock
// enforcement in the scan/refresh path for NFO libraries goes red.
//
// Self-cleaning: start-of-run sweep (leftover libraries/folders) + a
// finally block that removes the throwaway library and rescans, and
// asserts the Movies library's options were never touched.
// testvideo is only ever READ (cp source).
//
// Usage: node features/library/api/locked-metadata-rescan-test.mjs [port|url]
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
const LIB = `qa-locknfo-${RUN}`;
const TITLE = `LockNfo ${RUN}`;
const FOLDER = `${TITLE} (2010)`;
const DIR = path.join(CACHE, LIB, FOLDER);
const PLOT1 = 'original lock probe plot';
const PLOT2 = 'edited locked plot';
const PLOT3 = 'hand-edited nfo plot';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `locknfo-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `locknfo-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-locknfo-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-locknfo-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

const nfos = () => (fs.readdirSync(DIR) || []).filter(f => f.endsWith('.nfo'));
const readNfo = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');
const plotsOnDisk = () => nfos().map(f => (readNfo(f).match(/<plot>([^<]*)<\/plot>/) || [])[1] ?? null);

let libId = null;
try {
    // --------------------------- craft movie + <name>.nfo, create the library
    fs.mkdirSync(DIR, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${FOLDER}.mp4`));
    fs.writeFileSync(path.join(DIR, `${FOLDER}.nfo`), `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<movie>\n  <plot>${PLOT1}</plot>\n  <title>${TITLE}</title>\n  <year>2010</year>\n  <lockdata>false</lockdata>\n</movie>\n`);

    const created = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=movies&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
    assert(created.status === 204, `throwaway movies library created (got ${created.status})`);
    for (let i = 0; i < 30 && !libId; i++) {
        await sleep(2000);
        libId = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB)?.ItemId || null;
    }
    assert(!!libId, `the throwaway library is listed`);
    const lib = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB);
    const opts = await api('/Library/VirtualFolders/LibraryOptions', {
        method: 'POST', ...admin,
        body: { Id: lib.ItemId, LibraryOptions: { ...lib.LibraryOptions, SaveLocalMetadata: true } }
    });
    assert(opts.status === 204, `SaveLocalMetadata enabled via the options-update route (got ${opts.status})`);

    // -------------------------------------------------------- scan the movie
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let item = null;
    for (let i = 0; i < 30 && !item; i++) {
        await sleep(2000);
        item = (await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${TITLE}&Fields=Path`, admin)
            .then(x => x.data?.Items || [])).find(x => (x.Path || '').includes(FOLDER)) || null;
    }
    assert(!!item, `the scan resolves the crafted movie`);
    let scanned = null;
    for (let i = 0; i < 20 && !(scanned && scanned.Overview === PLOT1); i++) {
        await sleep(2000);
        scanned = (await api(`/Items/${item.Id}`, admin)).data;
    }
    assert(scanned?.Overview === PLOT1,
        `the crafted <name>.nfo is READ at scan (overview "${scanned?.Overview}", want "${PLOT1}")`);
    assert(scanned.LockData === false, `the item starts unlocked (LockData=${scanned.LockData})`);

    // --------------------------------------------- edit + LOCK the metadata
    const dto = (await api(`/Items/${item.Id}`, admin)).data;
    const upd = await api(`/Items/${item.Id}`, {
        method: 'POST', ...admin,
        body: { ...dto, Overview: PLOT2, LockData: true }
    });
    assert(upd.status === 204, `the edit + lock is accepted (got ${upd.status})`);
    await sleep(1500);
    let now = (await api(`/Items/${item.Id}`, admin)).data;
    assert(now.Overview === PLOT2 && now.LockData === true,
        `the edit + lock round-trips (overview "${now.Overview}", LockData=${now.LockData})`);
    assert(plotsOnDisk().includes(PLOT2),
        `the NFO saver persisted the edited plot (plots on disk: ${JSON.stringify(plotsOnDisk())})`);

    // ------------------------------------- the bug row: full library scan
    await api('/Library/Refresh', { method: 'POST', ...admin });
    for (let i = 0; i < 30; i++) {
        await sleep(2000);
        now = (await api(`/Items/${item.Id}`, admin)).data;
        if (now && now.Overview !== PLOT2) break;
    }
    assert(now.Overview === PLOT2 && now.LockData === true,
        `[REGRESSION #18476] the LOCKED item's metadata survives a full library scan (overview "${now.Overview}", LockData=${now.LockData}; want "${PLOT2}"/true - the 12.2 lock-rescan data loss must not come back)`);

    // ---------------- second row: the lock blocks NFO re-import on rescan
    const nfoFile = nfos()[0];
    assert(!!nfoFile, `an NFO file exists to hand-edit`);
    let txt = readNfo(nfoFile);
    fs.writeFileSync(path.join(DIR, nfoFile), txt.replace(/<plot>[^<]*<\/plot>/, `<plot>${PLOT3}</plot>`));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    await sleep(8000);
    now = (await api(`/Items/${item.Id}`, admin)).data;
    assert(now.Overview === PLOT2,
        `[REGRESSION #18476] the LOCKED item does NOT take a hand-edited NFO on rescan (overview "${now.Overview}"; want "${PLOT2}")`);
    assert(now.LockData === true, `the item stays locked after the second scan (LockData=${now.LockData})`);
} finally {
    // ---------------------------------------------------------- cleanup
    const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    log(`cleanup: library delete -> ${d.status}`);
    fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });

    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    const moviesOpts = vfsEnd.find(v => v.Name === 'Movies')?.LibraryOptions;
    assert(moviesOpts?.SaveLocalMetadata === false,
        `cleanup: the Movies library options were never touched (SaveLocalMetadata still false)`);
    log(`cleanup: libraries now [${vfsEnd.map(v => v.Name).join(', ')}]`);
}

log('done. All pins green - #18476 does not reproduce on the 13.0 line; this spec guards the lock-rescan contract.');
