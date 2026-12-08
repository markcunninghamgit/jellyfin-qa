// Upstream issue jellyfin#18029: "Cannot add multiple music artist
// splitted by ';'" (W5-3, wave 5) - REPRODUCED on the 13.0 line,
// FLIPPED GREEN 2026-12-08 on the dev13 image built from server
// my-build@914e5c1816 (fix c0422ecd2f merged): the metadata-editor
// path splits delimited artist values (TagValueSplitter, the same
// logic the tag reader uses), so "EditA;EditB" stores as two artists.
// Verified green x2. Note: the original red-pin condition was
// inverted (it asserted the unsplit literal while its message stated
// the split want); corrected to the fixed contract at flip time.
//
//
// With a music library's "Use custom tag delimiter" option ON, a
// track whose EMBEDDED artist tag reads "A;B" scans in as TWO
// artists (the tag reader splits on the custom delimiters) - but
// entering "A;B" through the metadata edit path (POST /Items/{id}
// with ArtistItems/Artists, what the web editor sends) stores the
// LITERAL single artist "A;B" and leaves ArtistItems EMPTY, so the
// artist field reverts when the editor reopens.
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, containers
// 8d9885461089, 2026-12-08) with a throwaway music library
// (UseCustomTagDelimiters=true, default delimiters / | ; \\):
//   - tag path (control, green): "TagA;TagB" -> ["TagA","TagB"];
//   - edit path (the bug, red): a single "EditA;EditB" entry ->
//     Artists ["EditA;EditB"] literal.
//
// Fix: branch issue-18029-artist-delimiter @ c0422ecd2f (off
// upstream/master b872d73030, worktree wt-issue-18029): the tag
// reader's split logic is shared as
// MediaBrowser.Controller.Library.TagValueSplitter and applied to
// manually entered Artists/AlbumArtists in ItemUpdateController when
// the library enables custom tag delimiters. Unit tests:
// TagValueSplitterTests (Jellyfin.Controller.Tests 270 pass).
//
// IMPORTANT probe note: the custom-delimiter option must be set
// BEFORE the first scan of the tagged file (the tag reader applies
// it at import time; a library created with default options and
// rescanned keeps the literal values). This spec creates the
// library with refreshLibrary=false, sets the options, then scans.
//
// Self-cleaning: start-of-run sweep + a finally block removing the
// throwaway library. The standing Fixture Music library is only
// READ (never modified) - its delimiters are OFF (the default), and
// this spec does not touch its options or items.
//
// Usage: node features/music/api/artist-delimiter-test.mjs [port|url]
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
const LIB = `qa-adelim-${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `adelim-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `adelim-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-adelim-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-adelim-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

const q = async (url) => (await api(url, admin)).data;

let created = false;
try {
    // ---------------- craft a track whose artist TAG carries the delimiter
    const dir = path.join(CACHE, LIB, 'Tag Artist');
    fs.mkdirSync(dir, { recursive: true });
    const mp3 = path.join(dir, '01 - Delim Track.mp3');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
        '-metadata', 'title=Delim Track',
        '-metadata', 'artist=TagA;TagB',
        '-metadata', 'album=Delim Album',
        '-t', '5', '-c:a', 'libmp3lame', '-b:a', '96k', mp3]);
    created = true;

    // library WITHOUT a scan, then the delimiter option, THEN the scan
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
        body: {
            Id: lib.ItemId,
            LibraryOptions: { ...lib.LibraryOptions, UseCustomTagDelimiters: true, CustomTagDelimiters: ['/', '|', ';', '\\'], DelimiterWhitelist: [] }
        }
    });
    assert(upd.status === 204, `UseCustomTagDelimiters enabled via the options-update route (got ${upd.status})`);
    const lib2 = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB);
    assert(lib2?.LibraryOptions?.UseCustomTagDelimiters === true, `the delimiter option round-trips`);

    await api('/Library/Refresh', { method: 'POST', ...admin });
    let track = null;
    for (let t = 0; t < 24 && !track; t++) {
        await sleep(5000);
        track = ((await q(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=Audio&Fields=Path,Artists`)).Items || [])[0] || null;
    }
    assert(!!track, `the crafted track scans in`);

    // ------------------------------- control: the TAG path splits (green)
    assert(JSON.stringify(track.Artists) === JSON.stringify(['TagA', 'TagB']),
        `control: the TAG reader splits "TagA;TagB" into two artists (got ${JSON.stringify(track.Artists)}) - the delimiter option is active`);

    // ---------------------------------- THE BUG: the EDIT path does not
    const dto = (await q(`/Items/${track.Id}`));
    const edit = await api(`/Items/${track.Id}`, {
        method: 'POST', ...admin,
        body: { ...dto, ArtistItems: [{ Name: 'EditA;EditB' }], Artists: ['EditA;EditB'] }
    });
    assert(edit.status === 204, `the metadata edit with a delimited artist is accepted (got ${edit.status})`);
    await sleep(1500);
    const now = (await q(`/Items/${track.Id}`));
    assert(JSON.stringify(now.Artists) === JSON.stringify(['EditA', 'EditB']),
        `[ISSUE #18029] the EDIT path must split "EditA;EditB" into two artists like the tag reader does (Artists ${JSON.stringify(now.Artists)}, ArtistItems ${JSON.stringify((now.ArtistItems || []).map(i => i.Name))}); a single literal ["EditA;EditB"] is the bug`);
} finally {
    // ---------------------------------------------------------- cleanup
    if (created || (await q('/Library/VirtualFolders') || []).some(v => v.Name === LIB)) {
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

log('done. [ISSUE #18029] red pin stands on the current image; the tag-reader control is green - fix branch issue-18029-artist-delimiter flips it.');
