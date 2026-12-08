// Upstream issue jellyfin#17908: "Date Added resets when an existing media
// item is replaced with a new file path" (W3-7, wave 3).
//
// Replacing a movie's backing file with a version that has a DIFFERENT
// filename/extension (the Radarr/Sonarr quality-upgrade workflow) resolves
// as a brand-new item at the new path: the old item is deleted by the scan
// and the new one runs through ResolverHelper.EnsureDates, which stamps it
// with the current time as DateAdded - even when "Use date scanned into the
// library" is configured (13.0 flag: UseFileCreationTimeForDateAdded =
// false, server-level via /System/Configuration/Metadata). The old movie
// jumps to the front of Recently Added. A same-path replacement keeps the
// item (and its DateAdded) - that row is the control.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, container
// 508ca8e1fada, 13.0.0, probed 2026-12-08): folder-per-movie layout,
// date-scanned mode, DateAdded pinned to 2026-01-01 via the item editor,
// file replaced movieqa.mkv -> movieqa.mp4, rescan: the movie comes back
// with a NEW item id and DateCreated reset to the rescan time; it moves to
// the front of the DateCreated-DESC ordering. Same-path replacement row:
// DateCreated unchanged.
//
// GREEN pins: the scan/replacement machinery itself works (folder-named
// movie resolves, path switch is picked up, same-path replacement keeps
// the value, config flag round-trips), and cleanup restores everything.
// RED pins ([ISSUE #17908]) FLIPPED GREEN 2026-12-08 on the dev13
// image built from server my-build@83eb455105 (fix baf23f9054 merged):
// a media-file replacement that changes the path PRESERVES the movie's
// DateAdded (value + not-first-in-Recently-Added). Verified x2.
//
// Fix: branch issue-17908-date-added-replace @ baf23f9054 - in
// Folder.ValidateChildrenInternal2, when the scan removes a video whose
// folder also gained a newly-resolved video with the same name (same
// logical movie, new path) and the server is in date-scanned mode, the
// replacement inherits the removed item's DateCreated before CreateItems
// persists it.
//
// Self-cleaning: the metadata config flag is snapshotted and restored in
// a finally block, the crafted folder is deleted and rescanned away.
// testvideo is only ever READ (cp source).
//
// Usage: node features/library/api/date-added-replace-test.mjs [port|url]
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
const FOLDER = `dateaddqa-${RUN}`;
const DIR = path.join(MEDIA, FOLDER);
const OLD_DATE = '2026-01-01T00:00:00.000Z';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `dateadd-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `dateadd-a-${RUN}` };

// sweep crashed-run leftovers (folders + item rows)
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('dateaddqa-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover "${entry}"`);
    }
}
const findMine = () => api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${FOLDER}&Fields=Path,DateCreated`, admin)
    .then(r => (r.data?.Items || []).find(x => (x.Path || '').includes(FOLDER)) || null);
await api('/Library/Refresh', { method: 'POST', ...admin });
for (let i = 0; i < 20 && await findMine(); i++) await sleep(2000);
assert(!(await findMine()), `start-of-run sweep: no leftover dateaddqa items from crashed runs`);

// snapshot the server-level flag and switch to "use date scanned" mode
const metaBefore = await api('/System/Configuration/Metadata', admin);
assert(metaBefore.status === 200, `metadata config readable (got ${metaBefore.status})`);
const flagBefore = !!metaBefore.data?.UseFileCreationTimeForDateAdded;
log(`flag before: ${flagBefore} (true = file-ctime mode, false = date-scanned mode)`);
await api('/System/Configuration/Metadata', { method: 'POST', ...admin, body: { UseFileCreationTimeForDateAdded: false } });
const metaNow = await api('/System/Configuration/Metadata', admin);
assert(metaNow.data?.UseFileCreationTimeForDateAdded === false, 'date-scanned mode is active ("Use date scanned into the library")');

// ------------------------------------------------------------- craft + scan
fs.mkdirSync(DIR, { recursive: true });
fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movieqa.mkv'));
await api('/Library/Refresh', { method: 'POST', ...admin });
let item = null;
for (let i = 0; i < 30 && !item; i++) { await sleep(2000); item = await findMine(); }
assert(!!item, `scan picks up the crafted movie (folder "${FOLDER}")`);
assert(item.Name === FOLDER,
    `folder-per-movie convention: the item takes the folder name (got "${item.Name}")`);
assert(item.Path.endsWith('movieqa.mkv'), `the item is backed by the video file (path ${item.Path})`);
const idV0 = item.Id;

// pin an unambiguous OLD DateAdded through the item editor route
const dto = await api(`/Items/${item.Id}`, admin);
const upd = await api(`/Items/${item.Id}`, { method: 'POST', ...admin, body: { ...dto.data, DateCreated: OLD_DATE } });
assert(upd.status === 204, `item update sets DateCreated (got ${upd.status})`);
item = await findMine();
assert(item.DateCreated.startsWith('2026-01-01'), `DateAdded pinned to 2026-01-01 (got ${item.DateCreated})`);

try {
    // ------------------------------------------- the bug: path-changing replace
    fs.rmSync(path.join(DIR, 'movieqa.mkv'));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movieqa.mp4'));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let replaced = null;
    for (let i = 0; i < 40 && !replaced; i++) {
        await sleep(2000);
        replaced = await findMine();
        if (replaced && !replaced.Path.endsWith('.mp4')) replaced = null; // wait for the new file to back the item
    }
    assert(!!replaced && replaced.Path.endsWith('movieqa.mp4'),
        `the scan picks up the replacement file at the new path (path ${replaced?.Path ?? 'none'})`);

    // RED until the fix ships: the replacement keeps the movie's DateAdded.
    assert(replaced.DateCreated.startsWith('2026-01-01'),
        `[ISSUE #17908] a path-changing file replacement PRESERVES the movie's DateAdded (got ${replaced.DateCreated} - it is reset to the rescan time, pushing the old movie to the front of Recently Added; flips GREEN when the fix image ships)`);

    // RED until the fix ships: the replaced movie is NOT front-of Recently Added.
    const desc = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SortBy=DateCreated&SortOrder=Descending&Fields=DateCreated`, { ...admin, userId: admin.userId });
    const descNames = (desc.data?.Items || []).map(i => i.Name);
    assert(descNames[descNames.length - 1] === replaced.Name,
        `[ISSUE #17908] the replaced movie stays at its ORIGINAL Recently Added position, i.e. LAST in DateCreated-DESC (order: [${descNames.join(', ')}] - the replaced movie must not jump to the front; flips GREEN when the fix image ships)`);

    // ------------------------------------------------- control: same-path replace
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movieqa.mp4'));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let control = null;
    for (let i = 0; i < 20 && !control; i++) { await sleep(2000); control = await findMine(); }
    assert(!!control, `same-path replacement: the movie still resolves after a same-path file rewrite`);
    assert(control.DateCreated === replaced.DateCreated,
        `control: a SAME-path file replacement keeps DateAdded (issue's known-good row; got ${control.DateCreated}, was ${replaced.DateCreated})`);
} finally {
    // ------------------------------------------------------------- cleanup
    await api('/System/Configuration/Metadata', { method: 'POST', ...admin, body: { UseFileCreationTimeForDateAdded: flagBefore } });
    const metaEnd = await api('/System/Configuration/Metadata', admin);
    assert(metaEnd.data?.UseFileCreationTimeForDateAdded === flagBefore,
        `metadata config flag restored to its pre-run value (${flagBefore})`);

    fs.rmSync(DIR, { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) { await sleep(2000); left = await findMine() ? 1 : 0; }
    log(left === 0 ? 'cleanup: crafted movie gone after rescan (library pristine)' : 'cleanup WARNING: item still listed after rescan');
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #17908] pins are red until the fix image ships).' : 'All pins green.'}`);
