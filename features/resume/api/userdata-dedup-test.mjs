// Upstream issue jellyfin#18385: "Played item stays in Continue Watching -
// UserData has several rows per item (different CustomDataKey) with
// PlaybackPositionTicks > 0".
//
// A save writes ONE UserData row per user-data key (Video keys: Tmdb, Imdb,
// item GUID). Rows left under keys the item no longer reports (metadata
// changes) used to keep their old position, and the resume query surfaces an
// item when ANY of its rows has PlaybackPositionTicks > 0 - so a played
// item with a stale in-progress row stayed stuck in Continue Watching.
//
// FIXED upstream by PR #18001 "Keep an item's user data rows in agreement"
// (a3bd8a60dc, merge fc98019b12; shipped v12.2+, backport e7764cbbd9):
// UserDataManager.SaveUserData now syncs EVERY row of the item/user (the
// current keys via the write loop, stale keys via ExecuteUpdate) to the same
// values, and BaseItem.MarkPlayed resets the position before saving.
//
// This spec pins the CORRECT contract (all assertions hold on 12.2+ / our
// v12.4-mybuild image). If any of the [REGRESSION #18385] pins goes red, the
// row-agreement sync regressed and the upstream bug is back:
//
//   played    - mark played resets the position and drops the item from
//               Continue Watching (single-key item: the baseline contract).
//   multikey  - with Tmdb+Imdb provider ids the item has one row per key
//               (the exact multi-row state from the issue report); mark
//               played must clear the resume entry, not just one row.
//   stalekeys - rows under keys removed from the item (metadata change)
//               must not resurrect the position: mark played, then re-add
//               the same provider ids - a fresh save under re-added keys
//               must inherit the cleared state, not a stale row.
//   remedies  - the reporter's remedies: mark unplayed (resets position and
//               watched state), unplayed -> played again, and a progress
//               report arriving after mark played must not put the played
//               item back into Continue Watching (on testvideo, a 2-minute
//               item, every report is duration-gated to position 0).
//
// Usage: node features/resume/api/userdata-dedup-test.mjs [played|multikey|stalekeys|remedies|all]
// Default: all. Uses bob (userData) + admin (item updates) and testvideo;
// self-cleaning: restores ProviderIds and bob's user data on exit.

import { api, ADMIN_PW, BOB_PW, log, assert, sleep } from '../../../lib/api.mjs';

const SCENARIO = process.argv[2] || 'all';
const PROBE = 'userdata-dedup-18385';
const MID_TICKS = 600_000_000; // 50% of testvideo's 2-minute runtime
const PROVIDER_IDS = { Tmdb: '27205', Imdb: 'tt1375666' };

// --- clients ---------------------------------------------------------------

async function login(username, pw, deviceId) {
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId,
        body: { Username: username, Pw: pw }
    });
    if (res.status !== 200) throw new Error(`auth failed for ${username}: ${res.status}`);
    return { token: res.data.AccessToken, userId: res.data.User.Id, deviceId };
}

const bobApi = (path, opts = {}) => api(path, { ...opts, token: bob.token, deviceId: bob.deviceId });
const adminApi = (path, opts = {}) => api(path, { ...opts, token: admin.token, deviceId: admin.deviceId });

// --- helpers ---------------------------------------------------------------

const findItem = async (name) => {
    const res = await adminApi('/Items?recursive=true&includeItemTypes=Movie&fields=ProviderIds');
    const item = res.data.Items.find(i => i.Name === name);
    if (!item) throw new Error(`item ${name} not found`);
    return item;
};

const getItem = () => adminApi(`/Items/${itemId}?fields=ProviderIds,Path`).then(r => r.data);

async function setProviderIds(ids) {
    const item = await getItem();
    item.ProviderIds = ids;
    const res = await adminApi(`/Items/${itemId}`, { method: 'POST', body: item });
    assert(res.status === 204, `item update accepts ProviderIds=${JSON.stringify(ids)} (${res.status})`);
    await sleep(300);
    return getItem();
}

const userData = () => bobApi(`/Users/${bob.userId}/Items/${itemId}`).then(r => r.data.UserData);

const resumeList = () => bobApi(`/Users/${bob.userId}/Items/Resume?MediaTypes=Video`)
    .then(r => r.data.Items.map(i => i.Name));

