// Upstream issue jellyfin#15229: "Sorting does not work after upgrading to
// 10.11.0" (W3-6, wave 3) - GREEN REGRESSION GUARD: does NOT reproduce on
// the 13.0 line.
//
// Reported against 10.11: library sorts by DateAdded / DatePlayed /
// DateReleased "seem random" (only Recently Added stayed correct), which
// matched the EF Core items-query rework era.
//
// NOT REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097, 13.0.0,
// my-build c8390cf152, probed 2026-12-08): with three throwaway movies
// whose DateCreated / ProductionYear / PremiereDate / DatePlayed keys are
// deliberately CROSSED (each column's sort order is a different
// permutation), GET /Items?SortBy=<column>&SortOrder=<dir> returns the
// requested order for all four columns in both directions - including the
// DatePlayed column (EF-translated from UserData), which the 10.11 report
// called out. This spec pins that working contract so a regression of the
// sort translation goes red.
//
// DOCUMENTED 13.0 design note (NOT part of the #15229 contract): when a
// SearchTerm is present, ItemsController routes the request through the
// SQL search provider and re-orders the results by relevance score
// (then SortName) - the requested SortBy/SortOrder is deliberately NOT
// applied to search results. That is why this spec's sort matrix never
// uses SearchTerm. The final pin documents the behavior so a change to it
// is noticed.
//
// Setup: three copies of testvideo (RUN-suffixed, flat in the Movies
// library root - host path jellyfin-data/media, container /media), crossed
// metadata set via POST /Items/{id} (DateCreated/PremiereDate/
// ProductionYear are persisted fields of that route) and bob's crossed
// DatePlayed seeded via the raw UserData endpoint (POST
// /Users/{u}/Items/{id}/UserData with Played+LastPlayedDate - the same
// seeding pattern the resume specs use). Self-cleaning: a start-of-run
// sweep removes crashed-run leftovers, the finally block deletes every
// crafted file and rescans. testvideo is only ever READ (cp source).
//
// Usage: node features/library/api/sort-order-test.mjs [port|url]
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
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const PREFIX = `sortqa-${RUN}`; // item names sortqa-<RUN>-a/b/c

// crossed sort keys: every column orders the items differently
//   a: DateCreated Jan, PremiereDate Mar, Year 2003, DatePlayed Apr 1
//   b: DateCreated Feb, PremiereDate Feb, Year 2006, DatePlayed Mar 15
//   c: DateCreated Mar, PremiereDate Jan, Year 2009, DatePlayed Apr 2
const KEYS = {
    a: { DateCreated: '2026-01-01T00:00:00.000Z', PremiereDate: '2026-03-02T00:00:00.000Z', ProductionYear: 2003, LastPlayedDate: '2026-04-01T10:00:00.000Z' },
    b: { DateCreated: '2026-02-01T00:00:00.000Z', PremiereDate: '2026-02-02T00:00:00.000Z', ProductionYear: 2006, LastPlayedDate: '2026-03-15T10:00:00.000Z' },
    c: { DateCreated: '2026-03-01T00:00:00.000Z', PremiereDate: '2026-01-02T00:00:00.000Z', ProductionYear: 2009, LastPlayedDate: '2026-04-02T10:00:00.000Z' }
};
// expected relative orders of [a,b,c] per column (the crossing above)
const EXPECT = {
    DateCreated: { Ascending: 'abc', Descending: 'cba' },
    ProductionYear: { Ascending: 'abc', Descending: 'cba' },
    PremiereDate: { Ascending: 'cba', Descending: 'abc' },
    DatePlayed: { Ascending: 'bac', Descending: 'cab' }
};

const authA = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `sort-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(authA.status === 200, `admin session login (got ${authA.status})`);
const admin = { token: authA.data.AccessToken, userId: authA.data.User.Id, deviceId: `sort-a-${RUN}` };

const authB = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `sort-b-${RUN}`, body: { Username: 'bob', Pw: BOB_PW }
});
assert(authB.status === 200, `bob session login (got ${authB.status})`);
const bob = { token: authB.data.AccessToken, userId: authB.data.User.Id, deviceId: `sort-b-${RUN}` };

// ----------------------------------------------------- sweep crashed-run files
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('sortqa-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover "${entry}"`);
    }
}
// and any item rows they left behind
await api('/Library/Refresh', { method: 'POST', ...admin });
const sweepItems = async () => (await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=sortqa&Fields=Path`, admin)).data?.Items || [];
for (let i = 0; i < 20 && (await sweepItems()).length > 0; i++) await sleep(2000);
assert((await sweepItems()).length === 0, `start-of-run sweep: no leftover sortqa items from crashed runs (${(await sweepItems()).length} found)`);

// ------------------------------------------------------------ craft + scan
for (const k of Object.keys(KEYS)) {
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(MEDIA, `${PREFIX}-${k}.mp4`));
}
await api('/Library/Refresh', { method: 'POST', ...admin });

let found = [];
for (let i = 0; i < 30 && found.length < 3; i++) {
    await sleep(2000);
    found = (await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${PREFIX}&Fields=Path`, admin)).data?.Items || [];
}
assert(found.length === 3, `library scan picks up the three crafted items (found ${found.length})`);

