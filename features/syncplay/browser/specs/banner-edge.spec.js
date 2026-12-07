const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, playMovie, bannerText, isPlaying,
    videoPosition, throttle
} = require('../helpers.mjs');

// Edge variants of the reported real-server bug: banner shows "Nothing
// playing" after mid-session media switches. These two mirror the exact
// conditions on the real server: a slow/stuttering member (the group sits in
// Waiting while a switch happens) and the Resume button as the entry point.

async function bannerState(page) {
    return page.evaluate(() => {
        const el = document.querySelector('[data-syncplay-clock]');
        return el ? el.innerText : '';
    });
}

async function gotoMovieDetail(page, title) {
    await page.goto('http://localhost:8096/web/#/movies');
    await page.locator('.card:visible').first().waitFor({ timeout: 30_000 });
    await page.locator('.card:visible').filter({ hasText: title }).first().click();
    await page.getByRole('heading', { name: title }).waitFor({ timeout: 20_000 });
}

async function exitPlayer(page) {
    await page.goBack();
    await expect.poll(async () => (await videoPosition(page)) === null, { timeout: 15_000 }).toBe(true);
}

async function setupTwoSessions(browser) {
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();
    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'Edge Group');
    await joinGroup(pageB, 'Edge Group');
    return { alice, bob, pageA, pageB };
}

test('banner follows a switch while the other member is stalled in Waiting', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);
    test.setTimeout(240_000);

    // Starve bob so the group must wait for him (the real-server scenario:
    // a member whose connection stutters on the big file).
    const unthrottle = await throttle(pageB, 150_000);

    await playMovie(pageA, 'testvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);

    // Give bob time to fall behind - the group should sit in Waiting.
    await pageA.waitForTimeout(10_000);

    // Alice switches the group's media mid-wait.
    await gotoMovieDetail(pageA, 'longvideo');
    await pageA.getByRole('button', { name: 'Play', exact: true }).click({ timeout: 20_000 });
    await pageA.locator('.actionSheet, [role="dialog"]').getByText('Play for everyone').click({ timeout: 15_000 });

    // Both banners must show the new media; the stalled member's banner
    // shows it too even while its own player is behind.
    for (const page of [pageA, pageB]) {
        await expect.poll(async () => bannerState(page), { timeout: 30_000 })
            .toContain('longvideo');
    }
    const bannerB = await bannerState(pageB);
    expect(bannerB, `bob banner while stalled: ${bannerB}`).not.toContain('Nothing playing');

    await unthrottle();
    await expect.poll(async () => isPlaying(pageB), { timeout: 90_000 }).toBe(true);
    await expect.poll(async () => bannerState(pageB), { timeout: 30_000 }).toContain('Playing');

    await alice.close();
    await bob.close();
});

test('banner follows a switch when the initiator leaves a playing group', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);
    test.setTimeout(240_000);

    // Both members are in the player watching longvideo.
    await playMovie(pageA, 'longvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);
    await pageA.waitForTimeout(8_000);

    // Alice leaves mid-play (bob keeps watching); alice then starts a
    // different video through the group path.
    await exitPlayer(pageA);
    await gotoMovieDetail(pageA, 'testvideo');
    await pageA.getByRole('button', { name: 'Play', exact: true }).click({ timeout: 20_000 });
    await pageA.locator('.actionSheet, [role="dialog"]').getByText('Play for everyone').click({ timeout: 15_000 });

    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);

    for (const page of [pageA, pageB]) {
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('testvideo');
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('Playing');
    }

    await alice.close();
    await bob.close();
});
