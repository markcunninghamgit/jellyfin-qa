// jellyfin#18787: alternate movie versions must be saved on every scan —
// not permanently lost to a FOREIGN KEY constraint failure.
//
// Contract pinned (clean path, GREEN today): a movie folder whose files
// group by version naming (folder name = primary name, quality/edition
// suffixes after " - ") scans into ONE movie with one MediaSource per
// version (named after the suffix, e.g. "1080p"/"720p"), PlaybackInfo
// offers every version for the version picker, no orphan second movie is
// created, and the scan log is free of "Error refreshing owned items".
//
// Naming rule also pinned: quality-suffixed copies dropped directly into
// the library ROOT do NOT group (VideoListResolver.GetVideosGroupedByVersion
// compares against the containing folder name) — they become separate
// movies. This is why the repro must use a per-movie folder.
//
// Root cause (reproduced live on this server, log evidence identical to the
// upstream report): while a movie directory is briefly resolved as a plain
// Folder (realtime monitor fires mid-copy, files don't group yet), the
// future alternate version is resolved as a CHILD MOVIE of that Folder and
// cached in LibraryManager's in-memory item cache. When the Folder is later
// removed, its BaseItems row is deleted and the child rows cascade
// (ParentId FK, ON DELETE CASCADE); if the child's cache entry is not
// purged (DeleteItemsUnsafeFast / a cancelled save skip the per-child cache
// eviction), a stale cached Video survives with ParentId pointing at the
// deleted Folder and no DB row. Every later scan then runs
// Video.RefreshMetadataForVersions: GetItemById(id) returns the stale Video
// so the re-parenting block is skipped, and the metadata refresh INSERTs
// the row with the dead ParentId → SQLite Error 19 'FOREIGN KEY constraint
// failed' → the alternate version is never saved; the movie keeps a single
// version and there is no version picker. Only a server restart (cache
// reset) recovers. Fix direction (mia03ther, in progress upstream): re-
// parent the cached alternate version to the primary's parent before it is
// saved.
//
// *** FLIPPED GREEN (2026-12-08) *** The assertions marked [ISSUE #18787]
// assert the CORRECT (post-fix) contract and are GREEN on the
// jellyfin-mybuild:dev13 image built from server my-build@b3920edb15 (fix
// e62dc32ffc "Re-parent cached alternate versions before refreshing
// metadata" is merged into the 13.0.0 my-build line). Do not "fix" this spec
// to match the old behavior; the comments next to them document the old
// failure surface.
//
// The stale-cache state needs the realtime-monitor race, so the spec
// reproduces its exact end state deterministically: it walks the folder
// through the plain-Folder phase via a normal scan (non-grouping sibling
// file), then deletes the Folder's BaseItems row directly in the server's
// SQLite database (PRAGMA foreign_keys=ON, one DELETE — children cascade),
// which is precisely what a cache-unpurged delete looks like to the
// in-memory cache. If the database is not reachable (spec running against
// a remote server), the bug-pin phase is SKIPPED, not failed.
//
// Setup: self-contained and self-cleaning. Each run creates a THROWAWAY
// per-movie folder (unique timestamped name) with copies of testvideo.mp4,
// scans after each on-disk change, and removes everything it created (media
// folder + library rescan; baseline movie list asserted at the end).
// testvideo is only ever READ (cp source); longvideo is never touched.
// Known transient: the [ISSUE #18787] phase intentionally leaves one stale
// in-memory cache entry per run (no DB row, invisible in listings, gone on
// the next server restart) — the bug itself makes it impossible to purge
// over REST, which is exactly why upstream calls for the re-parenting fix.
//
// Usage: node features/library/api/alt-versions-test.mjs
// (run from the jellyfin-qa repo root; needs the jellyfin-dev container up;
// the bug-pin phase additionally needs sudo sqlite3 on this host)

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const execFileP = promisify(execFile);

// Optional overrides for running against a throwaway server built from a
// fix branch (see jellyfin#18787 fix verification): TEST_BASE (URL),
// TEST_CONTAINER (docker name for log reads), TEST_MEDIA_DIR and TEST_DB
// (host-side bind paths). Defaults target the shared jellyfin-dev server.
if (process.env.TEST_BASE) {
    setBase(process.env.TEST_BASE);
    log(`using server at ${process.env.TEST_BASE}`);
}

const DEVICE = 'alt-versions-test';
const CONTAINER = process.env.TEST_CONTAINER || 'jellyfin-dev';
const FK_LOG_SIGNATURE = 'FOREIGN KEY constraint failed';

// Host-side server data layout (docker bind mounts of jellyfin-qa/jellyfin-data).
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MEDIA = process.env.TEST_MEDIA_DIR || path.join(REPO, 'jellyfin-data', 'media');
const DB = process.env.TEST_DB || path.join(REPO, 'jellyfin-data', 'config', 'data', 'jellyfin.db');

