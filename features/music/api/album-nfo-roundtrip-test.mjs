// Upstream issue jellyfin#18622: "album.nfo content is overwritten
// on import" (W5-4, wave 5) - DOES NOT REPRODUCE on the 13.0 line:
// GREEN REGRESSION GUARD on the import/scan flows.
//
// On 12.x, with the NFO writer (SaveLocalMetadata) enabled for a
// music library, Jellyfin wrote album.nfo at import and then
// OVERWROTE hand-edits to that file on later imports, losing manual
// metadata for albums whose files/tags cannot be changed. On 13.0
// (probed 2026-12-08, container 8d9885461089) the reported flow is
// fixed:
//   - a fresh import of an album folder with a PRE-CRAFTED album.nfo
//     reads its <plot> into the album and keeps the file;
//   - a hand-edit to the saver-written album.nfo survives a plain
//     library rescan AND the import of NEW TRACKS into the album;
//   - a Default item metadata refresh READS the hand-edited file
//     (the NFO provider is an IHasItemChangeMonitor: the changed
//     file date triggers the re-read), so the manual workflow for
//     untaggable albums works: hand-edit -> refresh;
//   - once the plot is in the item, a subsequent metadata save
//     keeps it in both the item and the file.
//
// NOT pinned (documented actual behavior, NOT the reported bug):
//   - a "replace all metadata" refresh skips local re-import by
//     design (MetadataService's isSavingMetadata+ReplaceAll guard)
//     and rewrites album.nfo from item state - out-of-band edits
//     not yet read are lost, same as for movie/episode NFOs;
//   - an API metadata edit before the file change is read likewise
//     rewrites the file from item state (standard SaveLocalMetadata
//     semantics: the item is the source of truth for saves).
//
// Probe notes baked into the flow:
//   - the album NFO saver runs on item metadata SAVES - a first scan
//     may not write album.nfo until the album's metadata is saved
//     (an item refresh nudges it deterministically);
//   - the saver-written file is owned by the container user, so the
//     hand-edit goes through sudo tee;
//   - a plain /Library/Refresh does NOT re-read the album.nfo into
//     an unchanged album - the guard pins that the FILE survives it,
//     and that a Default item refresh DOES read it.
//
// Self-cleaning: start-of-run sweep + a finally block removing the
// throwaway library. The standing fixture libraries are only READ.
//
// Usage: node features/music/api/album-nfo-roundtrip-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const LIB = `qa-albnfo-${RUN}`;
const PLOT_A = 'hand-edited album plot';
const PLOT_B = 'pre-crafted album plot';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `albnfo-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `albnfo-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-albnfo-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-albnfo-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

const q = async (url) => (await api(url, admin)).data;
const mkTrack = (dir, n, album) => {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `sine=frequency=${440 + n * 20}:duration=5`,
        '-metadata', `title=Track ${n}`, '-metadata', 'artist=Album Artist',
        '-metadata', `album=${album}`, '-metadata', `track=${n}`, '-metadata', 'date=2010',
        '-t', '5', '-c:a', 'libmp3lame', '-b:a', '96k', path.join(dir, `0${n} - Track ${n}.mp3`)]);
};

