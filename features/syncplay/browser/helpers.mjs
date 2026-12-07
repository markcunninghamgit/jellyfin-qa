/**
 * SyncPlay-specific helpers for driving the Jellyfin web client with
 * Playwright. Generic client helpers (login, playback, throttling) live in
 * lib/browser/helpers.mjs and are re-exported here so existing specs keep
 * their single import.
 */

export {
    BASE, login, gotoMovies, playMovie, confirmSheet, osdTogglePause,
    videoPosition, isPlaying, simulateStall, throttle
} from '../../../lib/browser/helpers.mjs';

/** Collects SyncPlay-related console diagnostics from a page. */
export function collectSyncPlayLogs(page, sink) {
    page.on('console', (m) => {
        const text = m.text();
        if (/syncplay/i.test(text)) {
            sink.push(`${new Date().toISOString()} ${text}`);
        }
    });
}

/** Opens the toolbar SyncPlay menu. */
export async function openSyncPlayMenu(page) {
    await page.getByRole('button', { name: 'SyncPlay' }).click();
    await page.locator('#app-sync-play-menu').waitFor();
}

/** Creates a group with the given name via the create-group dialog. */
export async function createGroup(page, groupName) {
    await openSyncPlayMenu(page);
    await page.locator('#app-sync-play-menu').getByText('Create a new group').click();
    const input = page.locator('#sync-play-group-name');
    await input.waitFor();
    await input.fill(groupName);
    await page.getByRole('button', { name: 'OK' }).click();
    await expectInGroup(page, groupName);
}

/** Joins the named group from the SyncPlay menu. */
export async function joinGroup(page, groupName) {
    await openSyncPlayMenu(page);
    const item = page.locator('#app-sync-play-menu li').filter({ hasText: groupName });
    await item.locator('button').last().click();
    await expectInGroup(page, groupName);
}

/** Leaves the current group. */
export async function leaveGroup(page) {
    await openSyncPlayMenu(page);
    // The leave item renders as a button inside the actionsheet menu.
    await page.locator('#app-sync-play-menu').getByRole('button', { name: 'Leave group' }).click();
    await page.locator('[data-syncplay-clock]').waitFor({ state: 'detached', timeout: 15_000 });
}

/** Waits until the group banner shows we are in the named group. */
export async function expectInGroup(page, groupName) {
    await page
        .locator('[data-syncplay-clock]')
        .filter({ hasText: groupName })
        .waitFor({ timeout: 20_000 });
}

/** The group banner text (name — state — media — members). */
export function banner(page) {
    return page.locator('[data-syncplay-clock]');
}

/** The waiting strip ("Waiting for ..."), if visible. */
export function waitingStrip(page) {
    return page.locator('text=/Waiting for /');
}

/** The follower-tab banner ("SyncPlay is playing in another tab ..."). */
export function otherTabBanner(page) {
    return page.locator('#syncplay-othertab-banner');
}

/** Reads the group position estimate from the banner media text. */
export async function bannerText(page) {
    return (await banner(page).textContent()) || '';
}
