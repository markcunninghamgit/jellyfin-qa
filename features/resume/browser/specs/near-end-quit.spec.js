const { test, expect } = require('@playwright/test');
const { login, playMovie, isPlaying } = require('../../../syncplay/browser/helpers.mjs');

// Near-the-end quit behavior (the "it didn't save my position" case):
// the server's resume gates mark an item played when the last reported
// position passes MaxResumePct (~90%), clearing the resume position. This
// is by design - quitting near the end means "finished", not "resume at
// 96% next time". The spec guards that the browser client triggers it
// correctly and that an abrupt close afterwards cannot resurrect a stale
// position.

// Shared REST helpers (see rest-helpers.mjs; also used by
// multi-tab-position.spec.js - extraction into a shared browser lib is
// tracked in BACKLOG.md item 3).
const HOUR = 3600; // longvideo is 1h

test('quitting near the end marks the episode watched and clears the resume position', async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext();
    const page = await context.newPage();

    await login(page, 'admin', 'adminadmin');
    const creds = await page.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('jellyfin_credentials'));
        return { token: raw.Servers[0].AccessToken, userId: raw.Servers[0].UserId };
    });
    const item = (await page.evaluate(async ({ token }) => {
        const r = await fetch('/Items?recursive=true&includeItemTypes=Movie&searchTerm=longvideo&limit=1', {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return r.json();
    }, { token: creds.token })).Items[0].Id;

    const clean = () => page.evaluate(async ({ token, userId, item }) => {
        await fetch(`/Users/${userId}/PlayedItems/${item}`, {
            method: 'DELETE',
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
    }, { token: creds.token, userId: creds.userId, item });

    const userData = () => page.evaluate(async ({ token, userId, item }) => {
        const r = await fetch(`/Users/${userId}/Items/${item}`, {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return (await r.json()).UserData;
    }, { token: creds.token, userId: creds.userId, item });

    await clean();
    let ud = await userData();
    expect(ud.Played).toBe(false);
    expect(ud.PlaybackPositionTicks).toBe(0);

    // Watch to ~96% and let a progress report land.
    await playMovie(page, 'longvideo', 'solo');
    await expect.poll(() => isPlaying(page), { timeout: 30_000 }).toBe(true);
    await page.evaluate((seconds) => {
        document.querySelector('video').currentTime = seconds;
    }, 0.96 * HOUR);
    await page.waitForTimeout(11_000);

    ud = await userData();
    expect(ud.Played).toBe(true);
    expect(ud.PlaybackPositionTicks).toBe(0);

    // Abrupt close: no stop event fires; the watched state and cleared
    // position must survive (nothing reports a stale position afterwards).
    await context.close();
    // plain timer: the page/context are closed, waitForTimeout is unusable
    await new Promise(resolve => setTimeout(resolve, 12_000)); // > one progress interval

    // A fresh page re-reads the state from the server.
    const page2 = await (await browser.newContext()).newPage();
    await login(page2, 'admin', 'adminadmin');
    const creds2 = await page2.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('jellyfin_credentials'));
        return { token: raw.Servers[0].AccessToken, userId: raw.Servers[0].UserId };
    });
    ud = await page2.evaluate(async ({ token, userId, item }) => {
        const r = await fetch(`/Users/${userId}/Items/${item}`, {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return (await r.json()).UserData;
    }, { token: creds2.token, userId: creds2.userId, item });
    expect(ud.Played).toBe(true);
    expect(ud.PlaybackPositionTicks).toBe(0);

    await page2.close();
});
