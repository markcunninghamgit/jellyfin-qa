const { test, expect } = require('@playwright/test');
const { login, playMovie, isPlaying } = require('../../../../lib/browser/helpers.mjs');

// The watched badge in the library UI: after a near-end quit (96% ->
// MaxResumePct clears the position and marks the item played), the movie
// card shows the played indicator (.playedIndicator with a check icon);
// unmarking removes it. Pairs with the REST half (watched-state-test.mjs).
//
// BLOCKED-RUN note: written during the TABSDET campaign; run only when no
// other playwright instance is live (shared root test-results dir).

const HOUR = 3600;

async function creds(page) {
    return page.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('jellyfin_credentials'));
        const s = raw.Servers[0];
        return { token: s.AccessToken, userId: s.UserId };
    });
}

async function markUnplayed(page, { token, userId }, item) {
    await page.evaluate(async ({ token, userId, item }) => {
        await fetch(`/Users/${userId}/PlayedItems/${item}`, {
            method: 'DELETE',
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
    }, { token, userId, item });
}

test('a near-end quit shows the watched badge on the movie card', async ({ browser }) => {
    test.setTimeout(150_000);
    const context = await browser.newContext();
    const page = await context.newPage();

    await login(page, 'admin', 'adminadmin');
    const cr = await creds(page);
    const item = (await page.evaluate(async ({ token }) => {
        const r = await fetch('/Items?recursive=true&includeItemTypes=Movie&searchTerm=longvideo&limit=1', {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return r.json();
    }, { token: cr.token })).Items[0].Id;
    await markUnplayed(page, cr, item);

    // Watch to 96%: the server marks the item played and clears the position.
    await playMovie(page, 'longvideo', 'solo');
    await expect.poll(() => isPlaying(page), { timeout: 30_000 }).toBe(true);
    await page.evaluate((s) => { document.querySelector('video').currentTime = s; }, 0.96 * HOUR);
    await page.waitForTimeout(11_000);
    const ud = await page.evaluate(async ({ token, userId, item }) => {
        const r = await fetch(`/Users/${userId}/Items/${item}`, {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return (await r.json()).UserData;
    }, { token: cr.token, userId: cr.userId, item });
    expect(ud.Played).toBe(true);

    // The library card shows the played indicator (check icon).
    await page.goto(`${page.url().split('/web')[0]}/web/#/movies`);
    await page.locator('.card').first().waitFor({ timeout: 30_000 });
    const card = page.locator('.card').filter({ hasText: 'longvideo' }).first();
    await expect(card.locator('.playedIndicator .indicatorIcon.check')).toBeVisible();

    // Unmarking removes the badge.
    await markUnplayed(page, cr, item);
    await page.reload();
    await page.locator('.card').first().waitFor({ timeout: 30_000 });
    const card2 = page.locator('.card').filter({ hasText: 'longvideo' }).first();
    await expect(card2.locator('.playedIndicator')).toHaveCount(0);

    await context.close();
});