const markPlayed = () => bobApi(`/Users/${bob.userId}/PlayedItems/${itemId}`, { method: 'POST' });
const markUnplayed = () => bobApi(`/Users/${bob.userId}/PlayedItems/${itemId}`, { method: 'DELETE' });

// Seed a mid-file position without the playback gates (testvideo is 2 minutes,
// shorter than MinResumeDurationSeconds=300, so progress reports are gated to
// position 0 - the raw UserData endpoint writes the position directly, which
// is also how the issue's stuck rows are observable through the API).
const seedPosition = (ticks = MID_TICKS) =>
    bobApi(`/Users/${bob.userId}/Items/${itemId}/UserData`, { method: 'POST', body: { PlaybackPositionTicks: ticks } });

async function cleanSlate() {
    await markUnplayed();
    await seedPosition(0);
    await sleep(300);
}

// --- scenarios -------------------------------------------------------------

async function played() {
    log('--- played: mark played resets position and drops the item from Continue Watching');
    await cleanSlate();
    await seedPosition();
    await sleep(300);
    let ud = await userData();
    assert(ud.PlaybackPositionTicks === MID_TICKS, `seeded position is stored (${ud.PlaybackPositionTicks}, want ${MID_TICKS})`);
    assert((await resumeList()).includes('testvideo'), 'seeded position puts testvideo in Continue Watching');
    const res = await markPlayed();
    assert(res.status === 200, `mark played returns 200 (${res.status})`);
    await sleep(300);
    ud = await userData();
    assert(ud.Played, '[REGRESSION #18385] mark played sets Played=true');
    assert(ud.PlaybackPositionTicks === 0, `[REGRESSION #18385] mark played resets PlaybackPositionTicks to 0 (got ${ud.PlaybackPositionTicks})`);
    assert(!(await resumeList()).includes('testvideo'), '[REGRESSION #18385] played item is NOT in Continue Watching');
}

async function multikey() {
    log('--- multikey: one row per user-data key, all cleared by mark played');
    await setProviderIds(PROVIDER_IDS);
    await cleanSlate();
    await seedPosition();
    await sleep(300);
    let ud = await userData();
    // Video user-data keys order: Tmdb, Imdb, item GUID - the DTO Key shows the
    // first provider key, i.e. rows are keyed by provider ids, not just the GUID.
    assert(ud.Key === PROVIDER_IDS.Tmdb, `user data is keyed by the Tmdb provider id (Key=${ud.Key}, want ${PROVIDER_IDS.Tmdb})`);
    assert((await resumeList()).includes('testvideo'), 'seeded position puts testvideo in Continue Watching');
    await markPlayed();
    await sleep(300);
    ud = await userData();
    assert(ud.Played && ud.PlaybackPositionTicks === 0, `[REGRESSION #18385] mark played clears the multi-key item (Played=${ud.Played}, pos=${ud.PlaybackPositionTicks})`);
    assert(!(await resumeList()).includes('testvideo'), '[REGRESSION #18385] played multi-key item is NOT in Continue Watching');
}

async function stalekeys() {
    log('--- stalekeys: rows under removed keys must not resurrect the position');
    // start from the multi-key in-progress state
    await setProviderIds(PROVIDER_IDS);
    await cleanSlate();
    await seedPosition();
    await sleep(300);

    // metadata change: the item stops reporting the provider keys - their rows
    // become stale but keep the seeded in-progress position
    await setProviderIds({});
    await markPlayed();
    await sleep(300);
    let ud = await userData();
    assert(ud.Played && ud.PlaybackPositionTicks === 0, `[REGRESSION #18385] mark played clears the position while stale-key rows exist (Played=${ud.Played}, pos=${ud.PlaybackPositionTicks})`);
    assert(!(await resumeList()).includes('testvideo'), '[REGRESSION #18385] played item with stale in-progress rows is NOT in Continue Watching');

    // the reporter's DB state: provider ids come back (re-scan / migration
    // leftovers). A fresh save under the re-added keys must inherit the
    // cleared state, not resurrect the stale in-progress rows.
    await setProviderIds(PROVIDER_IDS);
    await sleep(300);
    ud = await userData();
    assert(ud.Played && ud.PlaybackPositionTicks === 0, `[REGRESSION #18385] re-added provider keys inherit the cleared state (Played=${ud.Played}, pos=${ud.PlaybackPositionTicks})`);
    assert(!(await resumeList()).includes('testvideo'), '[REGRESSION #18385] re-added provider keys do not resurrect the resume entry');
}