// set crossed metadata through the item editor route (persists DateCreated,
// PremiereDate, ProductionYear)
const bySuffix = {};
for (const it of found) {
    const suffix = it.Name.slice(-1);
    bySuffix[suffix] = it;
    const dto = await api(`/Items/${it.Id}`, admin);
    const r = await api(`/Items/${it.Id}`, {
        method: 'POST', ...admin,
        body: {
            ...dto.data,
            DateCreated: KEYS[suffix].DateCreated,
            PremiereDate: KEYS[suffix].PremiereDate,
            ProductionYear: KEYS[suffix].ProductionYear
        }
    });
    assert(r.status === 204, `item update sets crossed metadata on ${it.Name} (got ${r.status})`);
}

// seed bob's crossed DatePlayed through the raw UserData endpoint
for (const suffix of Object.keys(KEYS)) {
    const it = bySuffix[suffix];
    const r = await api(`/Users/${bob.userId}/Items/${it.Id}/UserData`, {
        method: 'POST', ...bob,
        body: { Played: true, PlayCount: 1, LastPlayedDate: KEYS[suffix].LastPlayedDate }
    });
    assert(r.status === 200
        && r.data?.LastPlayedDate
        && new Date(r.data.LastPlayedDate).getTime() === new Date(KEYS[suffix].LastPlayedDate).getTime(),
        `raw UserData seed persists crossed LastPlayedDate for ${it.Name} (got ${r.status} ${r.data?.LastPlayedDate})`);
}
await sleep(500);

try {
    // ------------------------------------------------------------- sort matrix
    // No SearchTerm here: search results are relevance-ranked by design and
    // would mask the requested sort (see header). Filter to our suffixed
    // items client-side and check their relative order.
    const FIELDS = 'Fields=DateCreated,PremiereDate,ProductionYear';
    let pinCount = 0;
    for (const column of Object.keys(EXPECT)) {
        for (const order of ['Ascending', 'Descending']) {
            const r = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SortBy=${column}&SortOrder=${order}&${FIELDS}&UserId=${bob.userId}&EnableUserData=true`, { ...admin, userId: admin.userId });
            assert(r.status === 200, `sort query SortBy=${column}&SortOrder=${order} succeeds (got ${r.status})`);
            const mine = (r.data?.Items || []).filter(i => i.Name?.startsWith(PREFIX)).map(i => i.Name.slice(-1)).join('');
            assert(mine.length === 3,
                `SortBy=${column}&SortOrder=${order}: all three crafted items are in the result (${mine || 'none'})`);
            assert(mine === EXPECT[column][order],
                `[REGRESSION #15229] SortBy=${column}&SortOrder=${order} orders the items by the requested column (got "${mine}", want "${EXPECT[column][order]}" - the crossed keys make each column's order unique, so a wrong order means the sort was ignored or mistranslated)`);
            pinCount++;
        }
    }
    log(`sort matrix: ${pinCount}/8 order pins green`);

    // asc/desc must actually differ (guards against a sort that silently
    // returns one fixed order for both directions)
    const asc = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SortBy=DatePlayed&SortOrder=Ascending&UserId=${bob.userId}`, { ...admin, userId: admin.userId });
    const desc = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SortBy=DatePlayed&SortOrder=Descending&UserId=${bob.userId}`, { ...admin, userId: admin.userId });
    const ascMine = (asc.data?.Items || []).filter(i => i.Name?.startsWith(PREFIX)).map(i => i.Name.slice(-1)).join('');
    const descMine = (desc.data?.Items || []).filter(i => i.Name?.startsWith(PREFIX)).map(i => i.Name.slice(-1)).join('');
    assert(ascMine !== descMine, 'Ascending and Descending return different orders (a silently-fixed order would mean the SortOrder parameter is ignored)');

    // --------------------------------------------- documented search behavior
    // 13.0 design: SearchTerm results are relevance-ranked (then SortName),
    // the requested SortBy/SortOrder is not applied. Pinned so a change to
    // this design is noticed; NOT part of the #15229 contract.
    const sr = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${PREFIX}&SortBy=PremiereDate&SortOrder=Descending&${FIELDS}`, admin);
    const srMine = (sr.data?.Items || []).filter(i => i.Name?.startsWith(PREFIX)).map(i => i.Name.slice(-1)).join('');
    assert(srMine === 'abc',
        `documented 13.0 design: search results stay relevance/SortName-ranked ("${srMine}") and ignore SortBy/SortOrder ("${EXPECT.PremiereDate.Descending}" would be the sorted order)`);
} finally {
    // -------------------------------------------------------------- cleanup
    for (const k of Object.keys(KEYS)) {
        fs.rmSync(path.join(MEDIA, `${PREFIX}-${k}.mp4`), { force: true });
    }
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) {
        await sleep(2000);
        left = (await sweepItems()).length;
    }
    log(left === 0 ? 'cleanup: crafted items gone after rescan (library pristine)' : `cleanup WARNING: ${left} sortqa items still listed after rescan`);
}

log('done. All pins green - #15229 does not reproduce on the 13.0 line; this spec guards the sort contract.');
