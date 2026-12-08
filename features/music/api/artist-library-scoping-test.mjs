// Upstream issue jellyfin#17215: "Music Artist view aggregates albums from
// other Music libraries instead of staying scoped to the selected library"
// (W5-11, wave 5) - REPRODUCED on the 13.0 line; the fix is WEB-side
// (branch issue-17215-artist-scoping), this API spec pins the server-side
// data facts the fix relies on + documents the aggregation behavior.
//
// Probe evidence (13.0, server 13.0.0): with a second Music library whose
// album carries the same artist name as the standing Fixture Music library:
//   - MusicArtist entities are PER-LIBRARY: /Artists?ParentId=<lib> lists
//     only that library's artists (fixture: Artist A + Artist B; the
//     throwaway: its own Artist A entity with a different Id).
//   - The artist entity's CHILDREN are correctly scoped:
//     /Items?ParentId=<artistId>&IncludeItemTypes=MusicAlbum returns only
//     albums from that artist's own library.
//   - The AlbumArtistIds FILTER matches by clean name ACROSS libraries
//     (WhereReferencedItem: "Matching is on CleanName alone"), so the web's
//     old artist-page query (Items?...&AlbumArtistIds=<id>, unscoped)
//     returns albums from EVERY library with that artist name - the
//     reported aggregation bug.
// The web fix (jellyfin-web, issue-17215-artist-scoping) makes the artist
// page's Albums section query the artist item's CHILDREN (ParentId) - the
// scoped relation pinned GREEN below. The browser spec
// features/music/browser/artist-scoping.spec.js carries the [ISSUE #17215]
// red pin on the rendered page.
//
// All pins here are GREEN on the current image:
//   [REGRESSION #17215] the scoped artist queries stay scoped.
//   Documentation pin: the unscoped AlbumArtistIds aggregation is the
//     CURRENT filter semantics (by design per WhereReferencedItem's
//     remarks); if upstream ever scopes it server-side, this pin is
//     expected to flip and be updated.
//
// Self-cleaning: start-of-run sweep + finally block remove the throwaway
// library + files. The standing Fixture Music library is only ever READ.
//
// Usage: node features/music/api/artist-library-scoping-test.mjs [port|url]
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
const LIB = `qa-artscope-${RUN}`;
const STANDING = '/cache/standing-music'; // the fixture music library path

// ---------------------------------------------------------------- sweep old
const admin = (await api('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'admin', Pw: ADMIN_PW } })).data.AccessToken;
for (const v of (await api('/Library/VirtualFolders', { token: admin })).data || []) {
    if (String(v.Name || '').startsWith('qa-artscope-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(v.Name)}&refreshLibrary=false`, { method: 'DELETE', token: admin });
    }
}
fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });

const craftAudio = (dest, tags) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const args = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-t', '10', '-c:a', 'libmp3lame', '-b:a', '128k'];
    for (const [k, v] of Object.entries(tags)) args.push('-metadata', `${k}=${v}`);
    args.push(dest);
    execFileSync('ffmpeg', ['-y', ...args], { stdio: 'ignore' });
};

