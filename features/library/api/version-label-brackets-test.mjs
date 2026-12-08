// Upstream issue jellyfin#18306: "Shared version prefix is not removed
// when brackets are used" (W3-9, wave 3).
//
// 12.x shortens alternate-version labels by removing the prefix shared by
// all sibling files (BaseItem.GetCommonVersionPrefix / GetMediaSourceName,
// landed upstream 2026-06 in "Derive version-aware media source names").
// But when the versions diverge exactly where one of them continues with
// a version delimiter - the reporter's case, "… UPC 085391259329 - 480p"
// vs "… UPC 085391259329 [Fullscreen] - 480p" (they differ at '-'/'[') -
// the common prefix ends with a trailing SPACE and the retreat logic
// walks past that boundary back to the earlier structural delimiter
// (the '-' after the movie name), so the shared "UPC 085391259329" token
// leaks into EVERY label. The no-bracket control ("… UPC 031398285151 -
// 1080p" vs "… UPC 031398285151 - Extended Version - 1080p") works
// because its common prefix extends past the UPC to the shared " - ".
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, 13.0.0, probed
// 2026-12-08): bracket case labels stay in full ("UPC 085391259329 -
// 480p" / "UPC 085391259329 [Fullscreen] - 480p") while the control case
// correctly shortens to "1080p" / "Extended Version - 1080p".
//
// THE CONTRACT pinned here (deliberately narrow - the fix must not
// overstrip):
//   - [ISSUE #18306] FLIPPED GREEN 2026-12-08 on the dev13 image built
//     from server my-build@a8e407e4cd (fix 3be5652693): when the common
//     prefix ends at a token boundary the versions share (trailing space)
//     and a version continues with a version delimiter right after the
//     divergence point, the cut happens at that boundary - the bracket
//     case shortens to "480p" / "[Fullscreen] - 480p". Verified x2.
//   - GREEN before AND after: the no-bracket control case shortens
//     ("1080p" / "Extended Version - 1080p").
//   - GREEN before AND after (documented design, must not regress): a
//     shared space-separated descriptor token stays in the labels when
//     the versions diverge mid-token - the "2160p" case keeps
//     "2160p HDR" / "2160p SDR" - and the mid-word case keeps whole words
//     ("Greyscale" / "Greyish", never sliced to "Gre...").
//
// Fix: branch issue-18306-version-label-brackets @ 3be5652693 - in
// BaseItem.GetCommonVersionPrefix, before the structural-delimiter
// retreat: when the common prefix ends with a space and at least one
// version continues with a version delimiter at the divergence point, the
// divergence itself sits at a token boundary, so the prefix is trimmed at
// that trailing space and returned (the maximal shared part is stripped
// while each version's remaining suffix stays whole).
//
// Setup: four folder-per-movie folders (RUN-suffixed) each holding two
// copies of testvideo named with the version suffix pattern under test;
// scan; read MediaSources[].Name (the version-selector labels) via
// GET /Items (Fields=MediaSources) and POST PlaybackInfo. Self-cleaning:
// start-of-run sweep + finally-block rescan. testvideo is only ever READ
// (cp source).
//
// Usage: node features/library/api/version-label-brackets-test.mjs [port|url]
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
const BASE = `VerLabels18306-${RUN}`;

