// Upstream issue jellyfin#18596: "Refreshing a virtual season
// (episodes with no season folder) does nothing" (W4-12, wave 4) -
// REPRODUCED on the 13.0 line, RED pins pending the fix image.
//
// A series whose episodes sit directly in the show folder (no
// "Season 01/" subfolder) gets a VIRTUAL Season 1. Refreshing that
// virtual season with "Refresh metadata > Replace all metadata"
// (POST /Items/{seasonId}/Refresh?...ReplaceAllMetadata=true) is a
// SILENT NO-OP for its episodes: no episode's metadata is rebuilt.
// The same refresh on the SERIES item, or directly on an EPISODE,
// does rebuild the episode. Regression from upstream 43a1523
// ("Fix ghost entries when deleting library paths"), which switched
// the recursive child refresh in Folder.ValidateChildrenInternal2
// from validChildren to accessibleChildren - a list that is only
// populated for file-protocol folders, so a virtual season
// (Path == null) refreshes zero children.
//
// Detection signal: on this offline server an item-level
// ReplaceAll-metadata refresh WIPES the local-NFO plot (online
// providers find nothing for the throwaway title, and the local NFO
// reader is an import-time source), so "the refresh reached the
// episode" is observed as the episode's Overview CHANGING away from
// its scanned value - and the bug as the Overview staying EXACTLY
// as it was. (Note: /Items/{id}/Refresh has NO recursive query
// param - the server recurses internally for folder items; the
// earlier probe's Recursive=true was silently ignored.)
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, container
// 18f0b5ac0bfe, 2026-12-08):
//   - season ReplaceAll refresh -> both episodes' overviews
//     UNCHANGED (no-op) = [ISSUE #18596] red pin;
//   - direct episode ReplaceAll refresh -> that episode's overview
//     rebuilt (cleared) = control, green;
//   - series-level ReplaceAll refresh -> episodes rebuilt = control,
//     green. (The reporter's workaround "refresh at episode level or
//     use a Season 01 folder" both bypass the broken path.)
//
// Post-fix contract (branch issue-18596-virtual-season-refresh):
// the virtual season's refresh propagates like the series refresh,
// so the red pin's "overview still original" assertion FAILS - the
// pin label says it flips GREEN then.
//
// FLIPPED GREEN 2026-12-08 on the dev13 image built from server
// my-build@186a98bb96 (fix 6606c188d2 merged): the virtual season's
// "replace all" refresh rebuilds its episodes (E2's overview changes
// away from the scanned value), matching the series-level control.
// Verified green x2 consecutive.
//
// Self-cleaning: start-of-run sweep (leftover libraries/folders) + a
// finally block that removes the throwaway library and rescans, and
// asserts the Movies library was never touched. testvideo is only
// ever READ (cp source).
//
// Usage: node features/library/api/virtual-season-refresh-test.mjs [port|url]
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
const LIB = `qa-vseason-${RUN}`;
const SHOW = `VSeason Show ${RUN}`;
const DIR = path.join(CACHE, LIB, SHOW);
const E1 = `${SHOW} S01E01`;
const E2 = `${SHOW} S01E02`;
const PLOT1 = 'episode one original plot';
const PLOT2 = 'episode two original plot';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `vseason-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `vseason-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-vseason-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-vseason-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

// helpers ---------------------------------------------------------------
const q = async (url) => (await api(url, admin)).data;
const nfo = (plot) => `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<episodedetails>\n  <plot>${plot}</plot>\n  <episodenumber>2</episodenumber>\n  <season>1</season>\n</episodedetails>\n`;
const nfo1 = (plot) => `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<episodedetails>\n  <plot>${plot}</plot>\n  <episodenumber>1</episodenumber>\n  <season>1</season>\n</episodedetails>\n`;
const refreshReplaceAll = (id) => api(
    `/Items/${id}/Refresh?MetadataRefreshMode=FullRefresh&ImageRefreshMode=Default&ReplaceAllMetadata=true&ReplaceAllImages=false`,
    { method: 'POST', ...admin });
// poll until the episode's Overview leaves `was`, up to ~60s; returns the last seen Overview
const overviewOf = async (id) => (await q(`/Items/${id}`))?.Overview;
const pollOverviewLeaves = async (id, was) => {
    let now = await overviewOf(id);
    for (let t = 0; t < 12 && now === was; t++) {
        await sleep(5000);
        now = await overviewOf(id);
    }
    return now;
};

