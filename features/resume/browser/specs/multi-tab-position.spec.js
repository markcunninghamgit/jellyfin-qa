const { test, expect } = require('@playwright/test');
const {
    login, playMovie, osdTogglePause, isPlaying, BASE
} = require('../../../syncplay/browser/helpers.mjs');

// Resume-position behavior with multiple tabs of one profile (no SyncPlay
// involved - plain solo playback). Guards the "pause stops the progress
// timer" fix in the web client: before it, the paused tab's 10s
// PlaybackProgress timer kept re-reporting its stale position, and the
// server's last-write-wins persistence let it overwrite the resume
// position saved by whichever tab watched further.
// timer" fix in the web client.
// When the pause-stops-the-timer fix lands, the regression assert below
// flips to expect the position to survive.

const HOUR = 3600; // longvideo is 1h
const POS_A = 0.3 * HOUR;
const POS_B = 0.6 * HOUR;
const TICK_MS = 11_000; // progress reporting interval is 10s; pad by 1s

async function creds(page) {
    return page.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('jellyfin_credentials'));
        const server = raw.Servers[0];
        return { token: server.AccessToken, userId: server.UserId };
    });
}

async function itemId(page, token) {
    const res = await page.evaluate(async ({ token }) => {
        const r = await fetch('/Items?recursive=true&includeItemTypes=Movie&searchTerm=longvideo&limit=1', {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return r.json();
    }, { token });
    return res.Items[0].Id;
}

async function savedPosition(page, { token, userId }, itemId) {
    const ud = await page.evaluate(async ({ token, userId, itemId }) => {
        const r = await fetch(`/Users/${userId}/Items/${itemId}`, {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        const data = await r.json();
        return data.UserData;
    }, { token, userId, itemId });
    return { posSec: ud.PlaybackPositionTicks / 10_000_000, played: ud.Played };
}

async function markUnplayed(page, { token, userId }, itemId) {
    await page.evaluate(async ({ token, userId, itemId }) => {
        await fetch(`/Users/${userId}/PlayedItems/${itemId}`, {
            method: 'DELETE',
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
    }, { token, userId, itemId });
}

async function seekTo(page, seconds) {
    await page.evaluate((seconds) => {
        document.querySelector('video').currentTime = seconds;
    }, seconds);
}

test('a paused stale tab cannot overwrite the resume position', async ({ browser }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext();
    const tabA = await context.newPage();
    const tabB = await context.newPage();

    await login(tabA, 'admin', 'adminadmin');
    const cr = await creds(tabA);
    const item = await itemId(tabA, cr.token);
    await markUnplayed(tabA, cr, item);

    // Tab A: watches to 30%, pauses.
    await playMovie(tabA, 'longvideo', 'solo');
    await expect.poll(() => isPlaying(tabA), { timeout: 30_000 }).toBe(true);
    await seekTo(tabA, POS_A);
    await tabA.waitForTimeout(TICK_MS); // let the 10s progress report land
    await osdTogglePause(tabA);
    let saved = await savedPosition(tabA, cr, item);
    expect(Math.abs(saved.posSec - POS_A)).toBeLessThan(25);

    // Tab B (same profile): watches the same episode further, to 60%.
    await tabB.goto(`${BASE}/web/#/home`);
    await playMovie(tabB, 'longvideo', 'solo');
    await expect.poll(() => isPlaying(tabB), { timeout: 30_000 }).toBe(true);
    await seekTo(tabB, POS_B);
    await tabB.waitForTimeout(TICK_MS);
    saved = await savedPosition(tabB, cr, item);
    expect(Math.abs(saved.posSec - POS_B)).toBeLessThan(25);

    // Tab B closes. Tab A stays paused - but its progress timer keeps
    // firing, re-registering the stale 30%.
    await tabB.close();
    await tabA.waitForTimeout(2 * TICK_MS);

    // Fixed (web: "Stop the playback progress timer while paused"): the
    // paused tab no longer re-reports its stale position, so the fresher
    // progress from the closed tab survives. Before the fix this regressed
    // to POS_A - see features/resume/api/progress-races.mjs, which still
    // documents the raw server-side last-write-wins semantics.
    saved = await savedPosition(tabA, cr, item);
    expect(Math.abs(saved.posSec - POS_B)).toBeLessThan(25);

    await tabA.close();
    await context.close();
});