// (folder name, [file suffix after "<folder>"], expected labels, label)
const CASES = [
    {
        key: 'bracket',
        folder: `${BASE} PureCountry (2010)`,
        suffixes: [' - UPC 085391259329 - 480p', ' - UPC 085391259329 [Fullscreen] - 480p'],
        expected: ['480p', '[Fullscreen] - 480p'],
        note: 'the #18306 case: divergence at a version delimiter, bracket in one version'
    },
    {
        key: 'control',
        folder: `${BASE} Twilight (2010)`,
        suffixes: [' - UPC 031398285151 - 1080p', ' - UPC 031398285151 - Extended Version - 1080p'],
        expected: ['1080p', 'Extended Version - 1080p'],
        note: "the issue's known-good control: shared UPC stripped without brackets"
    },
    {
        key: 'descriptor',
        folder: `${BASE} Descriptor (2010)`,
        suffixes: [' - 2160p HDR', ' - 2160p SDR'],
        expected: ['2160p HDR', '2160p SDR'],
        note: 'documented design boundary: a shared space-separated descriptor token STAYS in the labels (fix must not overstrip)'
    },
    {
        key: 'midword',
        folder: `${BASE} Midword (2010)`,
        suffixes: [' - Greyscale', ' - Greyish'],
        expected: ['Greyscale', 'Greyish'],
        note: 'documented design boundary: mid-word divergence keeps whole words in the labels'
    }
];

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `verlabels-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `verlabels-${RUN}` };

// sweep crashed-run leftovers
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('VerLabels18306-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover "${entry}"`);
    }
}
const findMine = () => api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${BASE}&Fields=Path,MediaSources`, admin)
    .then(r => (r.data?.Items || []).filter(x => (x.Path || '').includes(BASE)));
await api('/Library/Refresh', { method: 'POST', ...admin });
for (let i = 0; i < 20 && (await findMine()).length > 0; i++) await sleep(2000);
assert((await findMine()).length === 0, 'start-of-run sweep: no leftover VerLabels18306 items from crashed runs');

// ------------------------------------------------------------ craft + scan
for (const c of CASES) {
    const dir = path.join(MEDIA, c.folder);
    fs.mkdirSync(dir, { recursive: true });
    for (const sfx of c.suffixes) {
        fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dir, `${c.folder}${sfx}.mkv`));
    }
}
await api('/Library/Refresh', { method: 'POST', ...admin });
let items = [];
for (let i = 0; i < 30 && items.length < CASES.length; i++) {
    await sleep(2000);
    items = await findMine();
}
assert(items.length === CASES.length,
    `scan picks up all ${CASES.length} crafted movies (found ${items.length})`);

try {
    for (const c of CASES) {
        const item = items.find(x => (x.Path || '').includes(c.folder));
        assert(!!item, `movie for case "${c.key}" found (${c.folder})`);

        // grouping: the two files must be alternate versions of ONE item
        const ms = item.MediaSources || [];
        assert(ms.length === 2,
            `case "${c.key}": the two files group as alternate versions (MediaSources: ${ms.length}, want 2)`);

        const names = ms.map(m => m.Name).sort();
        log(`case "${c.key}": labels [${names.join(' | ')}] (${c.note})`);

        // PlaybackInfo (the version selector path) mirrors MediaSources names
        const pbi = await api(`/Items/${item.Id}/PlaybackInfo`, { method: 'POST', ...admin, body: {} });
        const pbiNames = (pbi.data?.MediaSources || []).map(m => m.Name).sort();
        assert(JSON.stringify(pbiNames) === JSON.stringify(names),
            `case "${c.key}": PlaybackInfo carries the same version labels (PBI [${pbiNames.join(' | ')}] vs [${names.join(' | ')}])`);

        const want = [...c.expected].sort();
        if (c.key === 'bracket') {
            assert(JSON.stringify(names) === JSON.stringify(want),
                `[ISSUE #18306] bracket case: the shared prefix is removed from the version labels (got [${names.join(' | ')}], want [${want.join(' | ')}] - the shared "UPC 085391259329" leaks into every label because the versions diverge at a version delimiter; flips GREEN when the fix image ships)`);
        } else {
            assert(JSON.stringify(names) === JSON.stringify(want),
                `case "${c.key}" (${c.note}): labels stay [${want.join(' | ')}] (got [${names.join(' | ')}])`);
        }
    }
} finally {
    // ------------------------------------------------------------- cleanup
    for (const c of CASES) {
        fs.rmSync(path.join(MEDIA, c.folder), { recursive: true, force: true });
    }
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) { await sleep(2000); left = (await findMine()).length; }
    log(left === 0 ? 'cleanup: crafted movies gone after rescan (library pristine)' : `cleanup WARNING: ${left} items still listed after rescan`);
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18306] pin is red until the fix image ships).' : 'All pins green.'}`);