async function remedies() {
    log('--- remedies: unplayed/played cycles and a post-played progress report');
    await setProviderIds({});
    await cleanSlate();
    await seedPosition();
    await sleep(300);

    // mark unplayed: resets position and watched state
    await markUnplayed();
    await sleep(300);
    let ud = await userData();
    assert(!ud.Played && ud.PlaybackPositionTicks === 0 && ud.PlayCount === 0, `mark unplayed resets position, play count and watched state (Played=${ud.Played}, pos=${ud.PlaybackPositionTicks}, count=${ud.PlayCount})`);
    assert(!(await resumeList()).includes('testvideo'), 'unplayed item is NOT in Continue Watching');

    // unplayed -> played again
    await markPlayed();
    await sleep(300);
    ud = await userData();
    assert(ud.Played && ud.PlaybackPositionTicks === 0, 'unplayed -> played again clears the position');
    assert(!(await resumeList()).includes('testvideo'), 're-played item is NOT in Continue Watching');

    // a progress report arriving AFTER mark played must not put the played
    // item back into Continue Watching (on this 2-minute item every report is
    // gated to position 0: below MinResumePct, past MaxResumePct or under
    // MinResumeDurationSeconds)
    await bobApi('/Sessions/Playing', { method: 'POST', body: { ItemId: itemId, PositionTicks: 0, PlayMethod: 'DirectPlay', PlaySessionId: PROBE } });
    const mid = await bobApi('/Sessions/Playing/Progress', { method: 'POST', body: { ItemId: itemId, PositionTicks: MID_TICKS, IsPaused: true, PlayMethod: 'DirectPlay', PlaySessionId: PROBE } });
    await bobApi('/Sessions/Playing/Stopped', { method: 'POST', body: { ItemId: itemId, PositionTicks: MID_TICKS, PlayMethod: 'DirectPlay', PlaySessionId: PROBE } });
    assert(mid.status === 204, `progress report accepted (${mid.status})`);
    await sleep(300);
    ud = await userData();
    assert(ud.Played && ud.PlaybackPositionTicks === 0, `[REGRESSION #18385] post-played progress report leaves the played item cleared (Played=${ud.Played}, pos=${ud.PlaybackPositionTicks})`);
    assert(!(await resumeList()).includes('testvideo'), '[REGRESSION #18385] post-played progress report does not resurrect the Continue Watching entry');
}

// --- run -------------------------------------------------------------------

const admin = await login('admin', ADMIN_PW, `${PROBE}-admin`);
const bob = await login('bob', BOB_PW, `${PROBE}-bob`);
const original = await findItem('testvideo');
const itemId = original.Id;
log(`testvideo ${itemId}, runtime ${original.RunTimeTicks} ticks; original ProviderIds ${JSON.stringify(original.ProviderIds)}`);

let failed = false;
try {
    if (SCENARIO === 'all' || SCENARIO === 'played') await played();
    if (SCENARIO === 'all' || SCENARIO === 'multikey') await multikey();
    if (SCENARIO === 'all' || SCENARIO === 'stalekeys') await stalekeys();
    if (SCENARIO === 'all' || SCENARIO === 'remedies') await remedies();
} catch (e) {
    failed = true;
    log('ERROR:', e.message);
    process.exitCode = 1;
} finally {
    // self-cleaning: restore the item's provider ids and bob's user data
    try {
        await setProviderIds(original.ProviderIds || {});
        await markUnplayed();
        await seedPosition(0);
        await sleep(300);
        const ud = await userData();
        const restored = (await getItem()).ProviderIds;
        const ok = !ud.Played && ud.PlaybackPositionTicks === 0
            && JSON.stringify(restored) === JSON.stringify(original.ProviderIds || {});
        log(ok ? 'cleanup: state restored (provider ids + user data)' : `cleanup INCOMPLETE: ProviderIds=${JSON.stringify(restored)}, UserData=${JSON.stringify(ud)}`);
        if (!ok) process.exitCode = 1;
    } catch (e) {
        log('cleanup failed:', e.message);
        process.exitCode = 1;
    }
    log(failed || process.exitCode ? 'done (FAILURES above)' : 'done');
}
