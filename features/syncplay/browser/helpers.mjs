/**
 * Helpers for driving the Jellyfin web client with Playwright.
 * Every helper is plain and composable so specs stay short.
 */

// Base URL; override with JF_BASE env (e.g. a Cloudflare tunnel URL for
// edge-path campaigns).
export const BASE = process.env.JF_BASE || 'http://localhost:8096';

/** Collects SyncPlay-related console diagnostics from a page. */
export function collectSyncPlayLogs(page, sink) {
    page.on('console', (m) => {
        const text = m.text();
        if (/syncplay/i.test(text)) {
            sink.push(`${new Date().toISOString()} ${text}`);
        }
    });
}

/** Logs in with the manual login form and waits for the app to settle. */
export async function login(page, username, password) {
    await page.goto(BASE);
    await page.locator('#txtManualName').fill(username);
    await page.locator('#txtManualPassword').fill(password);
    await page.locator('#txtManualPassword').press('Enter');
    await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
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

/** Navigates to the Movies library. */
export async function gotoMovies(page) {
    await page.goto(`${BASE}/web/#/movies`);
    await page.locator('.card').first().waitFor({ timeout: 30_000 });
}

/**
 * Plays a movie from the details page. While in a group, answers the
 * play-confirmation action sheet with 'group' or 'solo'.
 */
export async function playMovie(page, title, choice = 'group') {
    await gotoMovies(page);
    await page.locator('.card').filter({ hasText: title }).first().click();
    await page.locator('.btnPlay').first().waitFor({ timeout: 20_000 });
    await page.locator('.btnPlay').first().click();

    const dialogText = choice === 'group' ? 'Play for everyone' : 'Play only for myself';
    const sheet = page.locator('.actionSheet, [role="dialog"]');
    // The group-vs-solo sheet only appears when the session is in a group;
    // outside groups playback just starts.
    try {
        await sheet.waitFor({ timeout: 3_000 });
        await sheet.getByText(dialogText).click({ timeout: 15_000 });
    } catch {
        // no sheet - not in a group, playback starts directly
    }
}

/** Whether a confirmation action sheet is currently visible. */
export function confirmSheet(page) {
    return page.locator('.actionSheet, [role="dialog"]');
}

/** Pauses/unpauses via the video OSD button. */
export async function osdTogglePause(page) {
    // Summon the OSD like a user would: the controls auto-hide after a few
    // seconds of no pointer movement, leaving .btnPause in the DOM but
    // invisible to clicks. If the click cannot land in time, fall back to
    // the keyboard shortcut, which needs no visible OSD.
    await page.mouse.move(640, 640);
    try {
        await page.locator('.btnPause').first().click({ timeout: 3000 });
    } catch {
        await page.keyboard.press('k');
    }
}

/** Current playback position of the first video element, in seconds. */
export async function videoPosition(page) {
    return page.evaluate(() => {
        const v = document.querySelector('video');
        return v ? { time: v.currentTime, paused: v.paused, ready: v.readyState } : null;
    });
}

/** True if the player is showing and playing. */
export async function isPlaying(page) {
    const s = await videoPosition(page);
    return !!s && !s.paused && s.ready >= 3;
}

/**
 * Simulates a network stall on the given page by dispatching the DOM event
 * the html player translates into SyncPlay buffering updates. This drives
 * the real wrapper -> Manager -> server pipeline without depending on how
 * much the browser happens to have buffered (throttling a direct-play file
 * is not deterministic: the player can hold minutes of buffer ahead).
 * stall=true dispatches 'waiting' (member stalls, group waits),
 * stall=false dispatches 'playing' (member recovered, group resumes).
 */
export async function simulateStall(page, stall = true) {
    await page.evaluate((isStall) => {
        const video = document.querySelector('video');
        if (!video) throw new Error('no video element');
        video.dispatchEvent(new Event(isStall ? 'waiting' : 'playing'));
    }, stall);
}

/** Simulates a slow network for this page (bytes per second). */
export async function throttle(page, bytesPerSecond) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 100,
        downloadThroughput: bytesPerSecond,
        uploadThroughput: bytesPerSecond
    });
    return async () => {
        await cdp.send('Network.emulateNetworkConditions', {
            offline: false,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1
        });
        await cdp.detach();
    };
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
