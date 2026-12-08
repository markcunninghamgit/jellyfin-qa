// Upstream issue jellyfin#18077: "Library scanning ignores source paths that
// have hidden (dot) directories".
//
// Since v12 (upstream PR #14724 moved the ignore patterns ahead of the
// top-level-folder exemption in CoreResolutionIgnoreRule), the generic
// Unix-hidden glob "**/.*" swallows every dot-named directory directly under
// a library root: media in a source folder like ".jellyfin_movies" (the
// reporter's case) disappears from the library and rescans never bring it
// back. Pre-v12 the top-level exemption ran first, so top level dot-dirs
// scanned like any other folder.
//
// REPRODUCED on the my-build 13.0 line (jellyfin-dev13 @ :8097, server
// b3920edb15/7f108fd8af, pre-fix): `.hiddentest-*/hiddenmovie.mkv` next to a
// control `visibletest-*/visiblemovie.mkv` - the control resolves, the
// dot-dir item is completely absent. NO partial state: no Movie, no Folder,
// no row of any kind carries the hidden path (the resolver drops it before
// item creation).
//
// FIX: branch issue-18077-hidden-dir-scan @ 76f62126a8 (off upstream/master
// b872d73030) - IgnorePatterns gains ShouldIgnore(path, ignoreHiddenFiles)
// (one-argument behavior unchanged) and CoreResolutionIgnoreRule exempts
// dot-named TOP LEVEL DIRECTORIES from the generic hidden glob only.
//
// CONTRACT pinned here (deliberately narrow - do not widen it):
//   - a dot-named TOP LEVEL directory is a library source the user pointed
//     the library at: it must scan like any other folder ([ISSUE #18077]
//     pin below, FLIPPED GREEN 2026-12-08 on the final dev13 image, server
//     my-build@883d4e7594: 76f62126a8 + the narrowed exemption 00c4d31de0 -
//     the first version of the fix also leaked nested dot-dirs into the
//     parent folder's movie resolution and broke this spec's control row;
//     the direct-child check restored movie-folder naming);
//   - KNOWN junk locations (".actors", ".wd_tv", ".zfs", ".@__thumb",
//     ".grab", "subs", "metadata", "lost+found", ...) stay ignored even at
//     the top level (".actors" row);
//   - dot-named directories NESTED inside a movie folder keep being ignored;
//   - the ignored paths leave NO partial state (no item row anywhere).
//
// Setup: copies of testvideo into uniquely-suffixed folders under the Movies
// library root (host path jellyfin-data/media, container /media), then a
// library scan. Self-cleaning: a start-of-run sweep removes leftovers from
// crashed runs, and the finally block deletes every folder it created and
// rescans. testvideo is only ever READ (cp source).
//
// Usage: node features/library/api/hidden-dir-scan-test.mjs [port|url]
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
const VISIBLE = `visibletest-${RUN}`;
const HIDDEN = `.hiddentest-${RUN}`;
const JUNK = '.actors';
const NESTED = '.nested';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'hidden-dir-scan-test',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const H = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'hidden-dir-scan-test' };

