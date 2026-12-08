const { test, expect } = require('@playwright/test');

// Upstream issue jellyfin#18851: "Dashboard 'mark continue watching as
// completed' not applied immediately".
//
// Reported on 12.4: marking a Continue Watching card as watched from the
// home screen doesn't stick - a page refresh brings the item back with its
// old progress.
//
// REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097, web my-build
// 4e86be3846, server dae5753e69): the SERVER state applies correctly within
// moments of the click (UserData.Played=true, position reset to 0, the
// resume query already excludes the item), but the Continue Watching CARD
// never leaves the section - not immediately, not after the websocket-driven
// refresh window (emby-itemscontainer.notifyRefreshNeeded debounces 10 s),
// and not after a full page reload, because:
//   - the legacy emby-playstatebutton onClick fire-and-forgets
//     apiClient.markPlayed with NO react-query cache invalidation, and
//   - the home resume section renders via queryClient.query(...) which
//     serves the FRESH (< 60 s staleTime) cached list without a network
//     request (the cache is even persisted to IndexedDB, so a reload
//     restores the same stale list).
// The stale card therefore survives >= staleTime and any reload within it.
//
// GREEN pins: the server side of the click (Played=true, position reset,
// resume exclusion) - that half is correct today and must stay so.
// RED pins ([ISSUE #18851]) FLIPPED GREEN 2026-12-08 on the dev13 image
// built from web my-build@5fa2e7f779 (fix 19c8b598fa "Invalidate resume
// queries after mark played/unplayed"): the card leaves the Continue
// Watching section within the refresh window and no reload resurrects it
// (the section itself hides once bob has no resume items - the reload
// step no longer requires it visible).
//
// Setup: API-seeds bob's resume state (raw UserData POST - testvideo is
// 120 s < MinResumeDurationSeconds, so playback progress reports are
// duration-gated; the raw endpoint is the reliable pattern per the resume
// api specs). Self-cleaning: bob's user data for every library item is
// snapshot/zeroed before seeding and restored afterwards.
//
// Usage: JF_BASE=http://localhost:8097 npx playwright test dashboard-markwatched
// (run from the jellyfin-qa repo root, config
// features/resume/browser/playwright.config.js)

const BASE = process.env.JF_BASE || 'http://localhost:8097';
const DEVICE = 'qa-18851-probe';
// The WS-driven section refresh debounces 10 s; allow generous headroom.
const REFRESH_WINDOW_MS = 25_000;

async function authAs(username, password, deviceId) {
    const r = await fetch(`${BASE}/Users/AuthenticateByName`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `MediaBrowser Client="QAResume", Device="test-device", DeviceId="${deviceId}", Version="1.0.0"`
        },
        body: JSON.stringify({ Username: username, Pw: password })
    });
    if (r.status !== 200) throw new Error(`auth as ${username} failed: ${r.status}`);
    const d = await r.json();
    return { token: d.AccessToken, userId: d.User.Id, deviceId };
}

const apiHeaders = (auth) => ({
    'Content-Type': 'application/json',
    'Authorization': `MediaBrowser Token="${auth.token}", Client="QAResume", Device="test-device", DeviceId="${auth.deviceId}", Version="1.0.0"`
});

async function libraryMovies(auth) {
    const r = await fetch(`${BASE}/Items?recursive=true&includeItemTypes=Movie`, { headers: apiHeaders(auth) });
    return (await r.json()).Items;
}

async function userData(auth, itemId) {
    const r = await fetch(`${BASE}/Users/${auth.userId}/Items/${itemId}`, { headers: apiHeaders(auth) });
    return (await r.json()).UserData;
}

async function postUserData(auth, itemId, body) {
    const r = await fetch(`${BASE}/Users/${auth.userId}/Items/${itemId}/UserData`, {
        method: 'POST', headers: apiHeaders(auth), body: JSON.stringify(body)
    });
    return r.status;
}

async function resumeNames(auth) {
    const r = await fetch(`${BASE}/Users/${auth.userId}/Items/Resume`, { headers: apiHeaders(auth) });
    return (await r.json()).Items.map(i => i.Name);
}

/** The home Continue Watching section element (null if absent). */
function continueWatchingSection(page) {
    return page.locator('.homeSection, .verticalSection').filter({ hasText: 'Continue Watching' }).first();
}

