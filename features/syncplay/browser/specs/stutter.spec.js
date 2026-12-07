const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, playMovie, waitingStrip, simulateStall,
    isPlaying, videoPosition, collectSyncPlayLogs
} = require('../helpers.mjs');

// The stutter scenarios: a slow member makes the group wait, and the waiting
// state must be surfaced ("Waiting for <member> to catch up…"), then recover.
// The DOM-event variant drives the pipeline deterministically; the env-gated
// variant below starves the real data path through the rate-limit proxy.

test('a stalled member triggers the waiting strip on the other member', async ({ browser }) => {
    const logs = [];
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();
    collectSyncPlayLogs(pageA, logs);

    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'Stutter Group');
    await joinGroup(pageB, 'Stutter Group');

    await playMovie(pageA, 'longvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 90_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 90_000 }).toBe(true);

    // Bob stalls mid-playback (real pipeline: wrapper debounce -> Buffering
    // request -> server pauses the group in Waiting state). Alice must see
    // the waiting strip naming bob, and her player must pause.
    await simulateStall(pageB, true);
    await expect(waitingStrip(pageA)).toContainText('bob@', { timeout: 30_000 });
    await expect.poll(async () => (await videoPosition(pageA)).paused, { timeout: 30_000 }).toBe(true);

    // Recovery: bob catches up, the strip disappears and playback resumes.
    await simulateStall(pageB, false);
    await waitingStrip(pageA).waitFor({ state: 'detached', timeout: 90_000 });
    await expect.poll(async () => isPlaying(pageA), { timeout: 90_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 90_000 }).toBe(true);

    // Positions must re-converge after recovery.
    await pageA.waitForTimeout(5000);
    const posA = await videoPosition(pageA);
    const posB = await videoPosition(pageB);
    expect(Math.abs(posA.time - posB.time)).toBeLessThan(5);

    console.log('syncplay diagnostics collected:', logs.length, 'lines');
    await alice.close();
    await bob.close();
});

// The real-network stall: bob's ENTIRE client (UI, websocket, video data)
// goes through lib/rate-limit-proxy.mjs, which paces bytes at the TCP
// level. CDP Network.emulateNetworkConditions cannot do this - it does
// not apply to the media stack's range requests in Chromium (verified:
// under a 40 KB/s CDP throttle the video element buffers at full speed).
// Env-gated and long: bob joins at full speed, then the proxy drops to
// 40 KB/s mid-play and the group must wait for him and recover.
const SLOW_RATE = 40 * 1024; // 40 KB/s vs a ~10 Mbps stream: starves fast

test('a real network throttle eventually stalls the member', async ({ browser }) => {
    test.skip(!process.env.STUTTER_NET, 'set STUTTER_NET=1 to run the network throttle test');
    test.setTimeout(720_000);
    const { startRateLimitProxy } = require('../../../../lib/rate-limit-proxy.mjs');
    const proxy = await startRateLimitProxy({ bytesPerSec: Infinity }); // unthrottled until mid-play

    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();

    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob', proxy.baseUrl);
    await createGroup(pageA, 'Throttle Group');
    await joinGroup(pageB, 'Throttle Group');

    await playMovie(pageA, 'longvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 90_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 90_000 }).toBe(true);

    // Starve bob's data path mid-play.
    proxy.setRate(SLOW_RATE);
    // The stall happens once the pre-buffered window (~15-20 s of a
    // ~10 Mbps stream) drains; generous window for slower fills.
    await expect(waitingStrip(pageA)).toContainText('bob@', { timeout: 300_000 });

    // Unthrottle: the group must resume and both must be playing again.
    proxy.setRate(Infinity);
    await waitingStrip(pageA).waitFor({ state: 'detached', timeout: 120_000 });
    await expect.poll(async () => isPlaying(pageA), { timeout: 120_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 120_000 }).toBe(true);

    await alice.close();
    await bob.close();
    await proxy.close();
});

// The real-world stutter case: a purchased HEVC file (transcodes for the
// web client). Run with STUTTER_HEVC=1; heavy, kept out of the default run.
test('HEVC transcode stress: group stays synced through re-buffers', async ({ browser }) => {
    test.skip(!process.env.STUTTER_HEVC, 'set STUTTER_HEVC=1 to run the HEVC stress test');

    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();

    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'HEVC Stress');
    await joinGroup(pageB, 'HEVC Stress');

    await playMovie(pageA, 'TheHumanEquationFinal', 'group');

    // Both members must reach playing state despite the transcode.
    await expect.poll(async () => isPlaying(pageA), { timeout: 180_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 180_000 }).toBe(true);

    // Give it a sustained run and sample positions.
    await pageA.waitForTimeout(30_000);
    const posA = await videoPosition(pageA);
    const posB = await videoPosition(pageB);
    expect(Math.abs(posA.time - posB.time)).toBeLessThan(10);

    await alice.close();
    await bob.close();
});
