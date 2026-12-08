// Upstream issue jellyfin#18341: "Parental tag policy fails on episodic
// content (hierarchical inheritance)" (W4-9, wave 4).
//
// Episodes inherit their series' tags. Under a parental tag policy:
//   - an ALLOWED-TAGS whitelist alone works: an episode carrying one of
//     the allowed tags is reachable and listed even though its season
//     and series (no allowed tag) are hidden -> green guard.
//   - a BLOCKED-TAGS policy cascades down the hierarchy: tagging the
//     SERIES blocked hides its episodes (their inherited tags include
//     the series' block tag) -> correct feature, green factual pin.
//   - but the whitelist did NOT rescue an episode from an ANCESTOR's
//     block: with AllowedTags=[allow] AND BlockedTags=[block], a series
//     tagged "block" hid even its WHITELISTED episode (own tag "allow")
//     - the inherited blocked tag won over the item's own whitelist.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, container
// 5aa905e567f8, probed 2026-12-08): the whitelisted episode returned
// 404 by id and was missing from bob's listing while the untagged
// sibling and the series/season were correctly hidden.
//
// GREEN pins: the scan resolves the 2-episode series; E01 gets the
// allow tag and the series the block tag (round-trips); row 1 (pure
// whitelist) shows E01; row 2 (pure block) hides the episodes; the
// policies round-trip; bob's policy is restored and cleanup removes
// the throwaway library.
// RED pins [ISSUE #18341] FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@c59751c733 (fixes 074ff63890 + 16cf2e9038
// merged): the whitelisted episode is REACHABLE by id and LISTED for
// bob under AllowedTags+BlockedTags (ancestor blocked). Verified green
// x2 consecutive.
//
// Fix notes (two follow-ups beyond the original branch):
//   - 16cf2e9038: the by-id and listing paths also run
//     IsVisibleStandalone, whose ancestor walk re-checked every parent
//     with the blocked-tags policy - a blocked series/season still
//     doomed the whitelisted episode. The walk now skips the
//     blocked-tags check (tag inheritance is enforced on the item
//     itself; skipBlockedTagsCheck threaded through
//     IsVisible/IsParentalAllowed/IsVisibleViaTags).
//   - spec setup order fixed (this file): a SERIES tag edit PROPAGATES
//     the tag into its seasons'/episodes' OWN tags (ItemUpdateController),
//     so the original order (episode tagged first, series second)
//     stamped the block tag into E01's own tags - the upstream-pinned
//     case where an item's own blocked tag always hides it even under a
//     whitelist (GetQueryFilters_AllowedTags_OnlyIncludesAllowedItems).
//     The series is now tagged FIRST so E01's own tags stay exactly
//     [ALLOW_TAG] and the block reaches it only via inheritance, which
//     is the issue's actual scenario.
//
// Fix: branch issue-18341-parental-tags-episodic @ 074ff63890 - an
// item's own blocked tag always hides it (unchanged, pinned by the
// upstream GetQueryFilters tests), but an explicit allowed-tag
// whitelist now wins over a blocked ANCESTOR, in both
// BaseItem.IsVisibleViaTags and the SQL filter in
// BaseItemRepository.TranslateQuery.
//
// Self-cleaning: bob's policy snapshot is restored in a finally block;
// the throwaway Shows library and folder are removed + rescanned.
// testvideo is only ever READ (cp source).
//
// Usage: node features/authz/api/parental-tags-episodic-test.mjs [port|url]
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
const LIB = `qa-ptag-${RUN}`;
const SHOW = `Tag Show ${RUN}`;
const ALLOW_TAG = `qa-allow-${RUN}`;
const BLOCK_TAG = `qa-block-${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `ptag-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `ptag-a-${RUN}` };

const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `ptag-b-${RUN}`, body: { Username: 'bob', Pw: BOB_PW }
});
assert(bobAuth.status === 200, `bob session login (got ${bobAuth.status})`);
const bob = { token: bobAuth.data.AccessToken, userId: bobAuth.data.User.Id, deviceId: `ptag-b-${RUN}` };

// snapshot bob's policy (restored in the finally block)
const bobPolicy0 = (await api(`/Users/${bob.userId}`, admin)).data?.Policy;
assert(!!bobPolicy0, `bob's policy is readable before the run`);

