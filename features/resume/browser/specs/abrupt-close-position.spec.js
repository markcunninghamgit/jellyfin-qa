const { test, expect } = require('@playwright/test');
const {
    login, playMovie, isPlaying, videoPosition
} = require('../../../syncplay/browser/helpers.mjs');

// Abrupt-close position window: when a tab is killed mid-play (no stop
// event, no beforeunload flush), the last saved resume position must be
// within one progress interval (~10 s) of the position the tab was actually
// at. Two guards in one:
//   1. the mid-play seek must have been reported (the pause-timer fix's
//      reporting path still fires on the interval while playing), and
//   2. killing the tab must not regress the saved position afterwards -
//      nothing may resurrect or replay a stale position after the close
//      (the web client has no shutdown hook that could re-report).

const HOUR = 3600; // longvideo is 1h
const POS = 0.4 * HOUR; // 24 min in
const TICK_MS = 11_000; // progress reporting interval is 10s; pad by 1s
const WINDOW_SEC = 12; // one progress interval, in seconds of media time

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

test('killing a tab mid-play keeps the saved position within one progress interval', async ({ browser }) => {
    test.setTimeout(150_000);
    const context = await browser.newContext();
    const page = await context.newPage();

    await login(page, 'admin', 'adminadmin');
    const cr = await creds(page);
    const item = await itemId(page, cr.token);
    await markUnplayed(page, cr, item);

    // Play, seek to 40%, let the interval report land.
    await playMovie(page, 'longvideo', 'solo');
    await expect.poll(() => isPlaying(page), { timeout: 30_000 }).toBe(true);
    await seekTo(page, POS);
    await page.waitForTimeout(TICK_MS);

    let saved = await savedPosition(page, cr, item);
    expect(saved.played).toBe(false);
    // The report landed: saved position is at/near the seek target (it keeps
    // playing, so allow one interval of forward drift, but no less than POS).
    expect(saved.posSec).toBeGreaterThanOrEqual(POS - 1);
    expect(saved.posSec).toBeLessThanOrEqual(POS + WINDOW_SEC);

    // Where the tab actually is at the moment of the kill.
    const posAtKill = (await videoPosition(page)).time;
    expect(posAtKill).toBeGreaterThan(POS); // it kept playing after the report

    // Abrupt close: no stop event, no unload flush.
    await context.close();
    // The page is gone; a plain timer is the only wait available.
    await new Promise(resolve => setTimeout(resolve, 12_000)); // > one interval

    // A fresh session must see the position the killed tab had reached -
    // not the pre-seek position, not zero, and not regressed past the
    // last report by more than one interval.
    const page2 = await (await browser.newContext()).newPage();
    await login(page2, 'admin', 'adminadmin');
    saved = await savedPosition(page2, cr, item);
    expect(saved.played).toBe(false);
    expect(saved.posSec).toBeGreaterThanOrEqual(POS - 1);
    expect(saved.posSec).toBeLessThanOrEqual(posAtKill + WINDOW_SEC);
    expect(saved.posSec).toBeGreaterThan(POS); // strictly past the seek

    await page2.close();
});