// ------------------------------------------------------------ sweep leftovers
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('visibletest-') || entry.startsWith('.hiddentest-') || entry === JUNK) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover "${entry}"`);
    }
}

// ---------------------------------------------------------------- craft media
const folders = {
    [VISIBLE]: 'visiblemovie.mkv', // control: plain directory
    [HIDDEN]: 'hiddenmovie.mkv', // the #18077 case: top level dot-directory
    [JUNK]: 'actorsmovie.mkv', // known junk location, dot-named, top level
    [path.join(VISIBLE, NESTED)]: 'nestedmovie.mkv' // dot-directory nested inside a movie folder
};
for (const [dir, file] of Object.entries(folders)) {
    fs.mkdirSync(path.join(MEDIA, dir), { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(MEDIA, dir, file));
}
log(`crafted control "${VISIBLE}/", dot-dir "${HIDDEN}/", junk "${JUNK}/", nested "${VISIBLE}/${NESTED}/"`);

try {
    // ----------------------------------------------------------------- scan
    await api('/Library/Refresh', { method: 'POST', ...H });
    let control = null;
    for (let i = 0; i < 30 && !control; i++) {
        await sleep(3000);
        const res = await api(`/Items?recursive=true&searchTerm=${VISIBLE}&includeItemTypes=Movie&fields=Path`, H);
        control = (res.data.Items || []).find(x => (x.Path || '').includes(VISIBLE));
    }
    assert(!!control, `scan picks up the control item in "${VISIBLE}/" (scan ran and folder is scanned)`);

    // Full-movie inventory with paths - every pin below derives from it.
    const all = await api('/Items?recursive=true&includeItemTypes=Movie&fields=Path', H);
    const movies = all.data.Items || [];
    const paths = movies.map(i => i.Path || '');
    log(`movies after scan: ${movies.map(m => m.Name).join(', ')}`);

    // The control must not have swallowed its nested dot-dir into an
    // alternate-version group: it is the plain video file.
    assert(paths.some(p => p === `/media/${VISIBLE}/visiblemovie.mkv`),
        `control resolves to its own video file (/media/${VISIBLE}/visiblemovie.mkv)`);

    // GREEN: baseline library intact (scan did not drop pre-existing items).
    for (const base of ['testvideo', 'longvideo', 'TheHumanEquationFinal']) {
        assert(movies.some(m => m.Name === base), `baseline item "${base}" still present (${movies.length} movies)`);
    }

    // RED until the fix ships (post-fix contract): the top level dot-directory
    // is a library source and must scan like any other folder.
    const hiddenPaths = paths.filter(p => p.includes(HIDDEN));
    assert(hiddenPaths.length >= 1,
        `[ISSUE #18077] media inside the top level dot-directory "${HIDDEN}/" appears in the library (got ${hiddenPaths.length} items - RED on pre-fix images, flips GREEN when the fix image is rebuilt)`);

    // GREEN (holds before AND after the fix): no partial state - the ignored
    // paths leave no trace at all, so nothing else may reference them either.
    const foldersRes = await api('/Items?recursive=true&includeItemTypes=Folder&fields=Path', H);
    const folderPaths = (foldersRes.data.Items || []).map(i => i.Path || '');
    assert(!folderPaths.some(p => p.includes(HIDDEN)),
        `no partial state: no Folder item for "${HIDDEN}" either ([${folderPaths.join(', ')}])`);

    // GREEN: known junk locations stay ignored even at the top level.
    assert(!paths.some(p => p.includes(JUNK)),
        `known location "${JUNK}/" stays ignored even as a top level directory (narrow-contract guard)`);

    // GREEN: dot-directories nested inside a movie folder keep being ignored.
    assert(!paths.some(p => p.includes(NESTED)),
        `nested dot-directory "${VISIBLE}/${NESTED}/" stays ignored (dot-dirs only scan at the top level)`);
} finally {
    // -------------------------------------------------------------- cleanup
    for (const dir of Object.keys(folders)) {
        fs.rmSync(path.join(MEDIA, dir), { recursive: true, force: true });
    }
    await api('/Library/Refresh', { method: 'POST', ...H });
    let gone = false;
    for (let i = 0; i < 15 && !gone; i++) {
        await sleep(3000);
        const res = await api(`/Items?recursive=true&searchTerm=${VISIBLE}&includeItemTypes=Movie`, H);
        gone = (res.data.Items || []).length === 0;
    }
    assert(gone, 'cleanup: control item gone after folder removal + rescan');
    log('cleanup done (all crafted folders removed, library rescanned)');
}

log(`done. ${process.exitCode ? 'FAILURES above.' : 'All pins green ([ISSUE #18077] pin green on the issue-18077-hidden-dir-scan fix: 76f62126a8 + 00c4d31de0).'}`);
