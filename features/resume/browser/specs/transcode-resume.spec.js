const { test, expect } = require('@playwright/test');
const { execSync } = require('node:child_process');
const { login, playMovie, isPlaying, videoPosition } = require('../../../../lib/browser/helpers.mjs');

// Resume behavior on the TRANSCODE path: TheHumanEquationFinal is HEVC and
// transcodes for the web client. Everything the resume suite asserts for
// direct play must hold when the server is also running an encode:
//   1. the session really is transcoding (PlayMethod Transcode + an ffmpeg
//      process in the server container),
//   2. progress reports land while transcoded (saved position within one
//      interval of the player),
//   3. an abrupt close preserves the position,
//   4. the transcode session is torn down afterwards (ffmpeg count back to
//      its baseline).
//
// The ffmpeg assertions need docker access to the server container
// (CONTAINER env, default jellyfin-dev); without it they are skipped.

const CONTAINER = process.env.CONTAINER || 'jellyfin-dev';
const TITLE = 'TheHumanEquationFinal';
const HOUR = 3600;
const POS = 0.25 * HOUR; // 15 min in
const TICK_MS = 11_000;
const WINDOW_SEC = 12;

function ffmpegCount() {
    try {
        const out = execSync(
            `docker exec ${CONTAINER} sh -c 'grep -l ffmpeg /proc/[0-9]*/cmdline 2>/dev/null | wc -l'`,
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
        );
        return parseInt(out.trim(), 10);
    } catch {
        return null; // no docker: skip process-level assertions
    }
}

async function creds(page) {
    return page.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('jellyfin_credentials'));
        const s = raw.Servers[0];
        return { token: s.AccessToken, userId: s.UserId };
    });
}

async function itemId(page, token) {
    const res = await page.evaluate(async ({ token }) => {
        const r = await fetch(`/Items?recursive=true&includeItemTypes=Movie&searchTerm=TheHumanEquation&limit=1`, {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return r.json();
    }, { token });
    return res.Items[0].Id;
}

async function savedPosition(page, { token, userId }, item) {
    const ud = await page.evaluate(async ({ token, userId, item }) => {
        const r = await fetch(`/Users/${userId}/Items/${item}`, {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        return (await r.json()).UserData;
    }, { token, userId, item });
    return { posSec: ud.PlaybackPositionTicks / 10_000_000, played: ud.Played };
}

async function markUnplayed(page, { token, userId }, item) {
    await page.evaluate(async ({ token, userId, item }) => {
        await fetch(`/Users/${userId}/PlayedItems/${item}`, {
            method: 'DELETE',
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
    }, { token, userId, item });
}

// The browser's own session, as the server sees it (PlayMethod, now playing).
async function mySession(page, { token }) {
    return page.evaluate(async ({ token }) => {
        const r = await fetch('/Sessions', { headers: { 'Authorization': `MediaBrowser Token="${token}"` } });
        const list = await r.json();
        // the web client sends its device id on every request; ours is in
        // the Authorization-adjacent ApiClient state - match by client+user
        // via the item we are playing instead: return ALL web sessions
        return list.filter(s => s.Client === 'Jellyfin Web');
    }, { token });
}

test('transcoded playback keeps the resume contract and tears down cleanly', async ({ browser }) => {
    test.setTimeout(240_000);
    const baselineFfmpeg = ffmpegCount();
    const context = await browser.newContext();
    const page = await context.newPage();

    await login(page, 'admin', 'adminadmin');
    const cr = await creds(page);
    const item = await itemId(page, cr.token);
    await markUnplayed(page, cr, item);

    const baseline = await savedPosition(page, cr, item);
    expect(baseline.posSec).toBeLessThan(5);

    // Play the HEVC file; the server must transcode for the web client.
    await playMovie(page, TITLE, 'solo');
    await expect.poll(() => isPlaying(page), { timeout: 120_000 }).toBe(true);

    // Transcode session is live: PlayMethod Transcode + an ffmpeg delta.
    await expect.poll(async () => {
        const sessions = await mySession(page, cr);
        return sessions.some(s => s.PlayState?.PlayMethod === 'Transcode'
            && s.NowPlayingItem?.Name === TITLE);
    }, { timeout: 30_000 }).toBe(true);
    if (baselineFfmpeg !== null) {
        const during = ffmpegCount();
        expect(during).toBeGreaterThan(baselineFfmpeg);
    }

    // Progress reports land on the transcode path too.
    await page.evaluate((seconds) => {
        document.querySelector('video').currentTime = seconds;
    }, POS);
    await page.waitForTimeout(TICK_MS);
    const playing = await videoPosition(page);
    const saved = await savedPosition(page, cr, item);
    expect(saved.played).toBe(false);
    expect(saved.posSec).toBeGreaterThanOrEqual(POS - 1);
    expect(saved.posSec).toBeLessThanOrEqual(playing.time + WINDOW_SEC);

    // Abrupt close (no stop event); the position must survive, and the
    // transcode session must be torn down without a stop.
    await context.close();
    await new Promise(resolve => setTimeout(resolve, 15_000));

    const page2 = await (await browser.newContext()).newPage();
    await login(page2, 'admin', 'adminadmin');
    const cr2 = await creds(page2);
    const after = await savedPosition(page2, cr2, item);
    expect(after.played).toBe(false);
    expect(after.posSec).toBeGreaterThanOrEqual(POS - 1);
    expect(after.posSec).toBeLessThanOrEqual(playing.time + WINDOW_SEC);

    // Teardown: no ffmpeg for this stream remains (back to baseline).
    if (baselineFfmpeg !== null) {
        await expect.poll(() => ffmpegCount(), { timeout: 60_000 }).toBeLessThanOrEqual(baselineFfmpeg);
    }
    await page2.close();
});
