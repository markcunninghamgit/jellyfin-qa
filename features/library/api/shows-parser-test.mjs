// Upstream issue cluster jellyfin#18379 + #18792 + #18522 + #18793:
// episode/season parsing (W3-12, wave 3).
//
// Four reported parser bugs, all REPRODUCED on the pre-fix 13.0 line
// (jellyfin-dev13 @ :8097, 13.0.0, container 3f580f6c6d62, probed
// 2026-12-08 with throwaway Shows + Mixed libraries under the /cache
// mount):
//
//  - #18379: "Community/Season 1/02 - Spanish 101.mkv" parsed the
//    trailing TITLE number via the anything_102 expression: S1E1
//    (season 1, episode 01 read out of "Spanish 101") instead of
//    episode 2.
//  - #18792: the series folder "UCwD6cBY-5-83mnhYyzwEloQ" (a YouTube
//    channel id containing "-5-83") had the bare "([0-9]+)-([0-9]+)"
//    expression read the FOLDER name: every file inside merged into
//    ONE episode "S5E83" with the files as alternate versions
//    (observed: 1 episode item with 2 MediaSources) instead of two
//    separate unnumbered episodes.
//  - #18522: "The A-Team (1983)/The A-Team - Season 1/..." produced
//    TWO seasons for the series - a virtual "Season 1" (from the
//    episode's S01E01 tag) plus an orphaned unnumbered physical
//    "The A-Team - Season 1" folder season - because the season
//    folder's series prefix omits the series folder's "(1983)"
//    disambiguation year.
//  - #18793: in a Mixed movies-and-shows library, "Some Show/Some
//    Show S01E01.mkv" + "S02E01.mkv" (episode files directly in the
//    series folder, no season folders, no nfo) resolved as TWO
//    separate Movie items and no Series - SeriesResolver.
//    IsSeriesFolder checked VideoResolver.IsVideoFile on the SERIES
//    FOLDER PATH instead of the child file's full name.
//
// RED pins ([ISSUE ...]) FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@07698c7870 (fix 418be62caf merged): all 4
// cluster rows green - [#18379] "02 - Spanish 101.mkv" is episode 2 of
// Season 1; [#18792] the channel-id folder's two videos are two
// separate episodes with no inherited numbers; [#18522] the A-Team
// season folder does not spawn a duplicate season; [#18793] the mixed
// library detects "Some Show" as a series with both episodes. Verified
// green x3 consecutive (the first post-swap run hit a cold-scan
// linkage lag - Sundefined/Eundefined - clean on every rerun).
// GREEN pins: both throwaway libraries
// are created and scanned, the series items exist, and cleanup removes
// everything (both virtual folders + the staged media dirs + item
// rows; the Movies library is never touched - the staged trees live
// under jellyfin-data13/cache, outside /media).
//
// Fix: branch issue-18379-episode-parser @ 418be62caf (off
// upstream/master b872d73030): a new leading "NN - Title" Kodi
// expression runs before anything_102 (#18379); the "1-12" expression
// is anchored to the final path segment (#18792); SeasonPathParser
// also strips the parent series name without its trailing "(year)"
// (#18522); SeriesResolver checks the child file name (#18793). Unit
// tests: 709 Jellyfin.Naming.Tests pass incl. the pinned
// "1-12 - The Woman" and "anything_102" guard rows.
//
// Usage: node features/library/api/shows-parser-test.mjs [port|url]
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
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media (Movies library - NEVER touched for writes)
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const SHOWS_DIR = `qa-shows-${RUN}`;
const MIXED_DIR = `qa-mixed-${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `showsp-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `showsp-${RUN}` };

