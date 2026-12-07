/**
 * Generic helpers for driving the Jellyfin web client with Playwright.
 * Every helper is plain and composable so specs stay short.
 *
 * Feature-specific helpers (e.g. the SyncPlay group menu) live under
 * features/<area>/browser/ and build on these.
 */

// Base URL; override with JF_BASE env (e.g. a Cloudflare tunnel URL for
// edge-path campaigns).
export const BASE = process.env.JF_BASE || 'http://localhost:8096';

/** Logs in with the manual login form and waits for the app to settle. */
export async function login(page, username, password, base = BASE) {
    await page.goto(base);
    await page.locator('#txtManualName').fill(username);
    await page.locator('#txtManualPassword').fill(password);
    await page.locator('#txtManualPassword').press('Enter');
    await page.getByRole('button', { name: 'SyncPlay' }).waitFor({ timeout: 30_000 });
}

/** Navigates to the Movies library. */
export async function gotoMovies(page, base = BASE) {
    await page.goto(`${base}/web/#/movies`);
    // .card first-in-DOM is a hidden backdropCard from drawer chrome; wait
    // for ANY visible card instead (a .first() wait never resolves).
    await page.locator('.card:visible').first().waitFor({ timeout: 30_000 });
}

/**
 * Plays a movie from the details page. While in a SyncPlay group, answers the
 * play-confirmation action sheet with 'group' or 'solo'.
 */
export async function playMovie(page, title, choice = 'group', base = BASE) {
    await gotoMovies(page, base);
    await page.locator('.card').filter({ hasText: title }).first().click();
    await page.locator('.btnPlay').first().waitFor({ timeout: 20_000 });
    await page.locator('.btnPlay').first().click();

    const dialogText = choice === 'group' ? 'Play for everyone' : 'Play only for myself';
    const sheet = confirmSheet(page);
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
 * the html player translates into buffering updates (the SyncPlay wrapper
 * forwards these to the group manager). stall=true dispatches 'waiting'
 * (member stalls, group waits), stall=false dispatches 'playing' (member
 * recovered, group resumes).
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
