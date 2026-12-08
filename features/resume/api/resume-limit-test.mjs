// Upstream issue jellyfin#18369: "/Users/{id}/Items/Resume ignores Limit and
// scans the whole library" (10.8-era report: Limit=1 vs Limit=500 returned
// identical cost and result shape).
//
// VERDICT (2026-12-08, issue pipeline rank 7): DOES NOT REPRODUCE - on both
// our lines Limit is honored in result shape, paging and filter interaction:
//   - v12.4-mybuild (:8096): Limit=1 -> 1 item, Limit=500 -> all resumables,
//     StartIndex windows correct, MediaTypes=Video composes.
//   - upstream/master 13.0.0 (throwaway server off b872d73030): same shape
//     on the legacy /Users/{userId}/Items/Resume route AND the modern
//     /UserItems/Resume route; code-wise the resumable filter is fully
//     EF-translated (BaseItemRepository.TranslateQuery: in-progress UserData
//     join + resumable-folder descendants + version sibling elimination)
//     and ApplyQueryPaging applies Limit/StartIndex in SQL after it.
// The "cost" half of the claim cannot be measured meaningfully on a
// 3-movie library and is not gated; timings are logged for the record.
//
// This spec pins the correct contract as a regression guard. If any
// [REGRESSION #18369] pin goes red, Limit stopped applying to the resume
// query (post-filtering reintroduced after the EF translation, or paging
// dropped) and the upstream bug is back.
//
// Usage: node features/resume/api/resume-limit-test.mjs   (repo root; honors
// TEST_BASE, default :8096). Uses bob; seeds resume state on longvideo +
// TheHumanEquationFinal (NOT testvideo: a 2-minute item is duration-gated),
// self-cleaning: snapshots and restores bob's user data on exit.

import { api, log, assert, sleep, BOB_PW } from '../../../lib/api.mjs';

const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'resume-limit-bob',
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(bobAuth.status === 200, `bob authenticates (got ${bobAuth.status})`);
const B = { token: bobAuth.data.AccessToken, deviceId: 'resume-limit-bob' };
const bobId = bobAuth.data.User.Id;

const lib = await api('/Items?recursive=true&includeItemTypes=Movie', B);
const movies = (lib.data.Items ?? []).map(i => ({ Id: i.Id, Name: i.Name, Ticks: i.RunTimeTicks ?? 0 }));
const pick = (name) => movies.find(m => m.Name === name);
const targetA = pick('longvideo');
const targetB = pick('TheHumanEquationFinal');
assert(Boolean(targetA && targetB), `the spec needs longvideo + TheHumanEquationFinal in the library (found: ${movies.map(m => m.Name).join(', ')})`);
log(`items: ${targetA.Name} (${Math.round(targetA.Ticks / 6e8)}min), ${targetB.Name} (${Math.round(targetB.Ticks / 6e8)}min)`);

// ---------------------------------------------------------------- snapshot
const snap = {};
for (const t of [targetA, targetB]) {
    const d = await api(`/Users/${bobId}/Items/${t.Id}`, B);
    snap[t.Id] = { pos: d.data.UserData?.PlaybackPositionTicks ?? 0, played: d.data.UserData?.Played ?? false };
}
log(`snapshot: ${JSON.stringify(snap)}`);

// ------------------------------------------------------- seed resume state
// seed A first, then B: B is the more recently played, so the resume list is
// ordered [B, A] (DatePlayed descending) - the ordering the paging pins rely on.
const seed = async (t, frac) => {
    const pos = Math.floor(t.Ticks * frac);
    const body = { ItemId: t.Id, PositionTicks: pos, PlayMethod: 'DirectPlay', PlaySessionId: 'resume-limit-spec' };
    await api('/Sessions/Playing', { method: 'POST', ...B, body });
    await api('/Sessions/Playing/Progress', { method: 'POST', ...B, body: { ...body, IsPaused: false } });
    await api('/Sessions/Playing/Stopped', { method: 'POST', ...B, body });
};
await seed(targetA, 0.2);
await seed(targetB, 0.3);
await sleep(1000); // resume rows settle

const resume = async (q) => {
    const t0 = Date.now();
    const res = await api(`/Users/${bobId}/Items/Resume${q}`, B);
    const ms = Date.now() - t0;
    return { res, ms, items: res.data.Items ?? [], total: res.data.TotalRecordCount };
};