async function loginAsBob(page) {
    await page.goto(BASE);
    await page.locator('#txtManualName').fill('bob');
    await page.locator('#txtManualPassword').fill('bobbob');
    await page.locator('#txtManualPassword').press('Enter');
    // Wait for the home dashboard to render its sections.
    await continueWatchingSection(page).waitFor({ timeout: 30_000 });
}

test('dashboard mark-watched on a Continue Watching card applies and sticks', async ({ page }) => {
    // ------------------------------------------------------------ API setup
    const bob = await authAs('bob', 'bobbob', `${DEVICE}-bob`);
    const admin = await authAs('admin', 'adminadmin', `${DEVICE}-admin`);
    const movies = await libraryMovies(admin);
    const byName = Object.fromEntries(movies.map(i => [i.Name, i]));
    const target = byName.longvideo;

    // Snapshot + zero bob's user data, then seed partial progress on
    // longvideo (12 min of 60 min) so its card is in Continue Watching.
    const snapshot = new Map();
    for (const m of movies) {
        const ud = await userData(bob, m.Id);
        snapshot.set(m.Id, { PlaybackPositionTicks: ud.PlaybackPositionTicks ?? 0, Played: !!ud.Played });
        await postUserData(bob, m.Id, { PlaybackPositionTicks: 0, Played: false });
    }
    await postUserData(bob, target.Id, { PlaybackPositionTicks: 12 * 60 * 10_000_000 });

    try {
        const seeded = await resumeNames(bob);
        expect(seeded).toContain('longvideo');
        console.log('seeded resume list:', seeded.join(','));

        // ------------------------------------------------------------ browser
        await loginAsBob(page);

        const section = continueWatchingSection(page);
        const card = section.locator('.card').filter({ hasText: 'longvideo' }).first();
        await card.waitFor({ timeout: 20_000 });
        expect(await card.count()).toBe(1);

        // The watched checkmark: hover the card to reveal the overlay, then
        // click the playstate button (never the plain overlay play button).
        await card.hover();
        await page.waitForTimeout(1000);
        const check = card.locator('button[is="emby-playstatebutton"]').first();
        await check.waitFor({ timeout: 10_000 });
        await check.click({ force: true });

        // ------------------------------------------- server state (GREEN pins)
        // The server applies the mark within moments of the click.
        await expect.poll(async () => (await userData(bob, target.Id)).Played, { timeout: 10_000 }).toBe(true);
        const ud = await userData(bob, target.Id);
        expect(ud.PlaybackPositionTicks).toBe(0); // mark-played resets the position
        const resumed = await resumeNames(bob);
        expect(resumed).not.toContain('longvideo'); // resume query already excludes it
        console.log('server state applied: Played=true, pos=0, resume=', resumed.join(','));

        // ------------------------------------ UI pins ([ISSUE #18851], RED)
        // The card must leave the Continue Watching section once the
        // websocket-driven section refresh runs (10 s debounce + refetch).
        await expect.poll(
            async () => section.locator('.card').filter({ hasText: 'longvideo' }).count(),
            { timeout: REFRESH_WINDOW_MS, message: '[ISSUE #18851] the watched card leaves Continue Watching within the refresh window' }
        ).toBe(0);

        // A page reload must not resurrect the card with its stale progress.
        // FLIPPED-GREEN nuance: with the fix bob has no resume items left, so
        // the Continue Watching section itself legitimately HIDES after the
        // reload (class "hide") - the pre-fix spec waited for it to be
        // visible because the stale card kept it populated. Only the absence
        // of the card matters now; count() works on hidden sections too.
        await page.reload();
        await page.waitForTimeout(5000);
        const afterReload = await continueWatchingSection(page).locator('.card').filter({ hasText: 'longvideo' }).count();
        expect(afterReload, '[ISSUE #18851] reload does not resurrect the watched card in Continue Watching').toBe(0);
    } finally {
        // ------------------------------------------------------------ cleanup
        for (const [itemId, ud] of snapshot.entries()) {
            await postUserData(bob, itemId, ud);
        }
        console.log('cleanup: bob user data restored for', snapshot.size, 'items');
    }
});
