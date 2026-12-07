const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, playMovie, osdTogglePause,
    videoPosition, isPlaying, bannerText, confirmSheet, leaveGroup
} = require('../helpers.mjs');

// Group playback semantics: confirmations, play/pause propagation,
// and the solo path.

async function setupTwoSessions(browser) {
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();
    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'Playback Group');
    await joinGroup(pageB, 'Playback Group');
    return { alice, bob, pageA, pageB };
}

test('playing asks group vs solo and syncs both players', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);

    // The confirmation sheet names the group and offers both paths.
    await pageA.goto('http://localhost:8096/web/#/movies');
    await pageA.locator('.card').first().waitFor();
    await pageA.locator('.card').filter({ hasText: 'testvideo' }).first().click();
    await pageA.locator('.btnPlay').first().click();

    await expect(confirmSheet(pageA)).toContainText('Playback Group');
    await pageA.getByText('Play for everyone').click();

    // Both players end up playing the group queue.
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);

    const posA = await videoPosition(pageA);
    const posB = await videoPosition(pageB);
    expect(Math.abs(posA.time - posB.time)).toBeLessThan(5);

    await alice.close();
    await bob.close();
});

test('pause by one member pauses the other member', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);

    await playMovie(pageA, 'testvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 60_000 }).toBe(true);

    await osdTogglePause(pageA);
    // Note: in a Playing group a pause first waits for all members to be
    // ready, then settles into Paused; both players must end up paused.
    await expect.poll(async () => (await videoPosition(pageB)).paused, { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await videoPosition(pageA)).paused, { timeout: 30_000 }).toBe(true);

    await alice.close();
    await bob.close();
});

test('solo play does not disturb the group member', async ({ browser }) => {
    const { alice, bob, pageA, pageB } = await setupTwoSessions(browser);

    // Bob stays idle (no local playback). Alice plays something for
    // herself only: bob must not get any playback or state disturbance.
    await playMovie(pageA, 'longvideo', 'solo');
    await expect.poll(async () => isPlaying(pageA), { timeout: 60_000 }).toBe(true);

    const posB = await videoPosition(pageB);
    expect(posB).toBeNull(); // bob never started a player

    // The group banner on bob's side still shows the group (idle).
    const text = await bannerText(pageB);
    expect(text).toContain('Playback Group');

    await alice.close();
    await bob.close();
});