// apply a policy to bob and re-login so the session carries it
const applyPolicy = async (patch) => {
    const p = (await api(`/Users/${bob.userId}`, admin)).data?.Policy;
    const r = await api(`/Users/${bob.userId}/Policy`, { method: 'POST', ...admin, body: { ...p, ...patch } });
    assert(r.status === 204, `policy update accepted (got ${r.status})`);
    await api('/Sessions/Logout', { method: 'POST', ...bob });
    const relogin = await api('/Users/AuthenticateByName', { method: 'POST', deviceId: `ptag-b-${RUN}-${Math.random().toString(36).slice(2, 6)}`, body: { Username: 'bob', Pw: BOB_PW } });
    assert(relogin.status === 200, `bob re-logins after the policy change (got ${relogin.status})`);
    return { token: relogin.data.AccessToken, userId: relogin.data.User.Id, deviceId: `ptag-bx-${RUN}` };
};

// ------------------------------------------------ start-of-run sweep
for (const vf of (await api('/Library/VirtualFolders', admin)).data || []) {
    if ((vf.Name || '').startsWith('qa-ptag-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(vf.Name)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
        log(`swept leftover library "${vf.Name}"`);
    }
}
for (const d of fs.readdirSync(CACHE)) {
    if (d.startsWith('qa-ptag-')) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------- craft
const S = path.join(CACHE, LIB);
const cp = (dst) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), dst); // testvideo only READ
};
cp(path.join(S, SHOW, 'Season 1', `${SHOW} - S01E01 - One.mkv`));
cp(path.join(S, SHOW, 'Season 1', `${SHOW} - S01E02 - Two.mkv`));

