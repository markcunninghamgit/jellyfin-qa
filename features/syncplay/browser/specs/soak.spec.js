const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, playMovie, isPlaying, videoPosition,
    throttle, bannerText, collectSyncPlayLogs
} = require('../helpers.mjs');

// Long-running soak test of a SyncPlay group. Opt-in because of duration:
//   SOAK_MINUTES=10  -> run for 10 minutes
//   SOAK_MEDIA=human -> play TheHumanEquationFinal (HEVC/transcode stress)
// Every sample is logged to stdout so drift patterns are visible afterwards.

test('soak: two members stay synced over time', async ({ browser }) => {
    test.skip(!process.env.SOAK_MINUTES, 'set SOAK_MINUTES (e.g. 10) to run the soak test');

    const minutes = parseInt(process.env.SOAK_MINUTES, 10);
    // Playwright's default per-test timeout (180 s) is far below the soak
    // duration; allow the run plus startup and settling.
    test.setTimeout((minutes + 8) * 60_000);
    const media = process.env.SOAK_MEDIA === 'human'
        ? 'TheHumanEquationFinal2026'
        : 'longvideo';
    const throttleAfterMinutes = parseInt(process.env.SOAK_THROTTLE_MIN || '0', 10);
    const logs = [];

    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();
    collectSyncPlayLogs(pageA, logs);
    collectSyncPlayLogs(pageB, logs);

    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'Soak Group');
    await joinGroup(pageB, 'Soak Group');

    await playMovie(pageA, media, 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 180_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 180_000 }).toBe(true);

    const started = Date.now();
    const samples = [];
    let unthrottle = null;

    while (Date.now() - started < minutes * 60_000) {
        const elapsed = (Date.now() - started) / 1000;
        const posA = await videoPosition(pageA);
        const posB = await videoPosition(pageB);
        const drift = posA && posB ? posA.time - posB.time : null;
        samples.push({ elapsed, a: posA?.time, b: posB?.time, drift });

        console.log(`SOAK t=${elapsed.toFixed(0)}s a=${posA?.time?.toFixed(2)} b=${posB?.time?.toFixed(2)} drift=${drift?.toFixed(2)} pausedA=${posA?.paused} pausedB=${posB?.paused}`);

        if (throttleAfterMinutes && !unthrottle && elapsed > throttleAfterMinutes * 60) {
            console.log('SOAK: throttling member B');
            unthrottle = await throttle(pageB, 40 * 1024);
        } else if (unthrottle && elapsed > (throttleAfterMinutes + 2) * 60) {
            console.log('SOAK: unthrottling member B');
            await unthrottle();
            unthrottle = null;
        }

        await pageA.waitForTimeout(10_000);
    }

    // Assertions over the whole run: no fatal stalls, drift bounded.
    const valid = samples.filter(s => s.drift !== null);
    const maxDrift = Math.max(...valid.map(s => Math.abs(s.drift)));
    console.log(`SOAK: ${valid.length} samples, max drift ${maxDrift.toFixed(2)}s`);
    console.log('SOAK: banner A:', await bannerText(pageA));
    console.log(`SOAK: ${logs.length} SyncPlay console lines`);

    // Allow generous tolerance: sync corrections (SkipToSync) keep clients
    // within a couple of seconds; occasional waits may freeze both sides.
    expect(maxDrift).toBeLessThan(10);
    expect(valid.length).toBeGreaterThan(Math.max(1, Math.floor(minutes * 5)));

    await alice.close();
    await bob.close();
});