try {
    // ------------------------------------------------------------- pins
    const full = await resume('');
    assert(full.res.status === 200, `no-limit resume: 200 (got ${full.res.status})`);
    log(`no-limit resume: n=${full.items.length} total=${full.total} in ${full.ms}ms [${full.items.map(i => i.Name).join(',')}]`);
    assert(full.items.length === 2, `[REGRESSION #18369] seed produced 2 resumable items (got ${full.items.length})`);
    assert(full.items[0].Name === targetB.Name && full.items[1].Name === targetA.Name,
        `[REGRESSION #18369] resume order is DatePlayed-descending: most recently played first (got [${full.items.map(i => i.Name).join(',')}])`);

    const lim1 = await resume('?Limit=1');
    assert(lim1.items.length === 1,
        `[REGRESSION #18369] Limit=1 returns exactly 1 item (got ${lim1.items.length}) [issue: Limit ignored]`);
    assert(lim1.items[0].Name === targetB.Name,
        `[REGRESSION #18369] Limit=1 returns the FIRST (most recent) item, not an arbitrary one (got ${lim1.items[0]?.Name})`);
    assert(lim1.total === 2,
        `[REGRESSION #18369] Limit=1 keeps TotalRecordCount=2 - the limit caps the page, not the count (got ${lim1.total})`);
    log(`Limit=1: n=${lim1.items.length} total=${lim1.total} in ${lim1.ms}ms`);

    const lim2 = await resume('?Limit=2');
    assert(lim2.items.length === 2, `[REGRESSION #18369] Limit=2 returns both resumables (got ${lim2.items.length})`);

    const limBig = await resume('?Limit=500');
    assert(limBig.items.length === 2,
        `[REGRESSION #18369] Limit=500 (more than the resumable count) returns all resumables, no over-fetch (got ${limBig.items.length})`);

    const page2 = await resume('?Limit=1&StartIndex=1');
    assert(page2.items.length === 1 && page2.items[0].Name === targetA.Name,
        `[REGRESSION #18369] Limit=1&StartIndex=1 windows to the SECOND item (got [${page2.items.map(i => i.Name).join(',')}])`);

    const limV = await resume('?Limit=1&MediaTypes=Video');
    assert(limV.items.length === 1,
        `[REGRESSION #18369] Limit composes with MediaTypes=Video: still 1 item (got ${limV.items.length})`);

    const onlyV = await resume('?MediaTypes=Video');
    assert(onlyV.items.length === 2,
        `[REGRESSION #18369] MediaTypes=Video alone keeps both resumables (got ${onlyV.items.length})`);

    const noTotal = await resume('?Limit=1&enableTotalRecordCount=false');
    assert(noTotal.items.length === 1,
        `[REGRESSION #18369] enableTotalRecordCount=false + Limit=1 still caps the page at 1 (got ${noTotal.items.length})`);

    const modern = await api(`/UserItems/Resume?userId=${bobId}&Limit=1`, B);
    assert(modern.status === 200 && modern.data.Items.length === 1 && modern.data.Items[0].Name === targetB.Name,
        `[REGRESSION #18369] modern route /UserItems/Resume honors Limit too (got ${modern.status} n=${modern.data.Items?.length})`);

    log(`timings (3-movie library, indicative only, not gated): no-limit ${full.ms}ms, Limit=1 ${lim1.ms}ms, modern ${modern.data.Items.length} item`);
    log('resume-limit matrix complete: all green');
} finally {
    // -------------------------------------------------------- restore
    for (const t of [targetA, targetB]) {
        const s = snap[t.Id];
        await api(`/Users/${bobId}/PlayedItems/${t.Id}`, { method: 'DELETE', ...B }); // resets position + played
        if (s.played) {
            await api(`/Users/${bobId}/PlayedItems/${t.Id}`, { method: 'POST', ...B });
        }
        if (s.pos > 0) {
            const body = { ItemId: t.Id, PositionTicks: s.pos, PlayMethod: 'DirectPlay', PlaySessionId: 'resume-limit-restore' };
            await api('/Sessions/Playing', { method: 'POST', ...B, body });
            await api('/Sessions/Playing/Stopped', { method: 'POST', ...B, body });
        }
    }
    await sleep(500);
    for (const t of [targetA, targetB]) {
        const d = await api(`/Users/${bobId}/Items/${t.Id}`, B);
        assert(d.data.UserData?.PlaybackPositionTicks === snap[t.Id].pos && d.data.UserData?.Played === snap[t.Id].played,
            `restore ${t.Name}: pos=${d.data.UserData?.PlaybackPositionTicks}/${snap[t.Id].pos} played=${d.data.UserData?.Played}/${snap[t.Id].played}`);
    }
    log('bob user data restored to pre-spec state');
}