// Unique throwaway movie per run (fresh ids => no interference between runs).
const TITLE = `AltVersionSpec ${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
const FOLDER_NAME = `${TITLE} (2010)`;
const FOLDER = path.join(MEDIA, FOLDER_NAME);
const ALT_1080 = path.join(FOLDER, `${FOLDER_NAME} - 1080p.mp4`);
const ALT_720 = path.join(FOLDER, `${FOLDER_NAME} - 720p.mp4`);
const SRC = path.join(MEDIA, 'testvideo.mp4');
const SERVER_FOLDER = `/media/${FOLDER_NAME}`;

// Phase 3 uses its own FRESH folder: a scan never flips an already-grouped
// Movie back into a plain Folder, so the #18787 trigger needs a folder that
// has never grouped.
const TITLE2 = `${TITLE}b`;
const FOLDER2_NAME = `${TITLE2} (2010)`;
const FOLDER2 = path.join(MEDIA, FOLDER2_NAME);
const SERVER_FOLDER2 = `/media/${FOLDER2_NAME}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: DEVICE,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const token = auth.data.AccessToken;
const H = { token, deviceId: DEVICE, client: 'QALibrary' };

// ---------------------------------------------------------------- helpers

// Baseline movie list (must be identical again after the spec's teardown).
async function movieNames() {
    const res = await api('/Items?recursive=true&includeItemTypes=Movie&fields=Path', H);
    return res.data.Items.map(i => i.Name).sort();
}

// Query items by name fragment, with MediaSources attached.
async function findItems(fragment, fields = 'Path,MediaSources') {
    const res = await api(`/Items?recursive=true&searchTerm=${encodeURIComponent(fragment)}&fields=${fields}`, H);
    return res.data.Items;
}

// Trigger a library scan and wait until the expected item state appears.
// Retiggers the scan every 45s (concurrent scans can cancel each other).
async function scanUntil(expect, label, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    let lastRefresh = 0;
    while (Date.now() < deadline) {
        if (Date.now() - lastRefresh > 45000) {
            await api('/Library/Refresh', { method: 'POST', ...H });
            lastRefresh = Date.now();
        }
        await sleep(2000);
        const state = await expect();
        if (state) return state;
    }
    assert(false, `${label}: expected library state never appeared`);
    return null;
}

// Container log window since an ISO timestamp, or null when unavailable.
async function containerLogSince(iso) {
    try {
        const { stdout } = await execFileP('docker', ['logs', CONTAINER, '--since', iso]);
        return stdout;
    } catch {
        return null;
    }
}

const baseline = await movieNames();
assert(baseline.length > 0, `baseline movie list retrieved (${baseline.length} movies)`);