// --------------------------------------------------- sweep crashed-run state
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-shows-') || (vf.Name || '').startsWith('qa-mixed-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-shows-') || d.startsWith('qa-mixed-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------- craft
const cp = (dst) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), dst); // testvideo only READ
};
const S = path.join(CACHE, SHOWS_DIR);
cp(path.join(S, 'Community', 'Season 1', '02 - Spanish 101.mkv'));                                  // #18379
cp(path.join(S, 'UCwD6cBY-5-83mnhYyzwEloQ', 'aXZF1RrY9U8.mp4'));                                    // #18792
cp(path.join(S, 'UCwD6cBY-5-83mnhYyzwEloQ', 'bsTLMkA7hyc.mp4'));
cp(path.join(S, 'The A-Team (1983)', 'The A-Team - Season 1', 'The A-Team (1983) - S01E01 - Pilot.mkv')); // #18522
const M = path.join(CACHE, MIXED_DIR);
cp(path.join(M, 'Some Show', 'Some Show S01E01.mkv'));                                             // #18793
cp(path.join(M, 'Some Show', 'Some Show S02E01.mkv'));

// ------------------------------------------------------- create libraries
let r = await api(`/Library/VirtualFolders?name=${SHOWS_DIR}&collectionType=tvshows&paths=${encodeURIComponent(`/cache/${SHOWS_DIR}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
assert(r.status === 204, `throwaway Shows library created (got ${r.status})`);
r = await api(`/Library/VirtualFolders?name=${MIXED_DIR}&collectionType=mixed&paths=${encodeURIComponent(`/cache/${MIXED_DIR}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
assert(r.status === 204, `throwaway Mixed library created (got ${r.status})`);

let showsLib = null, mixedLib = null;
for (let i = 0; i < 30 && (!showsLib || !mixedLib); i++) {
    await sleep(2000);
    const vfs = (await api('/Library/VirtualFolders', admin)).data || [];
    showsLib = vfs.find(v => v.Name === SHOWS_DIR);
    mixedLib = vfs.find(v => v.Name === MIXED_DIR);
}
assert(!!showsLib && !!mixedLib, 'both throwaway libraries are listed in /Library/VirtualFolders');

const libItems = async (lib, types) => api(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=${types}&Fields=Path,IndexNumber,ParentIndexNumber,MediaSources,SeriesId`, admin)
    .then(x => x.data?.Items || []);

try {
    // ------------------------ wait for the scans to produce the series rows
    let showsItems = [];
    for (let i = 0; i < 45 && showsItems.filter(x => x.Type === 'Series').length < 3; i++) {
        await sleep(2000);
        showsItems = await libItems(showsLib, 'Series,Season,Episode');
    }
    const series = showsItems.filter(x => x.Type === 'Series');
    assert(series.length === 3,
        `the Shows library resolves the three series (Community, the channel-id folder, The A-Team; got ${series.map(s => s.Name).join(', ')})`);

    // ------------------------------------------- #18379: number in the title
    const community = series.find(s => s.Name === 'Community');
    assert(!!community, 'the Community series exists');
    const communityEp = showsItems.find(x => x.Type === 'Episode' && (x.Path || '').includes('Spanish 101'));
    assert(!!communityEp, 'the Spanish-101 episode file resolves to an Episode item');
    assert(communityEp.ParentIndexNumber === 1,
        `the episode sits in Season 1 (the season folder; got S${communityEp.ParentIndexNumber})`);
    assert(communityEp.IndexNumber === 2,
        `[ISSUE #18379] "02 - Spanish 101.mkv" is EPISODE 2 of Season 1 (got E${communityEp.IndexNumber} - the anything_102 expression read the trailing title number "101" as 1x01; flips GREEN when the fix image ships)`);

    // ---------------------------- #18792: folder-name numbers do not leak
    const channel = series.find(s => (s.Name || '').startsWith('UCwD6cBY'));
    assert(!!channel, 'the channel-id series folder resolves to a Series');
    const channelEps = showsItems.filter(x => x.Type === 'Episode' && (x.Path || '').includes('UCwD6cBY'));
    assert(channelEps.length === 2,
        `[ISSUE #18792] the two video files inside the channel-id folder are TWO SEPARATE episodes (got ${channelEps.length} - pre-fix they merge into one S5E83 episode with the files as alternate versions because the "-5-83" in the FOLDER name is parsed; flips GREEN when the fix image ships)`);
    assert(channelEps.every(e => !e.ParentIndexNumber && !e.IndexNumber),
        `[ISSUE #18792] the episodes carry NO season/episode numbers (got ${channelEps.map(e => `S${e.ParentIndexNumber}E${e.IndexNumber}`).join(', ')} - the folder-name numbers must not become the episodes' numbers; flips GREEN when the fix image ships)`);
    assert(channelEps.every(e => (e.MediaSources || []).length === 1),
        `[ISSUE #18792] each episode has exactly one media source (no merged versions; got ${channelEps.map(e => (e.MediaSources || []).length).join(', ')}; flips GREEN when the fix image ships)`);

    // --------------------------------- #18522: one season, not two
    const aTeam = series.find(s => (s.Name || '').includes('A-Team'));
    assert(!!aTeam, 'the A-Team series exists');
    const aTeamSeasons = showsItems.filter(x => x.Type === 'Season' && x.SeriesId === aTeam.Id);
    assert(aTeamSeasons.length === 1,
        `[ISSUE #18522] the A-Team series has EXACTLY ONE season (got ${aTeamSeasons.length}: [${aTeamSeasons.map(s => `"${s.Name}" (S${s.IndexNumber})`).join(', ')}] - the season folder "The A-Team - Season 1" (series prefix without the series folder's "(1983)" year) spawns a duplicate unnumbered season next to the virtual Season 1; flips GREEN when the fix image ships)`);
    assert(aTeamSeasons[0].IndexNumber === 1,
        `the surviving season is Season 1 (got S${aTeamSeasons[0].IndexNumber} - holds before and after the fix: the virtual Season 1 is numbered 1 pre-fix, the single physical season is numbered 1 post-fix)`);

    // -------------------------------------- #18793: mixed-library series
    let mixedItems = [];
    for (let i = 0; i < 45; i++) {
        mixedItems = await libItems(mixedLib, 'Series,Season,Episode,Movie,Video');
        if (mixedItems.length >= 2 && mixedItems.some(x => x.Type === 'Series')) break;
        if (mixedItems.filter(x => x.Type === 'Movie' || x.Type === 'Video').length >= 2) break;
        await sleep(2000);
    }
    const mixedSeries = mixedItems.filter(x => x.Type === 'Series');
    assert(mixedSeries.length === 1,
        `[ISSUE #18793] the mixed movies-and-shows library detects "Some Show" as a SERIES (episode files directly in the series folder, no season folders; got ${mixedSeries.length} series and items [${mixedItems.map(i => `${i.Type}:${i.Name}`).join(', ')}] - pre-fix the episodes resolve as separate Movies because SeriesResolver.IsSeriesFolder checked the folder path instead of the child file; flips GREEN when the fix image ships)`);
    const mixedEps = mixedItems.filter(x => x.Type === 'Episode');
    assert(mixedEps.length === 2,
        `[ISSUE #18793] the series has BOTH episode files as episodes (got ${mixedEps.length}; flips GREEN when the fix image ships)`);
} finally {
    // ------------------------------------------------------------- cleanup
    for (const name of [SHOWS_DIR, MIXED_DIR]) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    }
    fs.rmSync(path.join(CACHE, SHOWS_DIR), { recursive: true, force: true });
    fs.rmSync(path.join(CACHE, MIXED_DIR), { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });

    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    assert(vfsEnd.every(v => v.Name !== SHOWS_DIR && v.Name !== MIXED_DIR),
        'cleanup: both throwaway virtual folders are removed (only the Movies library remains)');

    const leftover = (await api(`/Items?IncludeItemTypes=Series,Season,Episode&Recursive=true&SearchTerm=${SHOWS_DIR}`, admin)).data?.Items || []
        .concat((await api(`/Items?IncludeItemTypes=Series,Season,Episode,Movie&Recursive=true&SearchTerm=${MIXED_DIR}`, admin)).data?.Items || []);
    assert(leftover.length === 0,
        `cleanup: no staged items remain in the library (${leftover.length} found)`);
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE ...] pins are red until the fix image ships).' : 'All pins green.'}`);
