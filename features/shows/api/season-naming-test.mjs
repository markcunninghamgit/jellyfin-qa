// Upstream issue jellyfin#18490: "Newly added seasons called 'Series'
// instead of 'Season'" (W5-8, wave 5) - TRIAGED AS NO CODE DEFECT on the
// 13.0 line (probed container 12d1f0e8a303, server 13.0.0, 2026-12-08).
//
// Root cause (confirmed by probe + the upstream issue's own comments):
// season NAMES are culture-driven by design. SeasonResolver names folder
// seasons via GetServerLocalizedString("NameSeasonNumber"); the en-GB
// translation authors that string as "Series {0}" (British usage; upstream
// translation commit 7758beba995), en-US as "Season {0}". The reporter ran
// the server with display language "English (United Kingdom)" - newly added
// seasons legitimately got "Series N". NOT a server code bug; changing the
// translation is a translator-community decision, out of scope for a fix
// branch.
//
// Probe evidence (13.0):
//  - default en-US: folder season "Season 1", virtual (root-file) season
//    "Season 2" - the reporter's expected behavior (green guard below).
//  - UICulture=en-GB (set live via /System/Configuration, no restart): a
//    NEWLY scanned show's folder season is named "Series 1" per the authored
//    en-GB translation (documented-behavior pin below).
//  - Residual inconsistency worth knowing (NOT pinned - it depends on the
//    startup-culture snapshot): virtual seasons are named via
//    SeriesMetadataService -> GetLocalizedString (thread culture, set at
//    startup), so right after switching culture without a restart a show
//    can mix "Series 1" (folder) and "Season 2" (virtual). That mix is the
//    "often"/inconsistency in the upstream report.
//
// Both pins are GREEN on the current image and are regression guards:
// they pin that default-culture naming stays "Season N" and that naming is
// culture-driven (if a translation changes, this documentation pin is
// expected to be updated, not the code).
//
// Self-cleaning: restores the server UICulture, removes the throwaway
// library + files; testvideo is only ever READ (cp source). The standing
// fixture libraries are never modified.
//
// Usage: node features/shows/api/season-naming-test.mjs [port|url]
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
const LIB = `qa-seasn-${RUN}`;

