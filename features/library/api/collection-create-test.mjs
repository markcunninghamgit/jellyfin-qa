// Upstream issue jellyfin#18794: "Collection creation fails: Unable to
// resolve the collections library folder" (W3-5, wave 3) - GREEN
// REGRESSION GUARD: does NOT reproduce on the 13.0 line.
//
// On 12.2/12.4 (Windows-reported), POST /Collections 500'd with
// InvalidOperationException("Unable to resolve the collections library
// folder...") when no Collections library pre-existed, and each failed
// attempt left a numbered stub library behind ("Collections2",
// "Collections3", ...) because EnsureLibraryFolder could not re-resolve
// the folder it had just created.
//
// NOT REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097, 13.0.0,
// my-build c8390cf152, probed 2026-12-08 with the exact trigger config -
// no pre-existing Collections library): POST /Collections?Name=...&Ids=...
// returns 200 with the collection Id, the collection item is immediately
// queryable, its linked movie shows up under ParentId, and repeated
// creations leave exactly ONE "Collections" virtual folder - zero
// numbered stubs. This spec pins that working contract so a regression
// of the folder-resolution logic (or stub accumulation) goes red.
//
// Cleanup mechanics pinned along the way (13.0 facts): there is NO
// DELETE /Collections/{id} route in 13.0 (404) - collections are removed
// through the general DELETE /Items/{id}; the auto-created "Collections"
// virtual folder is removed with DELETE /Library/VirtualFolders?name=...
// leaving the server with just the Movies library (pristine).
//
// Usage: node features/library/api/collection-create-test.mjs [port|url]

import { api, setBase, log, assert, sleep, ADMIN_PW, getMovieId } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const DEVICE = 'qa-18794';
const NAME1 = `qa-coll-18794-${Date.now()}`;
const NAME2 = `${NAME1}b`;

const a = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: DEVICE, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(a.status === 200, `admin session login (got ${a.status})`);
const admin = { token: a.data.AccessToken, userId: a.data.User.Id, deviceId: DEVICE };

const movieId = await getMovieId();
assert(!!movieId, `sanity: found the test movie item to link (got ${movieId})`);

// ------------------------------------------ create a collection WITH an item
const c1 = await api(`/Collections?Name=${encodeURIComponent(NAME1)}&Ids=${movieId}`, { method: 'POST', ...admin });
assert(c1.status === 200 && !!c1.data?.Id,
    `[REGRESSION #18794] POST /Collections?Name=...&Ids=... returns 200 with the new collection's Id (got ${c1.status} ${JSON.stringify(c1.data).slice(0, 80)})`);

const item = await api(`/Items/${c1.data.Id}`, admin);
assert(item.status === 200 && item.data?.Name === NAME1,
    `the created collection is immediately queryable via GET /Items/{id} (got ${item.status})`);

const kids = await api(`/Items?ParentId=${c1.data.Id}`, admin);
assert((kids.data?.Items || []).some(i => i.Id === movieId),
    `the collection contains the linked movie (${(kids.data?.Items || []).map(i => i.Name).join(', ') || 'none'})`);

// -------------------------------------- repeat creation (stub accumulation)
const c2 = await api(`/Collections?Name=${encodeURIComponent(NAME2)}`, { method: 'POST', ...admin });
assert(c2.status === 200 && !!c2.data?.Id,
    `a second collection creation also succeeds (got ${c2.status})`);

const vf = await api('/Library/VirtualFolders', admin);
const folders = (vf.data || []).map(v => v.Name);
const colls = folders.filter(n => /^Collections(\d|$)/.test(n));
assert(colls.length === 1 && colls[0] === 'Collections',
    `[REGRESSION #18794] exactly ONE "Collections" library folder exists, unnumbered (found [${colls.join(', ')}]) - the 12.2/12.4 stub accumulation ("Collections2", "Collections3", ...) must not regress`);
assert(folders.filter(n => /^Collections\d+/.test(n)).length === 0,
    `[REGRESSION #18794] no numbered "Collections<n>" stub libraries are left behind (found [${folders.filter(n => /^Collections\d+/.test(n)).join(', ')}])`);

// ------------------------------------------------------ cleanup + pristine
const d1 = await api(`/Items/${c1.data.Id}`, { method: 'DELETE', ...admin });
const d2 = await api(`/Items/${c2.data.Id}`, { method: 'DELETE', ...admin });
assert((d1.status === 204 || d1.status === 200) && (d2.status === 204 || d2.status === 200),
    `both test collections are removed via DELETE /Items/{id} (13.0 fact: no DELETE /Collections/{id} route; got ${d1.status}/${d2.status})`);

// Item deletion is asynchronous (the boxset's backing folder is removed by
// a queued refresh), so poll for the items to disappear.
const goneDeadline = Date.now() + 20000;
let gone1Status = 200, gone2Status = 200;
while (Date.now() < goneDeadline) {
    gone1Status = (await api(`/Items/${c1.data.Id}`, admin)).status;
    gone2Status = (await api(`/Items/${c2.data.Id}`, admin)).status;
    if (gone1Status === 404 && gone2Status === 404) break;
    await sleep(1000);
}
assert(gone1Status === 404 && gone2Status === 404,
    `both collections are gone from the item store after deletion (got ${gone1Status}/${gone2Status} after polling)`);

if ((await api('/Library/VirtualFolders', admin)).data?.some(v => v.Name === 'Collections')) {
    const rvf = await api('/Library/VirtualFolders?name=Collections&refreshLibrary=true', { method: 'DELETE', ...admin });
    assert(rvf.status === 204, `the auto-created "Collections" virtual folder is removable (got ${rvf.status})`);
}
const vfEnd = (await api('/Library/VirtualFolders', admin)).data?.map(v => v.Name) || [];
assert(vfEnd.filter(n => /^Collections/.test(n)).length === 0,
    `cleanup: no "Collections*" library remains - server left pristine (found [${vfEnd.join(', ')}])`);

log('done. All pins green - #18794 does not reproduce on the 13.0 line; this spec guards the contract.');
