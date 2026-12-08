const { test, expect } = require('@playwright/test');
const { login, playMovie, isPlaying } = require('../helpers.mjs');

// Regression spec for the OSD/global key handler stealing keystrokes from
// the SyncPlay group-creation dialog.
//
// While the video player (OSD route) is active, its document-level keydown
// handler interprets f (fullscreen), m (mute) and space (play/pause) as
// player commands. When the SyncPlay group-creation dialog is opened on top
// of the player, those keys must instead reach the focused group-name input.

// Contains a single 'f' (fullscreen toggle), a single 'm' (mute toggle) and
// a space (play/pause) so a stolen key leaves a detectable player state.
const TYPED = 'fm abc';

/** Player-visible state that the stolen keys would change. */
async function playerState(page) {
    return page.evaluate(() => {
        const video = document.querySelector('video');
        return {
            muted: video ? video.muted : null,
            paused: video ? video.paused : null,
            fullscreen: !!document.fullscreenElement
        };
    });
}

test('SyncPlay group-name input receives keys while the player is open', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    await login(page, 'admin', 'adminadmin');

    // Watch testvideo on our own (fresh session, not in a group), so
    // playback starts directly and the player OSD route becomes active.
    await playMovie(page, 'testvideo');
    await expect.poll(async () => isPlaying(page), { timeout: 60_000 }).toBe(true);

    // Wake the OSD header and open the SyncPlay group-creation dialog.
    await page.mouse.move(640, 200);
    await page.getByRole('button', { name: 'SyncPlay' }).click();
    await page.locator('#app-sync-play-menu').getByText('Create a new group').click();

    const input = page.locator('#sync-play-group-name');
    await input.waitFor();
    // Focus and clear the pre-filled default group name.
    await input.click();
    await input.fill('');

    // Type through the real keyboard so the page's key handlers run.
    await page.keyboard.type(TYPED);

    // The typed text must land in the input.
    await expect(input).toHaveValue(TYPED);

    // The player must not have reacted to the keystrokes.
    const state = await playerState(page);
    expect(state.muted, 'player must not be muted').toBe(false);
    expect(state.paused, 'player must not be paused by space').toBe(false);
    expect(state.fullscreen, 'player must not enter fullscreen').toBe(false);

    await context.close();
});
