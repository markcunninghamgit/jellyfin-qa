const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, playMovie, bannerText, isPlaying, videoPosition
} = require('../helpers.mjs');

// The banner must reflect the group's live status at all times: media name,
// play state and member list - especially across mid-session media switches.

// Grab banner state in one shot: text plus the raw Manager groupInfo for
// diagnosis (banner could be stale while groupInfo is fresh, or both stale).
async function bannerState(page) {
    return page.evaluate(() => {
        const el = document.querySelector('[data-syncplay-clock]');
        return el ? el.innerText : '';
    });
}

async function setupTwoSessions(browser) {
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();
    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'Switch Group');
    await joinGroup(pageB, 'Switch Group');
    return { alice, bob, pageA, pageB };
}

// What the REST group list says the group is doing (the banner refreshes
// from this endpoint). Used as a diagnostic when a banner assertion fails:
// if this is right but the banner is wrong, the client dropped the refresh.
async function restGroupState(page) {
    return page.evaluate(async () => {
        const token = JSON.parse(localStorage.getItem('jellyfin_credentials')).Servers[0].AccessToken;
        const r = await fetch('/SyncPlay/List', { headers: { 'Authorization': `MediaBrowser Token="${token}"` } });
        const text = await r.text();
        let groups;
        try {
            groups = JSON.parse(text);
        } catch {
            return [`HTTP ${r.status}: ${text.slice(0, 100)}`];
        }
        return groups.map(g => `${g.GroupName}|${g.State}|${g.PlayingItemName ?? '-'}|${g.CurrentPositionTicks}`);
    });
}

// Real user flow: leave the player the way a user does - browser/router
// back (the player view is destroyed and playback stops, unlike a plain
// hash navigation which can leave the player running in the background).
async function exitPlayer(page) {
    await page.goBack();
    // Playback must actually stop (no video element) for this to count.
    await expect.poll(async () => (await videoPosition(page)) === null, { timeout: 15_000 }).toBe(true);
}

// Visible-card navigation (a hidden .card template sits first in the DOM
// after returning from the player, which stalls .card.first()).
async function gotoMovieDetail(page, title) {
    await page.goto('http://localhost:8096/web/#/movies');
    await page.locator('.card:visible').first().waitFor({ timeout: 30_000 });
    await page.locator('.card:visible').filter({ hasText: title }).first().click();
    await page.getByRole('heading', { name: title }).waitFor({ timeout: 20_000 });
}

async function playFromDetail(page, choice = 'group') {
    // The detail page keeps a hidden .btnPlay template first in the DOM;
    // target the visible play control by role instead.
    await page.getByRole('button', { name: 'Play', exact: true }).click({ timeout: 20_000 });
    const dialogText = choice === 'group' ? 'Play for everyone' : 'Play only for myself';
    await page.locator('.actionSheet, [role="dialog"]').getByText(dialogText).click({ timeout: 15_000 });
}

test('banner shows media and Playing while the group plays', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);

    await playMovie(pageA, 'testvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);

    for (const page of [pageA, pageB]) {
        await expect.poll(async () => bannerState(page), { timeout: 10_000 })
            .toContain('testvideo');
        await expect.poll(async () => bannerState(page), { timeout: 10_000 })
            .toContain('Playing');
    }

    await alice.close();
    await bob.close();
});

test('banner follows a mid-session media switch for every member', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);

    // First item plays for the group.
    await playMovie(pageA, 'testvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => bannerState(pageA), { timeout: 10_000 }).toContain('testvideo');
    await expect.poll(async () => bannerState(pageB), { timeout: 10_000 }).toContain('testvideo');

    // Alice exits the player, browses away, and starts a different video
    // through the group path (the reported repro: both players start the
    // new video but the banner keeps claiming nothing is playing).
    // Note: after returning from the player a hidden .card template sits
    // first in the DOM, so we target visible cards directly instead of
    // using the playMovie helper here.
    await pageA.goto('http://localhost:8096/web/#/home');
    await pageA.waitForTimeout(2000);
    await pageA.goto('http://localhost:8096/web/#/movies');
    await pageA.locator('.card:visible').first().waitFor({ timeout: 30_000 });
    await pageA.locator('.card:visible').filter({ hasText: 'longvideo' }).first().click();
    await pageA.locator('.btnPlay').first().waitFor({ timeout: 20_000 });
    await pageA.locator('.btnPlay').first().click();
    await pageA.locator('.actionSheet, [role="dialog"]').getByText('Play for everyone').click({ timeout: 15_000 });

    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);

    // Both sessions' banners must now name the new item and show Playing.
    for (const page of [pageA, pageB]) {
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('longvideo');
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('Playing');
    }

    await alice.close();
    await bob.close();
});

// The reported repro from the real server: exit the player (real playback
// stop via the player's back button), then start another video through the
// group path. Both players start the new video but the banner reportedly
// kept claiming nothing was playing.
test('banner follows a switch after really exiting the player', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);
    test.setTimeout(180_000);

    await playMovie(pageA, 'testvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => bannerState(pageA), { timeout: 10_000 }).toContain('testvideo');
    await expect.poll(async () => bannerState(pageB), { timeout: 10_000 }).toContain('testvideo');

    // Alice leaves the player the way a user does: back button (playback stops).
    await exitPlayer(pageA);
    await pageA.waitForTimeout(3000);

    // Then plays a different video via the group path.
    await gotoMovieDetail(pageA, 'longvideo');
    await playFromDetail(pageA, 'group');

    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);

    for (const page of [pageA, pageB]) {
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('longvideo');
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('Playing');
    }

    // Diagnostics in the failure path: what does REST say vs the banner?
    console.log('REST after switch A:', await restGroupState(pageA));
    console.log('REST after switch B:', await restGroupState(pageB));
    console.log('banner A:', await bannerState(pageA));
    console.log('banner B:', await bannerState(pageB));

    await alice.close();
    await bob.close();
});

// Same switch, but initiated by the member who did NOT create the group and
// never played the first item.
test('banner follows a switch initiated by the other member', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);
    test.setTimeout(180_000);

    await playMovie(pageA, 'testvideo', 'group');
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => bannerState(pageA), { timeout: 10_000 }).toContain('testvideo');

    await exitPlayer(pageB);
    await pageB.waitForTimeout(3000);
    await gotoMovieDetail(pageB, 'longvideo');
    await playFromDetail(pageB, 'group');

    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);

    for (const page of [pageA, pageB]) {
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('longvideo');
        await expect.poll(async () => bannerState(page), { timeout: 15_000 })
            .toContain('Playing');
    }

    await alice.close();
    await bob.close();
});
