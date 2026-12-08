// Upstream issue jellyfin#15693: "Locking collection metadata does not
// prevent changes (confirmed)" (W4-7, wave 4) - GREEN REGRESSION
// GUARD: does NOT reproduce on the 13.0 line.
//
// On 12.x, setting IsLocked on a collection (BoxSet) did not stop
// metadata refreshes from changing it. On 13.0 the lock is enforced:
// a throwaway collection was created, given a custom Name + Overview
// and locked via POST /Items/{id} (LockData=true), then all three
// refresh triggers were exercised:
//   1. POST /Items/{id}/Refresh?MetadataRefreshMode=FullRefresh
//      &ImageRefreshMode=FullRefresh&ReplaceAllMetadata=true
//      &ReplaceAllImages=true
//   2. a full library scan (POST /Library/Refresh) - the Collections
//      folder is scanned and the boxset re-resolved
//   3. a plain full metadata refresh without ReplaceAllMetadata
// On all three the custom Name, the custom Overview and the LockData
// flag survived verbatim (probed 2026-12-08, jellyfin-dev13 @ :8097,
// container bbc02ebd3739, 13.0.0).
//
// This spec pins that working contract so a regression of the
// IsLocked enforcement in the BoxSet refresh path goes red.
//
// Self-cleaning: start-of-run sweep of crashed-run leftovers + a
// finally block that deletes the collection and the auto-created
// "Collections" virtual folder. testvideo is only ever READ
// (collection member reference).
//
// Usage: node features/playlists/api/collection-lock-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, sleep, ADMIN_PW, getMovieId } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const COLL = `qa-lock-${RUN}`;
const CUSTOM_NAME = `qa-lockname-${RUN}`;
const CUSTOM_OVERVIEW = 'locked overview probe 15693';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `colllock-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `colllock-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const c of (await api(`/Items?IncludeItemTypes=BoxSet&Recursive=true&SearchTerm=qa-lock`, admin)).data?.Items || []) {
    await api(`/Items/${c.Id}`, { method: 'DELETE', ...admin });
    log(`swept leftover collection "${c.Name}"`);
}

const TV = await getMovieId();
assert(!!TV, `sanity: found the test movie to reference (got ${TV})`);

let collId = null;
try {
    // ------------------------------------- create, customize and lock
    const c = await api(`/Collections?Name=${encodeURIComponent(COLL)}&Ids=${TV}`, { method: 'POST', ...admin });
    assert(c.status === 200 && !!c.data?.Id, `the collection is created with the movie linked (got ${c.status})`);
    collId = c.data.Id;

    const dto = (await api(`/Items/${collId}`, admin)).data;
    const upd = await api(`/Items/${collId}`, {
        method: 'POST', ...admin,
        body: { ...dto, Name: CUSTOM_NAME, Overview: CUSTOM_OVERVIEW, LockData: true }
    });
    assert(upd.status === 204, `the custom name + overview + lock edit is accepted (got ${upd.status})`);

    const locked = (await api(`/Items/${collId}`, admin)).data;
    assert(locked.LockData === true, `LockData=true round-trips (got ${locked.LockData})`);
    assert(locked.Name === CUSTOM_NAME, `the custom name round-trips (got "${locked.Name}")`);
    assert((locked.Overview || '') === CUSTOM_OVERVIEW, `the custom overview round-trips (got "${locked.Overview}")`);

    const state = () => api(`/Items/${collId}`, admin).then(r => r.data);
    const pinState = (label) => state().then(s => {
        assert(s.Name === CUSTOM_NAME,
            `[REGRESSION #15693] the LOCKED collection's custom Name survives ${label} (got "${s.Name}", want "${CUSTOM_NAME}")`);
        assert((s.Overview || '') === CUSTOM_OVERVIEW,
            `[REGRESSION #15693] the LOCKED collection's custom Overview survives ${label} (got "${s.Overview}")`);
        assert(s.LockData === true,
            `[REGRESSION #15693] the collection stays LOCKED after ${label} (got LockData=${s.LockData})`);
    });

    // ------------------ 1. full refresh with ReplaceAllMetadata+Images
    const r1 = await api(`/Items/${collId}/Refresh?MetadataRefreshMode=FullRefresh&ImageRefreshMode=FullRefresh&ReplaceAllMetadata=true&ReplaceAllImages=true`, { method: 'POST', ...admin });
    assert(r1.status === 204, `the ReplaceAllMetadata refresh is accepted (got ${r1.status})`);
    await sleep(4000);
    await pinState('a FullRefresh with ReplaceAllMetadata=true');

    // ------------------------------------------ 2. a full library scan
    await api('/Library/Refresh', { method: 'POST', ...admin });
    await sleep(8000);
    await pinState('a full library scan');

    // ------------------------- 3. plain full refresh (no replace flag)
    const r3 = await api(`/Items/${collId}/Refresh?MetadataRefreshMode=FullRefresh`, { method: 'POST', ...admin });
    assert(r3.status === 204, `the plain full refresh is accepted (got ${r3.status})`);
    await sleep(4000);
    await pinState('a plain full metadata refresh');
} finally {
    // ---------------------------------------------------------- cleanup
    if (collId) {
        const d = await api(`/Items/${collId}`, { method: 'DELETE', ...admin });
        log(`cleanup: collection delete -> ${d.status}`);
    }
    for (const c of (await api(`/Items?IncludeItemTypes=BoxSet&Recursive=true&SearchTerm=qa-lock`, admin)).data?.Items || []) {
        await api(`/Items/${c.Id}`, { method: 'DELETE', ...admin });
        log(`cleanup: removed leftover collection "${c.Name}"`);
    }
    if ((await api('/Library/VirtualFolders', admin)).data?.some(v => v.Name === 'Collections')) {
        const rvf = await api('/Library/VirtualFolders?name=Collections&refreshLibrary=true', { method: 'DELETE', ...admin });
        log(`cleanup: removed auto-created "Collections" virtual folder -> ${rvf.status}`);
    }
    const vfEnd = (await api('/Library/VirtualFolders', admin)).data?.map(v => v.Name) || [];
    log(`cleanup: libraries now [${vfEnd.join(', ')}]`);
}

log('done. All pins green - #15693 does not reproduce on the 13.0 line; this spec guards the lock contract.');