try {
    // throwaway library: same artist name as the fixture's Artist A
    craftAudio(path.join(CACHE, LIB, 'Artist A', 'Second Album (2012)', '01 - Other Track.mp3'), {
        title: 'Other Track', artist: 'Artist A', album: 'Second Album', track: '1', date: '2012'
    });
    const r = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&collectionType=music&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', token: admin });
    assert(r.status === 204, `throwaway music library "${LIB}" created (${r.status})`);

    const vfs = (await api('/Library/VirtualFolders', { token: admin })).data;
    const fixVf = vfs.find(v => v.Name === 'Fixture Music');
    const myVf = vfs.find(v => v.Name === LIB);
    assert(!!fixVf && !!myVf, 'both music libraries are present');

    // wait for the artists post-scan on both libraries
    const adminUser = (await api('/Users', { token: admin })).data.find(u => u.Name === 'admin');
    let fixArtists = [], myArtists = [];
    for (let t = 0; t < 40; t++) {
        await sleep(3000);
        fixArtists = (await api(`/Artists?ParentId=${fixVf.ItemId}&userId=${adminUser.Id}`, { token: admin })).data?.Items || [];
        myArtists = (await api(`/Artists?ParentId=${myVf.ItemId}&userId=${adminUser.Id}`, { token: admin })).data?.Items || [];
        if (fixArtists.length >= 2 && myArtists.length >= 1) break;
    }

    // ------------- row 1: the per-library artist listing stays scoped
    const fixNames = fixArtists.map(a => a.Name).sort();
    assert(JSON.stringify(fixNames) === JSON.stringify(['Artist A', 'Artist B']),
        `[REGRESSION #17215] /Artists?ParentId=<Fixture Music> lists only the fixture's artists (got ${JSON.stringify(fixNames)})`);
    assert(myArtists.length === 1 && myArtists[0].Name === 'Artist A',
        `[REGRESSION #17215] /Artists?ParentId=<throwaway> lists only the throwaway's artist`);
    const fixArtistA = fixArtists.find(a => a.Name === 'Artist A');
    const myArtistA = myArtists.find(a => a.Name === 'Artist A');
    assert(fixArtistA.Id !== myArtistA.Id,
        `[REGRESSION #17215] each library has its OWN MusicArtist entity (fixture ${fixArtistA.Id.slice(0, 8)} vs throwaway ${myArtistA.Id.slice(0, 8)})`);

    // ------------- row 2: the artist entity's children stay scoped
    const childrenOf = async (artistId) => (await api(`/Items?ParentId=${artistId}&IncludeItemTypes=MusicAlbum&Recursive=true&Fields=Path`, { token: admin })).data?.Items || [];
    const fixKids = await childrenOf(fixArtistA.Id);
    assert(fixKids.length >= 1 && fixKids.every(al => (al.Path || '').startsWith(STANDING)),
        `[REGRESSION #17215] the fixture artist's children (ParentId query) are scoped to the fixture library (${JSON.stringify(fixKids.map(a => a.Path))})`);
    const myKids = await childrenOf(myArtistA.Id);
    assert(myKids.length === 1 && (myKids[0].Path || '').includes(`/${LIB}/`),
        `[REGRESSION #17215] the throwaway artist's children are scoped to the throwaway library (${JSON.stringify(myKids.map(a => a.Path))})`);

    // ------------- row 3 (documentation): the AlbumArtistIds filter's
    // CURRENT semantics - clean-name matching across libraries. This is the
    // query shape the UNFIXED web artist page used; the web fix
    // (issue-17215-artist-scoping) moves the page to the scoped ParentId
    // query above. If upstream ever scopes AlbumArtistIds server-side this
    // pin flips - update it then.
    const viaFilter = (await api(`/Items?IncludeItemTypes=MusicAlbum&Recursive=true&Fields=Path&AlbumArtistIds=${fixArtistA.Id}`, { token: admin })).data?.Items || [];
    assert(viaFilter.length === 2,
        `documented behavior: the unscoped AlbumArtistIds filter aggregates across libraries by clean name (got ${viaFilter.length} albums - the root cause of #17215's web symptom; the fix scopes the artist page via ParentId instead)`);
} finally {
    // ------------------------------------------------------------- cleanup
    try {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=false`, { method: 'DELETE', token: admin });
    } catch (e) {
        log('cleanup error:', e.message);
    }
    fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
    const vfs = (await api('/Library/VirtualFolders', { token: admin })).data || [];
    assert(vfs.some(v => v.Name === 'Movies'), 'cleanup: the standing Movies library is untouched');
    assert(vfs.some(v => v.Name === 'Fixture Music'), 'cleanup: the standing Fixture Music library is untouched');
    log(`cleanup: libraries now [${vfs.map(v => v.Name).join(', ')}]`);
    log('done. All pins GREEN: per-library artist entities + scoped children queries; the AlbumArtistIds cross-library aggregation documented.');
}
