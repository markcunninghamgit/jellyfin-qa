// Upstream issue jellyfin#18162: "MusicArtist Name is sourced from
// folder path, not tags, even on rescan of existing artist" (W5-5,
// wave 5) - REPRODUCED on the 13.0 line, RED pins on the POST-FIX
// contract (they FAIL on the current image and flip GREEN when the
// fix image ships).
//
// Folder-backed MusicArtist items take their display Name from the
// directory name (BaseItem.BeforeMetadataRefresh defaults Name from
// the path, and ArtistMetadataService never corrected it from the
// children's tags), so any discrepancy between folder naming and
// tag content - underscores, inconsistent capitalization -
// permanently becomes the artist's display name.
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, containers
// f701b3bd97fe, line my-build 914e5c1816, 2026-12-08): a throwaway
// music library with artist folder "folder_artist" whose track tags
// say "Tag Artist" scans to a MusicArtist named "folder_artist".
// The "even on rescan" flavor of the report does NOT reproduce:
// an API name edit survives plain library rescans on 13.0 (green
// control below).
//
// Fix: branch issue-18162-artist-name-source @ 55a70ca5e2 (off
// upstream/master b872d73030, worktree wt-issue-18162):
// ArtistMetadataService.UpdateMetadataFromChildren adopts the
// children's artist tag name when the tagged children agree on a
// single name - the same pattern AlbumMetadataService uses for album
// names. Multi-artist folders (compilations, featuring credits) and
// locked items keep the folder name.
//
// [ISSUE #18162] red pins asserted the POST-FIX contract: the artist
// display name follows the tags. FLIPPED GREEN 2026-12-08 on the dev13
// image built from server my-build@31780a13d6 (fix 55a70ca5e2 merged):
// a folder artist whose children agree on one tag name adopts it
// ("Tag Artist"), a multi-artist folder keeps the folder name, and an
// API-edited name survives a plain rescan. Verified green x2.
//
// Trigger note: the adoption runs in the artist's metadata refresh
// (UpdateMetadataFromChildren), which the creation scan does not
// perform; the spec issues a TARGETED full refresh of the artist item
// (verified live - a plain library rescan races the creation scan and
// is unreliable as a trigger).
//
// Self-cleaning: start-of-run sweep + a finally block removing the
// throwaway library. The standing fixture libraries are only READ;
// every item lookup is scoped by the throwaway library's path.
//
// Usage: node features/music/api/artist-name-source-test.mjs [port|url]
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
const LIB = `qa-artname-${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `artname-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `artname-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-artname-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-artname-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

const q = async (url) => (await api(url, admin)).data;
const mkTrack = (dir, n, artist, album) => {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `sine=frequency=${440 + n * 20}:duration=5`,
        '-metadata', `title=Track ${n}`, '-metadata', `artist=${artist}`,
        '-metadata', `album=${album}`, '-metadata', `track=${n}`, '-metadata', 'date=2010',
        '-t', '5', '-c:a', 'libmp3lame', '-b:a', '96k', path.join(dir, `0${n} - Track ${n}.mp3`)]);
};

let created = false;
try {
    // -- artist folder whose name disagrees with the tags (the report's case)
    const dirA = path.join(CACHE, LIB, 'folder_artist', 'Tag Album (2010)');
    fs.mkdirSync(dirA, { recursive: true });
    mkTrack(dirA, 1, 'Tag Artist', 'Tag Album');
    created = true;

    // -- multi-artist folder: must keep the folder name (scope guard)
    const dirB = path.join(CACHE, LIB, 'collab_folder', 'Collab Album (2011)');
    fs.mkdirSync(dirB, { recursive: true });
    mkTrack(dirB, 2, 'Artist P', 'Collab Album');
    mkTrack(dirB, 3, 'Artist Q', 'Collab Album');

    const r = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=music&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
    assert(r.status === 204, `throwaway music library created (got ${r.status})`);
    let lib = null;
    for (let i = 0; i < 30 && !lib; i++) {
        await sleep(2000);
        lib = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB) || null;
    }
    assert(!!lib, `the throwaway library is listed`);

    const artistsIn = async () =>
        ((await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=MusicArtist&Fields=Path,Overview`)).Items || [])
            .filter(x => (x.Path || '').startsWith(`/cache/${LIB}/`));
    let artists = [];
    for (let t = 0; t < 24 && artists.length < 2; t++) {
        await sleep(5000);
        artists = await artistsIn();
    }
    assert(artists.length >= 1, `the folder artists scan in (got ${artists.length})`);

    const byFolder = (f) => artists.find(x => (x.Path || '').endsWith(`/${f}`));
    const single = byFolder('folder_artist');
    const collab = byFolder('collab_folder');
    assert(!!single, `the single-artist folder resolves a MusicArtist item`);

    // The tag-name adoption runs in the artist's metadata refresh
    // (UpdateMetadataFromChildren), which the initial creation scan does not
    // perform for the artist item. A TARGETED full refresh of the artist is
    // the deterministic trigger (verified live: a plain library rescan races
    // with the creation scan and is unreliable).
    await api(`/Items/${single.Id}/Refresh?MetadataRefreshMode=FullRefresh&ImageRefreshMode=None&ReplaceAllMetadata=false`, { method: 'POST', ...admin });

    // ---------------- row 1 (THE BUG, post-fix contract): name follows tags
    let singleName = single?.Name;
    for (let t = 0; t < 18; t++) {
        if (singleName === 'Tag Artist') {
            break;
        }
        await sleep(5000);
        singleName = (await q(`/Items/${single.Id}`))?.Name;
    }
    assert(singleName === 'Tag Artist',
        `[ISSUE #18162] the folder artist's display name follows the TAGS: want "Tag Artist", got "${singleName}" (the folder spelling "folder_artist" wins on the buggy image); flips GREEN when the fix image ships`);

    // -------- row 2 (scope guard): a multi-artist folder keeps its name
    if (collab) {
        await api(`/Items/${collab.Id}/Refresh?MetadataRefreshMode=FullRefresh&ImageRefreshMode=None&ReplaceAllMetadata=false`, { method: 'POST', ...admin });
        let collabName = collab.Name;
        for (let t = 0; t < 6; t++) {
            await sleep(5000);
            collabName = (await q(`/Items/${collab.Id}`))?.Name;
            if (collabName === 'collab_folder') { break; }
        }
        assert(collabName === 'collab_folder',
            `scope guard: a folder whose children name SEVERAL artists keeps the folder name ("${collabName}") - the fix must not adopt one child's artist`);
    }

    // ------- row 3 (control): an API name edit survives a plain rescan
    const dto = (await q(`/Items/${single.Id}`));
    const edit = await api(`/Items/${single.Id}`, { method: 'POST', ...admin, body: { ...dto, Name: 'Edited Name' } });
    assert(edit.status === 204, `an API name edit is accepted (got ${edit.status})`);
    await sleep(2000);
    assert((await q(`/Items/${single.Id}`))?.Name === 'Edited Name', `the API name edit round-trips`);
    await api('/Library/Refresh', { method: 'POST', ...admin });
    await sleep(15000);
    assert((await q(`/Items/${single.Id}`))?.Name === 'Edited Name',
        `control: the API-edited name survives a plain library rescan (the 12.x "unconditional folder-name override on rescan" is gone)`);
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

log('done. [ISSUE #18162] red pin asserts the post-fix contract (fails on the current image); controls green - fix branch issue-18162-artist-name-source flips it.');