let libId = null;
try {
    // ---------------------------------------------- create the Shows library
    const created = await api(`/Library/VirtualFolders?name=${LIB}&collectionType=tvshows&paths=${encodeURIComponent(`/cache/${LIB}`)}&refreshLibrary=true`, { method: 'POST', ...admin });
    assert(created.status === 204, `throwaway Shows library created (got ${created.status})`);
    for (let i = 0; i < 30 && !libId; i++) {
        await sleep(2000);
        libId = ((await api('/Library/VirtualFolders', admin)).data || []).find(v => v.Name === LIB)?.ItemId || null;
    }
    assert(!!libId, `the throwaway library is listed in /Library/VirtualFolders`);

    const all = async (types) => api(`/Items?ParentId=${libId}&Recursive=true&IncludeItemTypes=${types}&Fields=IndexNumber,SeriesId,Tags`, admin).then(x => x.data?.Items || []);
    let eps = [], series = null, season = null;
    for (let i = 0; i < 30 && eps.length < 2; i++) {
        await sleep(2000);
        eps = await all('Episode');
        series = (await all('Series'))[0];
        season = (await all('Season'))[0];
    }
    eps.sort((x, y) => (x.IndexNumber || 0) - (y.IndexNumber || 0));
    assert(eps.length === 2 && eps[0].IndexNumber === 1 && eps[1].IndexNumber === 2,
        `the scan resolves E01 and E02 (got ${JSON.stringify(eps.map(e => e.IndexNumber))})`);
    assert(!!series && !!season, `the series and season resolve`);
    const [e1, e2] = eps;

    // Tag the SERIES with the block tag FIRST, then E01 with the allow tag.
    // Order matters: a series tag edit PROPAGATES the tag into its seasons'
    // and episodes' OWN tags (ItemUpdateController), so tagging the series
    // after E01 would stamp the block tag into E01's own tags - the
    // upstream-pinned case where an item's own blocked tag always hides it
    // even under a whitelist (GetQueryFilters_AllowedTags_OnlyIncludesAllowedItems).
    // The issue's scenario is the INHERITED block: E01's own tags stay
    // exactly [ALLOW_TAG] while the block reaches it only through the series.
    const tagItem = async (id, tags) => {
        const dto = (await api(`/Items/${id}`, admin)).data;
        const r = await api(`/Items/${id}`, { method: 'POST', ...admin, body: { ...dto, Tags: tags } });
        assert(r.status === 204, `tag edit accepted (got ${r.status})`);
    };
    await tagItem(series.Id, [BLOCK_TAG]);
    await tagItem(e1.Id, [ALLOW_TAG]);
    await sleep(500);
    const e1Tags = (await api(`/Items/${e1.Id}`, admin)).data?.Tags || [];
    assert(e1Tags.includes(ALLOW_TAG) && !e1Tags.includes(BLOCK_TAG),
        `E01's OWN tags are exactly the allow tag (got ${JSON.stringify(e1Tags)} - if the block tag is in there, the series-tag propagation contaminated the scenario; tag the series first)`);
    const seriesTags = (await api(`/Items/${series.Id}`, admin)).data?.Tags || [];
    assert(seriesTags.includes(BLOCK_TAG), `the series carries the block tag (${JSON.stringify(seriesTags)})`);

    const sees = async (B) => ({
        e1ById: (await api(`/Items/${e1.Id}`, B)).status,
        e1Listed: ((await api(`/Users/${B.userId}/Items?ParentId=${libId}&Recursive=true&IncludeItemTypes=Episode`, B)).data?.Items || []).map(i => i.IndexNumber),
        seriesById: (await api(`/Items/${series.Id}`, B)).status,
    });

    // baseline: no policy, bob sees everything
    const base = await sees(bob);
    assert(base.e1ById === 200 && base.e1Listed.length === 2 && base.seriesById === 200,
        `baseline without a policy: bob sees both episodes and the series (${JSON.stringify(base)})`);

    // ---------------- row 1: pure ALLOWED-TAGS whitelist (works today)
    const B1 = await applyPolicy({ AllowedTags: [ALLOW_TAG], BlockedTags: [] });
    const r1 = await sees(B1);
    assert(r1.e1ById === 200,
        `[REGRESSION #18341-row1] the whitelisted episode is REACHABLE under a pure AllowedTags policy (got ${r1.e1ById})`);
    assert(r1.e1Listed.includes(1),
        `[REGRESSION #18341-row1] the whitelisted episode is LISTED under a pure AllowedTags policy (got ${JSON.stringify(r1.e1Listed)})`);
    assert(r1.seriesById === 404,
        `factual pin: the untagged series stays hidden under the whitelist (got ${r1.seriesById})`);

    // ---------------- row 2: pure BLOCKED-TAGS on the series (feature)
    const B2 = await applyPolicy({ AllowedTags: [], BlockedTags: [BLOCK_TAG] });
    const r2 = await sees(B2);
    assert(r2.e1ById === 404 && r2.e1Listed.length === 0 && r2.seriesById === 404,
        `factual pin: blocking the series hides its episodes via inherited tags (got ${JSON.stringify(r2)})`);

    // ------- row 3 (the bug): whitelist + blocked ancestor
    const B3 = await applyPolicy({ AllowedTags: [ALLOW_TAG], BlockedTags: [BLOCK_TAG] });
    const r3 = await sees(B3);
    assert(r3.e1ById === 200,
        `[ISSUE #18341] the WHITELISTED episode is reachable by id even though its series carries a blocked tag (got ${r3.e1ById} - the inherited block wins over the item's own allow tag; flips GREEN when the fix image ships)`);
    assert(r3.e1Listed.includes(1),
        `[ISSUE #18341] the WHITELISTED episode is listed for bob even though its series carries a blocked tag (listing [${r3.e1Listed.join(', ')}]; flips GREEN when the fix image ships)`);
    assert(!r3.e1Listed.includes(2) && r3.seriesById === 404,
        `factual pin: the untagged sibling episode and the blocked series stay hidden (listing [${r3.e1Listed.join(', ')}], series ${r3.seriesById})`);
} finally {
    // ---------------------------------------------------------- cleanup
    await api(`/Users/${bob.userId}/Policy`, { method: 'POST', ...admin, body: bobPolicy0 });
    const restored = (await api(`/Users/${bob.userId}`, admin)).data?.Policy;
    log(`bob's policy restored (AllowedTags=${JSON.stringify(restored?.AllowedTags)}, BlockedTags=${JSON.stringify(restored?.BlockedTags)})`);

    const d = await api(`/Library/VirtualFolders?name=${encodeURIComponent(LIB)}&refreshLibrary=true`, { method: 'DELETE', ...admin });
    log(`cleanup: library delete -> ${d.status}`);
    fs.rmSync(S, { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    const vfsEnd = (await api('/Library/VirtualFolders', admin)).data?.map(v => v.Name) || [];
    log(`cleanup: libraries now [${vfsEnd.join(', ')}]`);
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18341] pins are red until the fix image ships).' : 'All pins green.'}`);
