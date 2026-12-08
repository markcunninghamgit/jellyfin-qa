// Upstream issue jellyfin#18205: "API regression: no longer have date
// info for individual versions of media" (W4-1, wave 4).
//
// Since the 12.x version-grouping rework, a multi-version movie is ONE
// item whose versions are MediaSources. MediaSourceInfo carries NO
// date information at all - only the item-level DateCreated remains -
// so "which version arrived when" is no longer answerable via the API
// (duplicate-finding scripts, per-version Recently-Added).
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, 13.0.0,
// container 94cecde9f32b, probed 2026-12-08): a folder-per-movie with
// two alternate versions ("... - 480p.mkv" copied a second before
// "... - 1080p.mkv") resolves to ONE movie with 2 MediaSources; both
// sources (GET /Items Fields=MediaSources AND POST PlaybackInfo)
// contain zero date keys - no DateCreated, no added date - while the
// item itself has DateCreated.
//
// THE CONTRACT pinned here: every MediaSource of a library item
// exposes the per-version DateCreated (the version item's own date
// added). RED pins ([ISSUE #18205]) FLIPPED GREEN 2026-12-08 on the
// dev13 image built from server my-build@e07ec71fbd (fix 2a98221647):
// each source has a DateCreated and the two crafted versions keep their
// distinct arrival order (480p older than 1080p). Verified x2. GREEN pins: the versions
// group as MediaSources with their short names (the #18306-guarded
// label machinery), the item-level DateCreated exists, and cleanup
// restores the library.
//
// Fix: branch issue-18205-version-date-info @ 2a98221647 - MediaSourceInfo gains a
// nullable DateCreated, populated in BaseItem.GetVersionInfo from the
// version item's own DateCreated (channel/live sources stay null).
//
// Setup: two copies of testvideo as alternate versions in a
// RUN-suffixed folder-per-movie, created ~1s apart (distinct file
// creation times => distinct per-version DateCreated under the default
// use-file-creation-time date-added mode). Self-cleaning: start-of-run
// sweep + finally-block rescan. testvideo is only ever READ.
//
// Usage: node features/library/api/version-date-info-test.mjs [port|url]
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
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const FOLDER = `VerDate18205-${RUN} (2010)`;
const DIR = path.join(MEDIA, FOLDER);

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `verdate-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `verdate-${RUN}` };

// sweep crashed-run leftovers
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('VerDate18205-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover "${entry}"`);
    }
}
const findMine = () => api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${RUN}&Fields=Path,MediaSources,DateCreated`, admin)
    .then(r => (r.data?.Items || []).find(x => (x.Path || '').includes(FOLDER)) || null);
await api('/Library/Refresh', { method: 'POST', ...admin });
for (let i = 0; i < 20 && await findMine(); i++) await sleep(2000);
assert(!(await findMine()), 'start-of-run sweep: no leftover VerDate18205 items from crashed runs');

// craft: 480p first, 1080p a second later => distinct creation times
fs.mkdirSync(DIR, { recursive: true });
fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${FOLDER} - 480p.mkv`));
await sleep(1100);
fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, `${FOLDER} - 1080p.mkv`));

await api('/Library/Refresh', { method: 'POST', ...admin });
let item = null;
for (let i = 0; i < 30 && !item; i++) { await sleep(2000); item = await findMine(); }
assert(!!item, `scan picks up the crafted two-version movie (folder "${FOLDER}")`);

try {
    const sources = item.MediaSources || [];
    assert(sources.length === 2,
        `the two files group as alternate versions (MediaSources: ${sources.length}, want 2)`);
    assert(sources.some(s => s.Name === '480p') && sources.some(s => s.Name === '1080p'),
        `the version sources keep their short names (got [${sources.map(s => s.Name).join(', ')}] - the #18306 label machinery)`);
    assert(!!item.DateCreated,
        `the item itself still exposes its DateCreated (${item.DateCreated}) - regression guard`);

    const byName = Object.fromEntries(sources.map(s => [s.Name, s]));

    // --------------------------- the #18205 contract (RED until the fix ships)
    assert(sources.every(s => !!s.DateCreated),
        `[ISSUE #18205] every MediaSource exposes the version's own DateCreated (got ${sources.map(s => `${s.Name}:${s.DateCreated ?? 'none'}`).join(', ')} - no date info at all pre-fix, so "which version arrived when" is unanswerable via the API; flips GREEN when the fix image ships)`);
    assert(new Date(byName['480p'].DateCreated).getTime() < new Date(byName['1080p'].DateCreated).getTime(),
        `[ISSUE #18205] the versions keep their arrival order in their per-source dates (480p crafted a second before 1080p; got 480p=${byName['480p'].DateCreated} 1080p=${byName['1080p'].DateCreated}; flips GREEN when the fix image ships)`);

    // PlaybackInfo carries the same per-source info (the playback-side view)
    const pbi = await api(`/Items/${item.Id}/PlaybackInfo`, { method: 'POST', ...admin, body: {} });
    const pbiSources = pbi.data?.MediaSources || [];
    assert(pbiSources.length === 2 && pbiSources.every(s => !!s.DateCreated),
        `[ISSUE #18205] PlaybackInfo MediaSources also expose DateCreated (got ${pbiSources.map(s => `${s.Name}:${s.DateCreated ?? 'none'}`).join(', ')}; flips GREEN when the fix image ships)`);
} finally {
    // ------------------------------------------------------------- cleanup
    fs.rmSync(DIR, { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) { await sleep(2000); left = await findMine() ? 1 : 0; }
    log(left === 0 ? 'cleanup: crafted movie gone after rescan (library pristine)' : 'cleanup WARNING: item still listed after rescan');
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18205] pins are red until the fix image ships).' : 'All pins green.'}`);
