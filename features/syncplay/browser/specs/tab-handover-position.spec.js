const { test, expect } = require('@playwright/test');
const {
    login, createGroup, playMovie, banner, otherTabBanner, videoPosition
} = require('../helpers.mjs');

// TABSDET3 finding (2026-12-07 20:20:37): at a tab-leadership handover the
// new leader tab adopted a playing group and its video OPENED at
// group position + all play time since the last queue change (the client
// re-advanced the queue update's StartPositionTicks, which the server had
// already advanced to the current position, from the queue's LastChange
// timestamp — a double count). The fresh video then reported that
// never-visited position to /Sessions/Playing/Progress, dragging the saved
// resume position backward (1058s -> 874s while the group was at 684s).
//
// Root cause fixed in jellyfin-web-contrib syncplay-fork (QueueCore
// startPlayback): the adopted tab must open WITHIN SYNC TOLERANCE of the
// group position — never at group position + elapsed-since-queue-change.
//
// NOTE: must not run while a chaos campaign holds the server (group churn
// from other actors breaks the tight position assertions). Runnable after
// the campaign ends (TABSDET4 until ~00:06 UTC).

// The group's current position per the server's own REST view, read inside
// the page session (same source of truth the banner refreshes from).
async function groupPosition(page, groupName) {
    return page.evaluate(async (groupName) => {
        const token = JSON.parse(localStorage.getItem('jellyfin_credentials')).Servers[0].AccessToken;
        const r = await fetch('/SyncPlay/List', {
            headers: { 'Authorization': `MediaBrowser Token="${token}"` }
        });
        const groups = await r.json();
        const g = groups.find(g => g.GroupName === groupName);
        return g ? { posS: g.CurrentPositionTicks / 10_000_000, state: g.State } : null;
    }, groupName);
}

test('handover to a fresh tab opens playback at the group position, not group position + time since the last queue change', async ({ browser }) => {
    test.setTimeout(300_000);
    const context = await browser.newContext();
    const leader = await context.newPage();
    const survivor = await context.newPage();
    const groupName = 'Handover Position Group';

    await login(leader, 'admin', 'adminadmin');
    await createGroup(leader, groupName);
    await playMovie(leader, 'longvideo', 'group');

    // The survivor tab loads the app like any second tab of the same login;
    // it is a follower (no player) until it inherits the leadership lock.
    await survivor.goto('http://localhost:8096/web/#/home');
    await expect(otherTabBanner(survivor)).toBeVisible({ timeout: 30_000 });

    // Let the group play UNDISTURBED (no queue change) for a while: the
    // queue's LastChange stays at the play start, so the pre-fix client's
    // double-counted estimate would open the survivor this far AHEAD of the
    // group. 60s makes the bug shape unambiguous (>= 60s off) while keeping
    // the runtime bounded; the fix opens within sync tolerance (~1-2s).
    const playS = 60;
    await leader.waitForTimeout(playS * 1000);

    const before = await groupPosition(survivor, groupName);
    expect(before).not.toBeNull();
    expect(before.state).toBe('Playing');

    // Close the leader: the Web Lock passes to the survivor, which adopts
    // the membership via the quiet-restore join (the exact TABSDET3 path).
    await leader.close();

    await expect(otherTabBanner(survivor)).toBeHidden({ timeout: 30_000 });
    await expect(banner(survivor)).toContainText(groupName, { timeout: 30_000 });

    // The adopted video appears (paused for the ready handshake) — grab its
    // OPEN position as soon as it exists, before sync corrections move it.
    let open = null;
    await expect.poll(async () => {
        const v = await videoPosition(survivor);
        if (v) { open = v; return true; }
        return false;
    }, { timeout: 60_000, intervals: [500] }).toBe(true);

    const after = await groupPosition(survivor, groupName);
    expect(after).not.toBeNull();

    // The pinned behavior: the adopting tab opens AT the group position.
    // Pre-fix this fails by ~playS (opens at group position + playS); the
    // saved resume position regression (1058 -> 874) was this overshoot
    // being reported as real playback.
    const diffS = Math.abs(open.time - after.posS);
    expect(diffS).toBeLessThan(10);

    await context.close();
});
