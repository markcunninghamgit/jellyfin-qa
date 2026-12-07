const { test, expect } = require('@playwright/test');
const {
    login, createGroup, joinGroup, leaveGroup, expectInGroup,
    banner, bannerText, collectSyncPlayLogs
} = require('../helpers.mjs');

// Group lifecycle: creation with a chosen name, joining from a second session,
// member visibility, refresh adoption, and leaving.

test('create a named group and see the persistent banner', async ({ page }) => {
    const logs = [];
    collectSyncPlayLogs(page, logs);

    await login(page, 'admin', 'adminadmin');
    await createGroup(page, 'Lifecycle Group');

    await expect(banner(page)).toBeVisible();
    const text = await bannerText(page);
    expect(text).toContain('Lifecycle Group');
    expect(text).toContain('Idle');
});

test('second session joins and appears in the member list', async ({ browser }) => {
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const pageA = await alice.newPage();
    const pageB = await bob.newPage();

    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(pageA, 'Shared Group');
    await joinGroup(pageB, 'Shared Group');

    // Alice's banner must list bob@<device>.
    await expect(banner(pageA)).toContainText('bob@', { timeout: 20_000 });
    // Bob sees his own (you) marker.
    await expect(banner(pageB)).toContainText('(you)');

    await alice.close();
    await bob.close();
});

test('page refresh keeps the group membership (adoption or remembered rejoin)', async ({ browser }) => {
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const page = await alice.newPage();
    const pageB = await bob.newPage();

    await login(page, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');
    await createGroup(page, 'Refresh Group');
    await joinGroup(pageB, 'Refresh Group');

    // Reload alice's page: whether the server kept her session (fast reload,
    // adopted via IsMember) or ended it (slow reload, remembered rejoin),
    // the client must end up back in the group.
    await page.reload();
    await expectInGroup(page, 'Refresh Group');
    const text = await bannerText(page);
    expect(text).toContain('Refresh Group');

    // The group still has both members afterwards.
    await expect(banner(page)).toContainText('bob@', { timeout: 20_000 });

    await alice.close();
    await bob.close();
});

test('leaving removes the banner', async ({ page }) => {
    await login(page, 'admin', 'adminadmin');
    await createGroup(page, 'Leave Group');
    await leaveGroup(page);
    await expect(banner(page)).toHaveCount(0);
});