let bugPhaseRan = false;
try {
    // ============================================ phase 1: clean grouping
    fs.mkdirSync(FOLDER, { recursive: true });
    fs.copyFileSync(SRC, ALT_1080);
    fs.copyFileSync(SRC, ALT_720);
    log(`phase 1: crafted throwaway folder "${FOLDER_NAME}" (1080p + 720p copies of testvideo)`);

    const t1 = new Date(Date.now() - 1000).toISOString();
    const movie = await scanUntil(async () => {
        const items = await findItems(TITLE);
        const movies = items.filter(i => i.Type === 'Movie');
        return movies.length === 1 && (movies[0].MediaSources || []).length === 2 ? movies[0] : null;
    }, 'phase 1: one movie with two versions');
    if (movie) {
        assert(movie.Name === FOLDER_NAME, `version files group into ONE movie named after the folder ("${movie.Name}")`);
        const names = (movie.MediaSources || []).map(m => m.Name).sort();
        assert(JSON.stringify(names) === JSON.stringify(['1080p', '720p']),
            `the movie carries one MediaSource per version, named after the suffix (${names.join(', ')})`);
        const playbackInfo = await api(`/Items/${movie.Id}/PlaybackInfo`, { method: 'POST', ...H, body: { UserId: auth.data.User.Id } });
        assert(playbackInfo.status === 200, `PlaybackInfo returns 200 (got ${playbackInfo.status})`);
        const msCount = (playbackInfo.data.MediaSources || []).length;
        assert(msCount === 2, `PlaybackInfo offers both versions for the version picker (got ${msCount})`);
        assert((playbackInfo.data.MediaSources || []).every(m => (m.Name || '') !== '' || m.Path !== ''),
            'each offered MediaSource identifies its version');
        const orphan = (await findItems(TITLE)).filter(i => i.Type === 'Movie');
        assert(orphan.length === 1, `no orphan second movie item is created (got ${orphan.length})`);
        const log1 = await containerLogSince(t1);
        if (log1 !== null) {
            assert(!log1.includes(`Error refreshing owned items for ${SERVER_FOLDER}`),
                'clean scan log is free of owned-item refresh errors for this folder');
            assert(!log1.includes(FK_LOG_SIGNATURE) || !log1.includes(TITLE),
                'clean scan log is free of FOREIGN KEY constraint failures for this movie');
        } else {
            log('SKIP: container log not readable here — log pins not checked');
        }
    }

    // ============================== phase 2: flat copies do NOT group
    fs.copyFileSync(SRC, path.join(MEDIA, `${TITLE} - 1080p.mp4`));
    log('phase 2: dropped quality-suffixed copy into the library ROOT (no per-movie folder)');
    const flatIso = new Date(Date.now() - 1000).toISOString();
    const flatMovies = await scanUntil(async () => {
        const items = await findItems(TITLE);
        // the grouped movie from phase 1 + at least one separate root movie
        const rootMovies = items.filter(i => i.Type === 'Movie' && !i.Path.startsWith(SERVER_FOLDER));
        return rootMovies.length >= 1 && items.some(i => (i.MediaSources || []).length >= 2) ? items : null;
    }, 'phase 2: root copy resolves as its own movie');
    if (flatMovies) {
        const rootMovies = flatMovies.filter(i => i.Type === 'Movie' && !i.Path.startsWith(SERVER_FOLDER));
        assert(rootMovies.length === 1 && (rootMovies[0].MediaSources || []).length === 1,
            `quality suffix in the library ROOT creates a SEPARATE single-version movie, no grouping (${rootMovies.length} found)`);
        const log2 = await containerLogSince(flatIso);
        if (log2 !== null) {
            assert(!log2.includes(FK_LOG_SIGNATURE) || !log2.includes(TITLE),
                'ungrouped root copy produces no FOREIGN KEY failures for this movie');
        }
    }
    fs.rmSync(path.join(MEDIA, `${TITLE} - 1080p.mp4`), { force: true });
    log('phase 2 cleanup: root copy removed');

    // ================== phase 3: [ISSUE #18787] stale cached alternate
    // Recreate the upstream trigger deterministically: a FRESH folder (never
    // grouped — a scan never flips an already-grouped Movie back into a
    // plain Folder) whose files cannot group yet (non-grouping sibling +
    // the future alternate), so its FIRST scan resolves it as a plain
    // Folder with the future alternate as a persisted child movie. Then the
    // Folder's row is deleted behind the server's back — children cascade,
    // the in-memory cache keeps the future alternate with a dead ParentId.
    const PRIMARY2 = path.join(FOLDER2, `${FOLDER2_NAME}.mp4`);
    const ALT2_1080 = path.join(FOLDER2, `${FOLDER2_NAME} - 1080p.mp4`);
    const SIBLING2 = path.join(FOLDER2, `zzz-${TITLE2}.mp4`);
    fs.mkdirSync(FOLDER2, { recursive: true });
    fs.copyFileSync(SRC, SIBLING2);
    fs.copyFileSync(SRC, ALT2_1080);
    log('phase 3: crafted a fresh non-grouping folder (sibling + 1080p file) so it resolves as a plain Folder');
    const folderPhase = await scanUntil(async () => {
        const items = await findItems(TITLE2);
        const folder = items.find(i => i.Type === 'Folder' && i.Path === SERVER_FOLDER2);
        const child = items.find(i => i.Type === 'Movie' && i.Path === `/media/${FOLDER2_NAME}/${FOLDER2_NAME} - 1080p.mp4`);
        return folder && child ? { folder, child } : null;
    }, 'phase 3: folder phase (plain Folder + the 1080p file as separate child movie)');
    if (folderPhase) {
        assert(folderPhase.folder.Type === 'Folder',
            'a movie folder whose files do not (yet) group resolves as a plain Folder — the #18787 trigger condition');
        assert(folderPhase.child.Id !== undefined && folderPhase.child.Path === `/media/${FOLDER2_NAME}/${FOLDER2_NAME} - 1080p.mp4`,
            'the future alternate version is persisted as its own movie under that Folder');

        const dbReachable = fs.existsSync(DB);
        if (!dbReachable) {
            log('SKIP: server database not reachable from this host — [ISSUE #18787] bug pins not exercised');
        } else {
            // Simulate the cache-unpurged delete: row gone (children cascade
            // at DB level), in-memory cache entry for the child survives.
            // The API returns ids as 32 lowercase hex chars; the DB stores
            // BaseItems.Id as an UPPERCASE dashed GUID string.
            const guid = folderPhase.folder.Id
                .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
                .toUpperCase();
            const delSql = `PRAGMA foreign_keys=ON; DELETE FROM BaseItems WHERE Id='${guid}'; SELECT changes();`;
            try {
                const { stdout } = await execFileP('sudo', ['sqlite3', DB, delSql]);
                const changes = parseInt(stdout.trim(), 10);
                if (changes !== 1) {
                    assert(false, `stale-cache injection deleted ${changes} rows (expected 1) — id format mismatch?`);
                } else {
                    bugPhaseRan = true;
                    log(`injected the stale-cache state (folder row ${guid} deleted; children cascaded)`);

                    // Now make the folder group: primary in, sibling out.
                    fs.rmSync(SIBLING2, { force: true });
                    fs.copyFileSync(SRC, PRIMARY2);
                    log('phase 3: sibling removed, primary added — the folder now groups');

                    const t3 = new Date(Date.now() - 1000).toISOString();
                    await api('/Library/Refresh', { method: 'POST', ...H });
                    // Give the scan enough time to validate the folder (the
                    // FK failure makes the alternate never appear, so wait for
                    // the movie to re-resolve, then check the version list).
                    const regrouped = await scanUntil(async () => {
                        const items = await findItems(TITLE2);
                        const m = items.find(i => i.Type === 'Movie' && i.Path === `/media/${FOLDER2_NAME}/${FOLDER2_NAME}.mp4`);
                        return m ? m : null;
                    }, 'phase 3: folder re-resolves as a grouped movie');
                    if (regrouped) {
                        await sleep(4000); // let RefreshMetadataForVersions run for the alternate
                        const items = await findItems(TITLE2);
                        const m = items.find(i => i.Type === 'Movie' && i.Path === `/media/${FOLDER2_NAME}/${FOLDER2_NAME}.mp4`);
                        const versions = (m?.MediaSources || []).map(x => x.Name);
                        // [ISSUE #18787] RED today: the stale cached alternate fails
                        // the INSERT with FOREIGN KEY constraint failed on every
                        // scan, so only the primary version is saved.
                        assert((m?.MediaSources || []).length === 2,
                            `[ISSUE #18787] the alternate version SAVES even after the folder went through a plain-Folder phase (got versions: ${JSON.stringify(versions)})`);
                        const log3 = await containerLogSince(t3);
                        if (log3 !== null) {
                            // [ISSUE #18787] RED today: the scan log carries
                            // "Error refreshing owned items for <folder>" + FK 19.
                            assert(!log3.includes(`Error refreshing owned items for ${SERVER_FOLDER2}`),
                                '[ISSUE #18787] scan log is free of owned-item refresh errors for this folder');
                            const fkForThisItem = log3.includes(FK_LOG_SIGNATURE) && log3.includes(`Error refreshing owned items for ${SERVER_FOLDER2}`);
                            assert(!fkForThisItem,
                                '[ISSUE #18787] scan log is free of FOREIGN KEY constraint failures for this movie');
                        }
                    }
                }
            } catch (e) {
                assert(false, `stale-cache injection failed unexpectedly: ${String(e.message || e).slice(0, 200)}`);
            }
        }
    }
} finally {
    // ------------------------------------------------------------ teardown
    try {
        fs.rmSync(FOLDER, { recursive: true, force: true });
        fs.rmSync(path.join(MEDIA, `${TITLE} - 1080p.mp4`), { force: true });
        fs.rmSync(FOLDER2, { recursive: true, force: true });
        const tTd = new Date(Date.now() - 1000).toISOString();
        await api('/Library/Refresh', { method: 'POST', ...H });
        await scanUntil(async () => {
            const left = [...await findItems(TITLE), ...await findItems(TITLE2)];
            return left.length === 0 ? true : null;
        }, 'teardown: throwaway items removed', 90000);
        const after = await movieNames();
        assert(JSON.stringify(after) === JSON.stringify(baseline),
            `baseline movie list restored exactly (got ${after.length}, expected ${baseline.length})`);
        const logTd = await containerLogSince(tTd);
        if (logTd !== null) {
            assert(!logTd.includes(`Error refreshing owned items for ${SERVER_FOLDER}`)
                && !logTd.includes(`Error refreshing owned items for ${SERVER_FOLDER2}`),
                'teardown scan is free of owned-item refresh errors for these folders');
        }
        log(`teardown complete (bug-pin phase exercised: ${bugPhaseRan ? 'yes' : 'no/skipped'})`);
        if (bugPhaseRan) {
            log('note: one transient in-memory cache entry may remain (no DB row, invisible in listings; gone on next server restart)');
        }
    } catch (e) {
        assert(false, `teardown failed: ${String(e.message || e).slice(0, 200)}`);
    }
}

log('PASS: alternate movie versions contract (grouping + naming + PlaybackInfo) holds over REST; [ISSUE #18787] pins noted above');
