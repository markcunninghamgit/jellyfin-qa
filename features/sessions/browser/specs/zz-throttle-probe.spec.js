const { test } = require('@playwright/test');
const { login, playMovie, isPlaying, throttle } = require('../../../../lib/browser/helpers.mjs');
test('probe: does CDP throttle bite the video stack', async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await (await browser.newContext()).newPage();
    await login(page, 'admin', 'adminadmin');
    await playMovie(page, 'longvideo', 'solo');
    await test.expect.poll(() => isPlaying(page), { timeout: 30_000 }).toBe(true);
    const un = await throttle(page, 40 * 1024);
    for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(10_000);
        const s = await page.evaluate(() => {
            const v = document.querySelector('video');
            const b = v.buffered;
            return { t: v.currentTime, bufEnd: b.length ? b.end(b.length - 1) : 0, paused: v.paused, ready: v.readyState };
        });
        console.log(`PROBE ${i}: t=${s.t.toFixed(1)} buffered=${s.bufEnd.toFixed(1)} ahead=${(s.bufEnd - s.t).toFixed(1)} paused=${s.paused} ready=${s.ready}`);
    }
    await un();
});
