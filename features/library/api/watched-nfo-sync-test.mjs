// Upstream issue jellyfin#18674: "Watched state inconsistent between
// database and NFO" (W4-10, wave 4) - GREEN REGRESSION GUARD: does NOT
// reproduce on the 13.0 line.
//
// The NFO watch-state sync is OPT-IN: it only runs when the server's
// XbmcMetadata configuration names a user (POST /System/Configuration/
// XbmcMetadata {UserId}). 13.0 ships a dedicated NfoUserDataSaver
// hosted service that listens for user-data saves with reason
// PlaybackFinished / TogglePlayed / UpdateUserRating and re-saves the
// item's NFO through the BaseNfoSaver, which writes <watched>,
// <playcount> and <lastplayed> for the CONFIGURED user.
//
// Probed on the 13.0 line (jellyfin-dev13 @ :8097, container
// d0a27d0048e4, 2026-12-08):
//   - with UserId unset (the default), the NFO simply carries no
//     user-data tags at all (the saver's AddUserData returns early);
//   - with UserId=bob configured, marking the movie watched via
//     POST /Users/{bob}/PlayedItems/{id} updates the DB (Played=true,
//     PlayCount=1) AND the NFO (<watched>true</watched>,
//     <playcount>1, <lastplayed>...) within moments;
//   - marking it unwatched syncs back to <watched>false</watched> and
//     <playcount>0;
//   - a DIFFERENT user's watch state does NOT corrupt the NFO: the
//     NFO always reflects the configured user's state.
//
// This spec pins that working contract so a regression of the
// NfoUserDataSaver trigger (or of the saver's AddUserData path) goes
// red.
//
// Self-cleaning: the XbmcMetadata configuration is snapshotted and
// restored in a finally block, the throwaway library + folder are
// removed and rescanned, and the Movies library's options are asserted
// untouched. testvideo is only ever READ (cp source).
//
// Usage: node features/library/api/watched-nfo-sync-test.mjs [port|url]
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
const LIB = `qa-wnfo-${RUN}`;
const TITLE = `Wnfo ${RUN}`;
const FOLDER = `${TITLE} (2010)`;
const DIR = path.join(CACHE, LIB, FOLDER);

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `wnfo-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `wnfo-a-${RUN}` };

const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `wnfo-b-${RUN}`, body: { Username: 'bob', Pw: BOB_PW }
});
assert(bobAuth.status === 200, `bob session login (got ${bobAuth.status})`);
const bob = { token: bobAuth.data.AccessToken, userId: bobAuth.data.User.Id, deviceId: `wnfo-b-${RUN}` };

// snapshot the XbmcMetadata configuration (restored in the finally block)
const cfg0 = (await api('/System/Configuration/XbmcMetadata', admin)).data;
assert(!!cfg0, `the XbmcMetadata configuration is readable`);

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-wnfo-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-wnfo-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

const readNfo = () => {
    const nfo = (fs.readdirSync(DIR) || []).find(f => f.endsWith('.nfo'));
    if (!nfo) {
        return { nfo: null };
    }

    const txt = fs.readFileSync(path.join(DIR, nfo), 'utf8');
    return {
        nfo,
        watched: (txt.match(/<watched>([^<]*)<\/watched>/) || [])[1] ?? null,
        playcount: (txt.match(/<playcount>([^<]*)<\/playcount>/) || [])[1] ?? null,
        lastplayed: (txt.match(/<lastplayed>([^<]*)<\/lastplayed>/) || [])[1] ?? null,
    };
};

let libId = null;
try {
    // -------------------------------------- craft + library with the NFO saver
    fs.mkdirSync(DIR, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movie.wnfo.mkv'));
    const created = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=movies&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
    assert(created.status === 204, `throwaway movies library created (got ${created.status})`);
    for (let i = 0; i < 30 && !libId; i++) {
        await sleep(2000);
        libId = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB)?.ItemId || null;
    }
    assert(!!libId, `the throwaway library is listed`);
    const lib = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB);
    const opts = await api('/Library/VirtualFolders/LibraryOptions', {
        method: 'POST', ...admin,
        body: { Id: lib.ItemId, LibraryOptions: { ...lib.LibraryOptions, SaveLocalMetadata: true } }
    });
    assert(opts.status === 204, `SaveLocalMetadata enabled via the options-update route (got ${opts.status})`);
    const lib2 = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB);
    assert(lib2?.LibraryOptions?.SaveLocalMetadata === true, `SaveLocalMetadata round-trips (the NFO saver is active)`);

    // ----------------------------------------- configure the NFO sync user
    const cfgSet = await api('/System/Configuration/XbmcMetadata', {
        method: 'POST', ...admin,
        body: { ...cfg0, UserId: bob.userId }
    });
    assert(cfgSet.status === 204, `XbmcMetadata UserId=bob accepted (got ${cfgSet.status})`);
    const cfgNow = (await api('/System/Configuration/XbmcMetadata', admin)).data;
    assert(cfgNow?.UserId === bob.userId, `the UserId round-trips through the configuration`);

    // ------------------------------------------------------- scan the movie
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let item = null;
    for (let i = 0; i < 30 && !item; i++) {
        await sleep(2000);
        item = (await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${TITLE}&Fields=Path`, admin)
            .then(x => x.data?.Items || [])).find(x => (x.Path || '').includes(FOLDER)) || null;
    }
    assert(!!item, `the scan resolves the crafted movie`);

    // force an NFO to exist (a metadata save runs the saver)
    if (!readNfo().nfo) {
        const dto = (await api(`/Items/${item.Id}`, admin)).data;
        const e = await api(`/Items/${item.Id}`, { method: 'POST', ...admin, body: { ...dto, Overview: 'wnfo sync probe overview' } });
        assert(e.status === 204, `metadata edit to materialize the NFO accepted (got ${e.status})`);
        await sleep(1500);
    }
    const initial = readNfo();
    assert(!!initial.nfo, `the NFO exists (${initial.nfo})`);
    assert(initial.watched === 'false' && initial.playcount === '0',
        `[REGRESSION #18674] the fresh NFO carries the unwatched state (<watched>${initial.watched}>, <playcount>${initial.playcount}>)`);

    // --------------------------- watched via the API: DB AND NFO update
    const played = await api(`/Users/${bob.userId}/PlayedItems/${item.Id}`, { method: 'POST', ...bob });
    assert(played.status === 200, `marking watched via the API returns 200 (got ${played.status})`);
    const ud = (await api(`/Users/${bob.userId}/Items/${item.Id}/UserData`, bob)).data;
    assert(ud?.Played === true && ud?.PlayCount === 1,
        `the DB state updates (Played=${ud?.Played}, PlayCount=${ud?.PlayCount})`);

    let nfo = null;
    for (let i = 0; i < 15 && !(nfo && nfo.watched === 'true'); i++) {
        await sleep(1000);
        nfo = readNfo();
    }
    assert(nfo?.watched === 'true' && nfo?.playcount === '1',
        `[REGRESSION #18674] the NFO matches the DB after marking watched (<watched>${nfo?.watched}>, <playcount>${nfo?.playcount}>; want true/1 - the DB-vs-NFO split-brain of the issue must not come back)`);
    assert(!!nfo?.lastplayed, `[REGRESSION #18674] the NFO carries <lastplayed> after a play (${nfo?.lastplayed ?? 'absent'})`);

    // ----------------------------- unwatched via the API: sync back down
    const unplayed = await api(`/Users/${bob.userId}/PlayedItems/${item.Id}`, { method: 'DELETE', ...bob });
    assert(unplayed.status === 200, `marking unwatched via the API returns 200 (got ${unplayed.status})`);
    for (let i = 0; i < 15 && !(nfo && nfo.watched === 'false'); i++) {
        await sleep(1000);
        nfo = readNfo();
    }
    assert(nfo?.watched === 'false' && nfo?.playcount === '0',
        `[REGRESSION #18674] the NFO matches the DB after marking unwatched (<watched>${nfo?.watched}>, <playcount>${nfo?.playcount}>; want false/0)`);

    // -------------- another user's watch state does NOT corrupt the NFO
    const playedA = await api(`/Users/${admin.userId}/PlayedItems/${item.Id}`, { method: 'POST', ...admin });
    assert(playedA.status === 200, `the non-configured user can still mark watched (got ${playedA.status})`);
    await sleep(2500);
    nfo = readNfo();
    assert(nfo?.watched === 'false' && nfo?.playcount === '0',
        `factual pin: the NFO reflects the CONFIGURED user's state only - another user's watch does not write it (<watched>${nfo?.watched}>, <playcount>${nfo?.playcount}>)`);
} finally {
    // ---------------------------------------------------------- cleanup
    await api('/System/Configuration/XbmcMetadata', { method: 'POST', ...admin, body: cfg0 });
    const cfgEnd = (await api('/System/Configuration/XbmcMetadata', admin)).data;
    log(`cleanup: XbmcMetadata configuration restored (UserId=${cfgEnd?.UserId ?? 'unset'})`);

    const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    log(`cleanup: library delete -> ${d.status}`);
    fs.rmSync(path.join(CACHE, LIB), { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });

    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data || [];
    const moviesOpts = vfsEnd.find(v => v.Name === 'Movies')?.LibraryOptions;
    assert(moviesOpts?.SaveLocalMetadata === false,
        `cleanup: the Movies library options were never touched (SaveLocalMetadata still false)`);
    log(`cleanup: libraries now [${vfsEnd.map(v => v.Name).join(', ')}]`);
}

log('done. All pins green - #18674 does not reproduce on the 13.0 line; this spec guards the watched-state NFO sync.');