let libId = null;
try {
    // -------------------------- craft the no-season-folder series + library
    fs.mkdirSync(DIR, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${E1}.mp4`));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${E2}.mp4`));
    fs.writeFileSync(path.join(DIR, `${E1}.nfo`), nfo1(PLOT1));
    fs.writeFileSync(path.join(DIR, `${E2}.nfo`), nfo(PLOT2));

    const created = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=tvshows&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
    assert(created.status === 204, `throwaway shows library created (got ${created.status})`);
    for (let i = 0; i < 30 && !libId; i++) {
        await sleep(2000);
        libId = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB)?.ItemId || null;
    }
    assert(!!libId, `the throwaway library is listed`);

    // ------------------------------------------------------------ scan
    let eps = [];
    for (let t = 0; t < 24 && eps.length < 2; t++) {
        await sleep(5000);
        eps = ((await q(`/Items?ParentId=${libId}&Recursive=true&IncludeItemTypes=Episode&Fields=Path,Overview`)).Items || [])
            .filter(i => (i.Path || '').includes(SHOW));
    }
    assert(eps.length === 2, `both episodes scan into the show folder (got ${eps.length})`);
    const e1 = eps.find(i => (i.Path || '').includes('S01E01'));
    const e2 = eps.find(i => (i.Path || '').includes('S01E02'));
    assert(e1?.Overview === PLOT1 && e2?.Overview === PLOT2,
        `both episode NFOs are read at scan (E1 "${e1?.Overview}", E2 "${e2?.Overview}")`);

    const series = ((await q(`/Items?ParentId=${libId}&Recursive=true&IncludeItemTypes=Series&Fields=Path`)).Items || [])[0];
    assert(!!series, `the series item exists`);
    const seasons = (await q(`/Shows/${series.Id}/Seasons?userId=${admin.userId}&Fields=Path`)).Items || [];
    const season = seasons.find(s => s.IndexNumber === 1);
    assert(!!season, `a Season 1 exists for the no-season-folder series (seasons: ${seasons.map(s => s.Name).join(', ')})`);
    assert(season.LocationType === 'Virtual',
        `the season is VIRTUAL (no season folder; LocationType=${season.LocationType})`);

    // --------------------- row 1: the virtual season refresh is a no-op
    fs.writeFileSync(path.join(DIR, `${E2}.nfo`), nfo('episode two hand-edited plot'));
    const rr = await refreshReplaceAll(season.Id);
    assert(rr.status === 204, `the season-level "replace all" refresh is accepted (got ${rr.status})`);
    const afterSeason = await pollOverviewLeaves(e2.Id, PLOT2);
    assert(afterSeason === PLOT2,
        `[ISSUE #18596] the virtual season's "replace all" refresh is a SILENT NO-OP: E2's overview stays "${afterSeason}" (want it rebuilt away from "${PLOT2}" like a series-level or episode-level refresh does); flips GREEN when the fix image ships`);

    // ------------- control row 2: a direct episode refresh DOES rebuild
    const re = await refreshReplaceAll(e2.Id);
    assert(re.status === 204, `the episode-level "replace all" refresh is accepted (got ${re.status})`);
    const afterEp = await pollOverviewLeaves(e2.Id, PLOT2);
    assert(afterEp !== PLOT2,
        `control: the DIRECT episode refresh rebuilds E2 (overview left "${PLOT2}" -> "${afterEp}") - the layout is refreshable, the no-op is season-specific`);

    // --------------- control row 3: a series-level refresh propagates
    const rs = await refreshReplaceAll(series.Id);
    assert(rs.status === 204, `the series-level "replace all" refresh is accepted (got ${rs.status})`);
    const afterSeries = await pollOverviewLeaves(e1.Id, PLOT1);
    assert(afterSeries !== PLOT1,
        `control: the SERIES-level refresh propagates to the episodes (E1's overview left "${PLOT1}" -> "${afterSeries}") - pre-regression folders still recurse`);
} finally {
    // ---------------------------------------------------------- cleanup
    const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    log(`cleanup: library delete -> ${d.status}`);
    fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });

    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    const movies = vfsEnd.find(v => v.Name === 'Movies');
    assert(!!movies, `cleanup: the Movies library is untouched (present)`);
    log(`cleanup: libraries now [${vfsEnd.map(v => v.Name).join(', ')}]`);
}

log('done. [ISSUE #18596] red pin stands on the current image; controls green - fix branch issue-18596-virtual-season-refresh flips it.');
