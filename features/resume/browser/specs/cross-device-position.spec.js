const { test, expect } = require('@playwright/test');
const { execSync } = require('node:child_process');
const { login, playMovie, isPlaying, osdTogglePause, videoPosition } = require('../../../../lib/browser/helpers.mjs');
const { api, ADMIN_PW } = require('../../../../lib/api.mjs');

// Cross-device resume overwrite: the same profile watching on two devices
// (here: a real browser client and a REST-harness "phone"). The server
// persists the LAST reported position per (user, item) with no monotonic
// guard, so the only protection is client behavior: a PAUSED client must
// never re-report its stale position (the pause-stops-the-timer fix). A
// device that keeps watching (device B, here) must win over a paused one
// (device A); when A resumes it legitimately takes over again
// (last-write-wins across devices - documented, not judged here).

const HOUR = 3600;
const POS_A = 0.3 * HOUR; // browser watches to 30%
const POS_B = 0.6 * HOUR; // phone watches ahead to 60%
const TICK_MS = 11_000;

// REST "device" (like the Android app): session + now-playing + progress.
class RestDevice {
    constructor(deviceId) {
        this.deviceId = deviceId;
        this.playSessionId = `qa-${deviceId}-${Date.now()}`;
    }

    async call(path, body) {
        return api(path, {
            method: 'POST', token: this.token, deviceId: this.deviceId, body
        });
    }

    async auth() {
        const res = await api('/Users/AuthenticateByName', {
            method: 'POST', deviceId: this.deviceId,
            body: { Username: 'admin', Pw: ADMIN_PW }
        });
        this.token = res.data.AccessToken;
        return this;
    }

    start(itemId, posTicks) {
        return this.call('/Sessions/Playing', {
            ItemId: itemId, PositionTicks: posTicks, PlaySessionId: this.playSessionId
        });
    }

    progress(itemId, posTicks, isPaused) {
        return this.call('/Sessions/Playing/Progress', {
            ItemId: itemId, PositionTicks: posTicks, IsPaused: isPaused,
            PlaySessionId: this.playSessionId
        });
    }

    stop(itemId, posTicks) {
        return this.call('/Sessions/Playing/Stopped', {
            ItemId: itemId, PositionTicks: posTicks, PlaySessionId: this.playSessionId
        });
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
        const r = await fetch('/Items?recursive=true&includeItemTypes=Movie&searchTerm=longvideo&limit=1', {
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

test('a watching device beats a paused device for the resume position', async ({ browser }) => {
    test.setTimeout(210_000);
    const context = await browser.newContext();
    const page = await context.newPage();

    await login(page, 'admin', 'adminadmin');
    const cr = await creds(page);
    const item = await itemId(page, cr.token);
    await markUnplayed(page, cr, item);

    // Device A (browser): watch to 30%, then pause. The pause stops the
    // progress timer (the fix under test) - A will not report again while
    // paused.
    await playMovie(page, 'longvideo', 'solo');
    await expect.poll(() => isPlaying(page), { timeout: 30_000 }).toBe(true);
    await page.evaluate((s) => { document.querySelector('video').currentTime = s; }, POS_A);
    await page.waitForTimeout(TICK_MS);
    await osdTogglePause(page);
    await page.waitForTimeout(1000);
    const pausedAt = await videoPosition(page);
    expect(pausedAt.paused).toBe(true);

    let saved = await savedPosition(page, cr, item);
    expect(saved.posSec).toBeGreaterThanOrEqual(POS_A - 1);

    // Device B (REST "phone"): keeps watching, past A's position.
    const phone = await new RestDevice('qa-cross-device-phone').auth();
    expect((await phone.start(item, POS_B * 10_000_000)).status).toBe(204);
    // A few progress reports while it "plays".
    for (let i = 0; i < 3; i++) {
        await phone.progress(item, (POS_B + i * 5) * 10_000_000, false);
        await page.waitForTimeout(3000);
    }
    saved = await savedPosition(page, cr, item);
    expect(saved.posSec).toBeGreaterThanOrEqual(POS_B);

    // The paused browser must NOT drag the position back while B watches.
    await page.waitForTimeout(2 * TICK_MS); // > two of A's old report intervals
    saved = await savedPosition(page, cr, item);
    expect(saved.posSec).toBeGreaterThanOrEqual(POS_B - 1);
    expect(saved.played).toBe(false);

    // Phone stops cleanly.
    expect((await phone.stop(item, POS_B * 10_000_000)).status).toBe(204);
    await page.waitForTimeout(TICK_MS);
    saved = await savedPosition(page, cr, item);
    expect(saved.posSec).toBeGreaterThanOrEqual(POS_B - 1);

    // When A resumes it legitimately takes over (last-write-wins across
    // devices is the current, documented semantic - the guard is only that
    // stale/paused clients never re-report).
    await osdTogglePause(page);
    await page.waitForTimeout(TICK_MS);
    const resumed = await videoPosition(page);
    expect(resumed.paused).toBe(false);
    saved = await savedPosition(page, cr, item);
    expect(saved.posSec).toBeGreaterThanOrEqual(POS_A - 1);
    expect(saved.posSec).toBeLessThanOrEqual(resumed.time + 12);

    await context.close();
});
