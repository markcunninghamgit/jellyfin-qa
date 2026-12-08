// Upstream issue jellyfin#18081: "Multi-episode files are merged as
// alternate versions of their first episode" (W5-1, wave 5) -
// REPRODUCED on the 13.0 line; FLIPPED GREEN 2026-12-08 on the dev13
// image built from server my-build@ecb6c0ec36 (fix 1bee7e12f2 merged):
// the range file resolves as its OWN episode item (2 items, no merged
// sources), so episode 2 stays reachable, while true re-encodes of
// the same range still group (control). Verified green x2. Note: the
// original red-pin condition asserted the merged state (inverted); it
// was corrected to the fixed contract when flipping.
//
// A season folder holding BOTH a single-episode file starting on
// episode 1 ("Show S01E01.mp4") AND a multi-episode file starting on
// the same episode ("Show S01E01-E02.mp4") resolves to ONE episode
// item: the multi-episode file becomes an alternate version (media
// source) of S01E01 and the second episode is never reachable.
// Root cause: VideoListResolver.GetEpisodesGroupedByVersion keys the
// version grouping on season+episode alone (parsed without extended
// info, so the ending episode number of a range never resolves) -
// both files share the key "S1E1" and merge.
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, container
// 18f0b5ac0bfe, 2026-12-08): scan of a throwaway Shows library ->
// 1 episode item "S01E01" with TWO media sources (the plain file and
// the range file named "E02" as a version name). The reporter's
// expected behavior (and 10.x/pre-12 behavior): the multi-episode
// file is its own episode item, so its second episode stays watchable.
//
// Fix: branch issue-18081-multiep-versions @ 1bee7e12f2 (off
// upstream/master b872d73030, worktree wt-issue-18081): the grouping
// key parses with fillExtendedInfo and includes the ending episode
// ("S1E1-2"), so a range never merges with a plain single-episode
// file while true re-encodes of the SAME range still group as
// versions (green control row below pins that). Unit tests:
// Jellyfin.Naming.Tests 706 pass incl. 2 new rows.
//
// Self-cleaning: start-of-run sweep + a finally block removing the
// throwaway library. testvideo is only ever READ (cp source).
//
// Usage: node features/shows/api/multi-episode-versions-test.mjs [port|url]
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
const LIB = `qa-mep-${RUN}`;
const SHOW = `MultiEp Show ${RUN}`;
const DIR = path.join(CACHE, LIB, SHOW, 'Season 01');

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `mep-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `mep-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-mep-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-mep-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

const q = async (url) => (await api(url, admin)).data;

let libId = null;
try {
    // ---------------- craft the season: plain E1 + a multi-episode E1-E2
    fs.mkdirSync(DIR, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${SHOW} S01E01.mp4`));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${SHOW} S01E01-E02.mp4`));

    const created = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=tvshows&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
    assert(created.status === 204, `throwaway shows library created (got ${created.status})`);
    for (let i = 0; i < 30 && !libId; i++) {
        await sleep(2000);
        libId = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB)?.ItemId || null;
    }
    assert(!!libId, `the throwaway library is listed`);

    // ------------------------------------------------ wait for the scan
    let eps = [];
    for (let t = 0; t < 20 && eps.length < 1; t++) {
        await sleep(5000);
        eps = ((await q(`/Items?ParentId=${libId}&Recursive=true&IncludeItemTypes=Episode&Fields=Path,MediaSources,ParentIndexNumber,IndexNumber`)).Items || []);
    }
    assert(eps.length >= 1, `the scan resolves episode items (got ${eps.length})`);

    // ---------------- row 1 (THE FIX): the range file must NOT merge
    const withSources = eps.filter(e => (e.MediaSources || []).length > 1);
    const rangeItem = eps.find(e => (e.Path || '').includes('S01E01-E02'));
    assert(eps.length === 2 && withSources.length === 0 && !!rangeItem,
        `[ISSUE #18081] the multi-episode file must be its OWN episode item so episode 2 stays reachable (got ${eps.length} episode item(s), ${withSources.length} carrying merged sources, range item present: ${!!rangeItem}; a merge back into S01E01 would swallow episode 2)`);

    // --------- control: true re-encodes of the SAME range still group
    const rangeDir = path.join(CACHE, LIB, `${SHOW} Range`, 'Season 01');
    fs.mkdirSync(rangeDir, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(rangeDir, `${SHOW} Range S01E01-E02 - 1080p.mp4`));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(rangeDir, `${SHOW} Range S01E01-E02 - 720p.mp4`));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let rangeEps = [];
    for (let t = 0; t < 20; t++) {
        await sleep(5000);
        rangeEps = ((await q(`/Items?ParentId=${libId}&Recursive=true&IncludeItemTypes=Episode&Fields=Path,MediaSources`)).Items || [])
            .filter(e => (e.Path || '').includes('Range'));
        if (rangeEps.length >= 1) {
            break;
        }
    }
    assert(rangeEps.length === 1 && (rangeEps[0].MediaSources || []).length === 2,
        `control: two re-encodes of the SAME multi-episode range stay grouped as versions (${rangeEps.length} item(s) with ${((rangeEps[0]?.MediaSources || []).length)} sources) - the fix must not split true versions`);
} finally {
    // ---------------------------------------------------------- cleanup
    const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    log(`cleanup: library delete -> ${d.status}`);
    fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    assert(vfsEnd.some(v => v.Name === 'Movies'), `cleanup: the Movies library is untouched (still present)`);
    log(`cleanup: libraries now [${vfsEnd.map(v => v.Name).join(', ')}]`);
}

log('done. [ISSUE #18081] red pin stands on the current image; the same-range grouping control is green - fix branch issue-18081-multiep-versions flips it.');
