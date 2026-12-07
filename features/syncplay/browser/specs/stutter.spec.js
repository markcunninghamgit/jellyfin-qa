const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, playMovie, throttle, waitingStrip, simulateStall,
    isPlaying, videoPosition, collectSyncPlayLogs
} = require('../helpers.mjs');

// The stutter scenarios: a slow member makes the group wait, and the waiting
// state must be surfaced ("Waiting for <member> to catch up…"), then recover.
// Uses the long direct-play file so throttling reliably starves the player.

const SLOW = 40 * 1024; // 40 KB/s: starves a 1080p stream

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

// The fully realistic variant: an actual network throttle starves the
// player. Not deterministic (depends on how much the browser has buffered
// ahead), so env-gated and run with generous timeouts.
test('a real network throttle eventually stalls the member', async ({ browser }) => {
    test.skip(!process.env.STUTTER_NET, 'set STUTTER_NET=1 to run the network throttle test');
    // The stall only happens once the pre-buffered content drains, which
    // can take many minutes - the expect window below (600 s) must fit
    // inside the test timeout, so raise it past the default 180 s cap.
    test.setTimeout(720_000);

    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();

    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'Throttle Group');
    await joinGroup(pageB, 'Throttle Group');

    await playMovie(pageA, 'longvideo', 'group');
    await expect.poll(async () => isPlaying(pageA), { timeout: 90_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 90_000 }).toBe(true);

    const unthrottle = await throttle(pageB, SLOW);
    // Long window: the buffered-ahead amount varies between runs.
    await expect(waitingStrip(pageA)).toContainText('bob@', { timeout: 600_000 });
    await unthrottle();
    await waitingStrip(pageA).waitFor({ state: 'detached', timeout: 120_000 });
    await expect.poll(async () => isPlaying(pageA), { timeout: 120_000 }).toBe(true);
    await expect.poll(async () => isPlaying(pageB), { timeout: 120_000 }).toBe(true);

    await alice.close();
    await bob.close();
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