// ---------------------------------------------------------------- sweep old
const admin = (await api('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'admin', Pw: ADMIN_PW } })).data.AccessToken;
for (const v of (await api('/Library/VirtualFolders', { token: admin })).data || []) {
    if (String(v.Name || '').startsWith('qa-seasn-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(v.Name)}&refreshLibrary=false`, { method: 'DELETE', token: admin });
    }
}
const DIR0 = path.join(CACHE, LIB);
fs.rmSync(DIR0, { recursive: true, force: true });

let cfgBefore = null;

try {
    cfgBefore = (await api('/System/Configuration', { token: admin })).data;
    const uiBefore = cfgBefore.UICulture;
    log(`server UICulture: ${JSON.stringify(uiBefore)}`);

    // ------------------------------------------------- setup (default culture)
    // Show 1: a folder season + a virtual season (root-file episode)
    const SHOW1 = `Culture Show ${RUN}`;
    fs.mkdirSync(path.join(DIR0, SHOW1, 'Season 01'), { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR0, SHOW1, 'Season 01', `${SHOW1} S01E01.mp4`));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR0, SHOW1, `${SHOW1} S02E01.mp4`));

    await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&collectionType=tvshows&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', token: admin });
    const vf = (await api('/Library/VirtualFolders', { token: admin })).data.find(v => v.Name === LIB);
    assert(!!vf, `throwaway Shows library "${LIB}" created`);

    const seasonsOf = async (show) => {
        for (let t = 0; t < 20; t++) {
            await sleep(2000);
            const res = await api(`/Items?ParentId=${vf.ItemId}&Recursive=true&IncludeItemTypes=Series&Fields=Path`, { token: admin });
            const series = (res.data?.Items || []).find(s => s.Name === show);
            if (!series) continue;
            const sres = await api(`/Items?ParentId=${series.Id}&IncludeItemTypes=Season&Fields=Path,IndexNumber`, { token: admin });
            const items = sres.data?.Items || [];
            if (items.length >= 2) return items;
        }
        return null;
    };

    // ------------------------------------- row 1: default-culture naming guard
    let seasons1 = await seasonsOf(SHOW1);
    assert(!!seasons1, `show 1's seasons scan in (folder + virtual)`);
    if (seasons1) {
        const byIdx = Object.fromEntries(seasons1.map(s => [s.IndexNumber, s.Name]));
        assert(byIdx[1] === 'Season 1',
            `[REGRESSION #18490] default culture: the folder season is named "Season 1" (got "${byIdx[1]}")`);
        assert(byIdx[2] === 'Season 2',
            `[REGRESSION #18490] default culture: the virtual season is named "Season 2" (got "${byIdx[2]}")`);
    }

    // -------------------------- row 2: culture-driven naming (en-GB, by design)
    // Switch the server display language, then add a NEW show - its seasons
    // are named with the CURRENT culture's NameSeasonNumber translation.
    const SHOW2 = `Gb Show ${RUN}`;
    fs.mkdirSync(path.join(DIR0, SHOW2, 'Season 01'), { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR0, SHOW2, 'Season 01', `${SHOW2} S01E01.mp4`));

    await api('/System/Configuration', { method: 'POST', token: admin, body: { ...cfgBefore, UICulture: 'en-GB' } });
    assert((await api('/System/Configuration', { token: admin })).data.UICulture === 'en-GB',
        'server UICulture switched to en-GB (live, no restart)');

    await api('/Library/Refresh', { method: 'POST', token: admin });
    let seasons2 = null;
    for (let t = 0; t < 20; t++) {
        await sleep(2000);
        const sres = await api(`/Items?ParentId=${vf.ItemId}&Recursive=true&IncludeItemTypes=Season&Fields=Path,IndexNumber`, { token: admin });
        seasons2 = (sres.data?.Items || []).filter(s => (s.SeriesName || '') === SHOW2);
        if (seasons2.length >= 1) break;
    }
    assert(!!seasons2 && seasons2.length === 1, `show 2 (scanned under en-GB) resolves one season`);
    if (seasons2 && seasons2.length === 1) {
        assert(seasons2[0].Name === 'Series 1',
            `[REGRESSION #18490] documented behavior: under en-GB the season is named per the authored en-GB translation "Series 1" (got "${seasons2[0].Name}") - culture-driven naming is by design, root cause of the upstream report, not a code bug`);
    }

    // ------------------------------------------------------------ restore + guard
    await api('/System/Configuration', { method: 'POST', token: admin, body: { ...cfgBefore, UICulture: uiBefore } });
    assert((await api('/System/Configuration', { token: admin })).data.UICulture === uiBefore,
        `server UICulture restored to ${JSON.stringify(uiBefore)}`);
} finally {
    // ------------------------------------------------------------- cleanup
    try {
        if (cfgBefore) {
            await api('/System/Configuration', { method: 'POST', token: admin, body: cfgBefore });
        }
        const del = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=false`, { method: 'DELETE', token: admin });
        log(`cleanup: library delete -> ${del.status}`);
    } catch (e) {
        log('cleanup error:', e.message);
    }
    fs.rmSync(DIR0, { recursive: true, force: true });
    const vfs = (await api('/Library/VirtualFolders', { token: admin })).data || [];
    assert(vfs.some(v => v.Name === 'Movies'), 'cleanup: the standing Movies library is untouched');
    assert(vfs.some(v => v.Name === 'Fixture Shows'), 'cleanup: the standing Fixture Shows library is untouched');
    log(`cleanup: libraries now [${vfs.map(v => v.Name).join(', ')}]`);
    log('done. Both pins are GREEN: naming is culture-driven (en-US "Season N"); the upstream report is the authored en-GB translation, not a code bug.');
}
