// Upstream issue jellyfin#15151: "Episode missing from Next Up when the
// previous episode is deleted" (W4-8, wave 4).
//
// The global Next Up query (/Shows/NextUp without a SeriesId - what the
// home screen uses) picks candidate series by joining LIVE episodes to
// user data. Deleting the file of the last-watched episode removes the
// episode and its user data row from that join, so the series drops
// out of the candidate set and its next episode vanishes from the home
// screen even though the user is mid-way through it. The series-scoped
// query (/Shows/NextUp?SeriesId=...) computes its candidate directly
// and keeps showing the next episode - the divergence proves only the
// candidate selection is broken.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, container
// bbc02ebd3739, probed 2026-12-08): throwaway 2-episode series, E01
// marked played for bob, E02 in both NextUp routes; E01's file deleted
// + rescan -> the series-scoped NextUp STILL lists E02 while the
// GLOBAL NextUp drops it.
//
// GREEN pins: the throwaway Shows library scans (E01+E02 resolve),
// E01 marks played, E02 appears in BOTH NextUp routes before the
// delete, the rescan picks up the file removal, the series-scoped
// query keeps E02 after the delete (the divergence control), and
// cleanup restores everything.
// RED pin [ISSUE #15151] FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@c59751c733 (fix dd7094445c merged): E02
// still appears in the GLOBAL Next Up after E01's file is deleted.
// Verified green x3 consecutive.
//
// Fix: branch issue-15151-nextup-deleted-episode @ de9f79d385 - the
// candidate query also recovers series from the play records that
// deletion retains under the placeholder item id (an episode's primary
// user data key is its series id + season/episode numbers), so a
// series whose anchor episode was deleted stays a Next Up candidate.
// Follow-up dd7094445c on the same branch: the recovery lookup read
// SeriesPresentationUniqueKey off the SERIES row (always null there -
// it is an episode-level copy); it must read the series'
// PresentationUniqueKey, the key the Next Up join groups by.
//
// Self-cleaning: start-of-run sweep (leftover libraries/folders) + a
// finally block that removes the library and rescans. testvideo is
// only ever READ (cp source).
//
// Usage: node features/library/api/next-up-gap-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, setBase, log, assert, sleep, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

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
const LIB = `qa-nextup-${RUN}`;
const SHOW = `Gap Show ${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `nextupqa-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `nextupqa-a-${RUN}` };

const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `nextupqa-b-${RUN}`, body: { Username: 'bob', Pw: BOB_PW }
});
assert(bobAuth.status === 200, `bob session login (got ${bobAuth.status})`);
const bob = { token: bobAuth.data.AccessToken, userId: bobAuth.data.User.Id, deviceId: `nextupqa-b-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-nextup-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-nextup-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------- craft
const S = path.join(CACHE, LIB);
const cp = (dst) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), dst); // testvideo only READ
};
cp(path.join(S, SHOW, 'Season 1', `${SHOW} - S01E01 - One.mkv`));
cp(path.join(S, SHOW, 'Season 1', `${SHOW} - S01E02 - Two.mkv`));

let libId = null;
try {
    // ---------------------------------------------- create the Shows library
    const created = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=tvshows&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
    assert(created.status === 204, `throwaway Shows library created (got ${created.status})`);
    for (let i = 0; i < 30 && !libId; i++) {
        await sleep(2000);
        libId = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB)?.ItemId || null;
    }
    assert(!!libId, `the throwaway library is listed in /Library/VirtualFolders`);

    const epsOf = () => api(`/Items?ParentId=${libId}&Recursive=true&IncludeItemTypes=Episode&Fields=IndexNumber,SeriesId`, admin).then(x => x.data?.Items || []);
    let eps = [];
    for (let i = 0; i < 30 && eps.length < 2; i++) { await sleep(2000); eps = await epsOf(); }
    eps.sort((x, y) => (x.IndexNumber || 0) - (y.IndexNumber || 0));
    assert(eps.length === 2 && eps[0].IndexNumber === 1 && eps[1].IndexNumber === 2,
        `the scan resolves E01 and E02 (got ${JSON.stringify(eps.map(e => e.IndexNumber))})`);
    const [e1, e2] = eps;
    const seriesId = e1.SeriesId;
    assert(!!seriesId && e2.SeriesId === seriesId, `both episodes belong to one series (${seriesId})`);

    // -------------------------------------- mark E01 played, verify Next Up
    const played = await api(`/Users/${bob.userId}/PlayedItems/${e1.Id}`, { method: 'POST', ...bob });
    assert(played.status === 200, `E01 marked played for bob (got ${played.status})`);

    const scoped = () => api(`/Shows/NextUp?UserId=${bob.userId}&SeriesId=${seriesId}`, bob);
    const globalMine = () => api(`/Shows/NextUp?UserId=${bob.userId}`, bob)
        .then(r => (r.data?.Items || []).filter(i => i.SeriesId === seriesId));

    let s1 = await scoped();
    assert((s1.data?.Items || []).some(i => i.IndexNumber === 2),
        `the series-scoped Next Up shows E02 before the delete (got ${JSON.stringify((s1.data?.Items || []).map(i => i.IndexNumber))})`);
    let g1 = await globalMine();
    assert(g1.some(i => i.IndexNumber === 2),
        `the GLOBAL Next Up shows E02 before the delete (got ${JSON.stringify(g1.map(i => i.IndexNumber))})`);

    // --------------------------------- the bug: delete E01's file, rescan
    fs.rmSync(path.join(S, SHOW, 'Season 1', `${SHOW} - S01E01 - One.mkv`));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let e1Gone = false;
    for (let i = 0; i < 30 && !e1Gone; i++) {
        await sleep(2000);
        const now = await epsOf();
        e1Gone = now.length === 1 && now[0].IndexNumber === 2;
    }
    assert(e1Gone, `the rescan removes E01 (remaining: ${JSON.stringify((await epsOf()).map(e => e.IndexNumber))})`);

    // control: the series-scoped query keeps E02 (proves only candidate
    // selection is broken, not the episode computation).
    let s2 = await scoped();
    assert((s2.data?.Items || []).some(i => i.IndexNumber === 2),
        `control: the series-scoped Next Up STILL shows E02 after the delete (got ${JSON.stringify((s2.data?.Items || []).map(i => i.IndexNumber))})`);

    // RED until the fix ships: the GLOBAL Next Up keeps E02 too.
    let g2 = await globalMine();
    assert(g2.some(i => i.IndexNumber === 2),
        `[ISSUE #15151] the GLOBAL Next Up still shows E02 after E01's file was deleted (got ${JSON.stringify(g2.map(i => i.IndexNumber))} - the series drops out of the candidate join because its anchor episode's user data went with the file; flips GREEN when the fix image ships)`);
} finally {
    // ---------------------------------------------------------- cleanup
    const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    log(`cleanup: library delete -> ${d.status}`);
    fs.rmSync(S, { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data?.map(v => v.Name) || [];
    log(`cleanup: libraries now [${vfsEnd.join(', ')}]`);
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #15151] pin is red until the fix image ships).' : 'All pins green.'}`);
