const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, leaveGroup, playMovie,
    banner, bannerText, videoPosition, otherTabBanner
} = require('../helpers.mjs');

// Tab leadership (D6): all tabs of one browser profile are one session
// server-side; only the leading tab may run SyncPlay playback.

test('follower tab shows the other-tab banner and never plays', async ({ browser }) => {
    const context = await browser.newContext();
    const leader = await context.newPage();
    const follower = await context.newPage();

    await login(leader, 'admin', 'adminadmin');
    await createGroup(leader, 'Tabs Group');
    await playMovie(leader, 'longvideo', 'group');

    // The follower tab loads the app like any second tab of the same login.
    await follower.goto('http://localhost:8096/web/#/home');

    // It must show the passive other-tab banner, not a player.
    await expect(otherTabBanner(follower)).toBeVisible({ timeout: 30_000 });
    const text = await otherTabBanner(follower).textContent();
    expect(text).toContain('Tabs Group');

    const video = await videoPosition(follower);
    expect(video).toBeNull();

    // The leader keeps playing undisturbed.
    await expect(banner(leader)).toBeVisible();
    await context.close();
});

test('leader tab closing passes SyncPlay to the surviving tab', async ({ browser }) => {
    const context = await browser.newContext();
    const leader = await context.newPage();
    const survivor = await context.newPage();

    await login(leader, 'admin', 'adminadmin');
    await createGroup(leader, 'Handover Group');
    await playMovie(leader, 'longvideo', 'group');

    await survivor.goto('http://localhost:8096/web/#/home');
    await expect(otherTabBanner(survivor)).toBeVisible({ timeout: 30_000 });

    // Close the leader: the Web Lock passes to the surviving tab, which
    // adopts the membership (quiet restore) and resumes playback.
    await leader.close();

    await expect(otherTabBanner(survivor)).toBeHidden({ timeout: 30_000 });
    await expect(banner(survivor)).toBeVisible({ timeout: 30_000 });
    await expect(banner(survivor)).toContainText('Handover Group', { timeout: 30_000 });

    // Playback resumes on the survivor without disturbing the group.
    await expect.poll(async () => {
        const v = await videoPosition(survivor);
        return v?.time ?? -1;
    }, { timeout: 60_000, intervals: [2000] }).toBeGreaterThan(0);

    await leaveGroup(survivor);
    await context.close();
});