let created = false;
try {
    // --------------------------- album A: imported first, edited afterwards
    const dirA = path.join(CACHE, LIB, 'Album Artist', 'Guard Album (2010)');
    fs.mkdirSync(dirA, { recursive: true });
    mkTrack(dirA, 1, 'Guard Album');
    created = true;

    const r = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=music&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=false`, { method: 'POST', ...admin });
    assert(r.status === 204, `throwaway music library created (got ${r.status})`);
    let lib = null;
    for (let i = 0; i < 30 && !lib; i++) {
        await sleep(2000);
        lib = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB) || null;
    }
    assert(!!lib, `the throwaway library is listed`);
    const upd = await api('/Library/VirtualFolders/LibraryOptions', {
        method: 'POST', ...admin,
        body: { Id: lib.ItemId, LibraryOptions: { ...lib.LibraryOptions, SaveLocalMetadata: true } }
    });
    assert(upd.status === 204, `the NFO saver enabled via the options-update route (got ${upd.status})`);
    await api('/Library/Refresh', { method: 'POST', ...admin });

    let albumA = null;
    for (let t = 0; t < 24 && !albumA; t++) {
        await sleep(5000);
        albumA = ((await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicAlbum&Fields=Path,Overview`)).Items || []).find(x => x.Name === 'Guard Album') || null;
    }
    assert(!!albumA, `album A (Guard Album) scans in`);

    const nfoA = path.join(dirA, 'album.nfo');
    if (!fs.existsSync(nfoA)) {
        // the saver runs on metadata saves - nudge one
        await api(`/Items/${albumA.Id}/Refresh?MetadataRefreshMode=Default&ImageRefreshMode=Default`, { method: 'POST', ...admin });
    }
    let saverWrote = false;
    for (let t = 0; t < 12 && !saverWrote; t++) {
        await sleep(5000);
        saverWrote = fs.existsSync(nfoA);
    }
    assert(saverWrote, `the NFO saver writes album.nfo for the imported album`);

    // hand-edit the saver-written file (root-owned; write via sudo)
    let txt = fs.readFileSync(nfoA, 'utf8');
    txt = txt.includes('<plot>')
        ? txt.replace(/<plot>[^<]*<\/plot>/, `<plot>${PLOT_A}</plot>`)
        : txt.replace(/<\/album>/, `  <plot>${PLOT_A}</plot>\n</album>`);
    execFileSync('sudo', ['tee', nfoA], { input: txt, stdio: ['pipe', 'ignore', 'inherit'] });
    assert(fs.readFileSync(nfoA, 'utf8').includes(PLOT_A), `the hand-edit lands in album.nfo`);

    // ------------- row 1: a plain rescan must NOT overwrite the file
    await api('/Library/Refresh', { method: 'POST', ...admin });
    await sleep(15000);
    assert(fs.readFileSync(nfoA, 'utf8').includes(PLOT_A),
        `[REGRESSION #18622] the hand-edited album.nfo survives a plain library rescan (the 12.x import overwrote it)`);

    // -------- row 2: importing NEW TRACKS must not overwrite it
    mkTrack(dirA, 2, 'Guard Album');
    await api('/Library/Refresh', { method: 'POST', ...admin });
    await sleep(10000);
    assert(fs.readFileSync(nfoA, 'utf8').includes(PLOT_A),
        `[REGRESSION #18622] the hand-edited album.nfo survives importing new tracks into the album`);

    // --------- row 3: a Default item refresh READS the hand-edit
    await api(`/Items/${albumA.Id}/Refresh?MetadataRefreshMode=Default&ImageRefreshMode=Default`, { method: 'POST', ...admin });
    let overviewA = null;
    for (let t = 0; t < 12; t++) {
        await sleep(5000);
        overviewA = (await q(`/Items/${albumA.Id}`))?.Overview;
        if (overviewA === PLOT_A) {
            break;
        }
    }
    assert(overviewA === PLOT_A,
        `[REGRESSION #18622] a Default metadata refresh READS the hand-edited album.nfo plot back into the item ("${overviewA}") - the manual workflow for untaggable albums`);

    // --------- row 4: once read, a later metadata save keeps it
    const dtoA = (await q(`/Items/${albumA.Id}`));
    const editA = await api(`/Items/${albumA.Id}`, { method: 'POST', ...admin, body: { ...dtoA, Genres: ['Guard Genre'] } });
    assert(editA.status === 204, `a metadata edit after the read is accepted (got ${editA.status})`);
    await sleep(10000);
    const afterEdit = (await q(`/Items/${albumA.Id}`));
    assert(afterEdit.Overview === PLOT_A && fs.readFileSync(nfoA, 'utf8').includes(PLOT_A),
        `[REGRESSION #18622] once the hand-edit is in the item, a metadata save keeps it in the item and the file ("${afterEdit.Overview}")`);

    // ------------ row 5: a fresh import READS a pre-crafted album.nfo
    const dirB = path.join(CACHE, LIB, 'Album Artist', 'Pre Album (2011)');
    fs.mkdirSync(dirB, { recursive: true });
    mkTrack(dirB, 1, 'Pre Album');
    fs.writeFileSync(path.join(dirB, 'album.nfo'),
        `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<album>\n  <title>Pre Album</title>\n  <plot>${PLOT_B}</plot>\n  <year>2011</year>\n  <albumartist>Album Artist</albumartist>\n</album>\n`);
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let albumB = null;
    for (let t = 0; t < 24 && !albumB; t++) {
        await sleep(5000);
        albumB = ((await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicAlbum&Fields=Path,Overview`)).Items || []).find(x => x.Name === 'Pre Album') || null;
    }
    assert(!!albumB, `album B (Pre Album, pre-crafted album.nfo) scans in`);
    let overviewB = null;
    for (let t = 0; t < 12; t++) {
        await sleep(5000);
        overviewB = (await q(`/Items/${albumB.Id}`))?.Overview;
        if (overviewB === PLOT_B) {
            break;
        }
    }
    assert(overviewB === PLOT_B,
        `[REGRESSION #18622] a fresh import READS the pre-crafted album.nfo plot ("${overviewB}")`);
    assert(fs.readFileSync(path.join(dirB, 'album.nfo'), 'utf8').includes(PLOT_B),
        `[REGRESSION #18622] the pre-crafted album.nfo is not overwritten at import`);
} finally {
    // ---------------------------------------------------------- cleanup
    if (created || ((await q('/Library/VirtualFolders') || []).some(v => v.Name === LIB))) {
        const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`cleanup: library delete -> ${d.status}`);
    }
    fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    assert(vfsEnd.some(v => v.Name === 'Movies') && vfsEnd.some(v => v.Name === 'Fixture Music'),
        `cleanup: the Movies and standing Fixture Music libraries are untouched`);
    log(`cleanup: libraries now [${vfsEnd.map(v => v.Name).join(', ')}]`);
}

log('done. All pins green - #18622 does not reproduce on the 13.0 line; hand-edited album.nfo files survive the import/scan flows and are read on refresh.');
