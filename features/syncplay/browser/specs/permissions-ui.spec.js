const { test, expect } = require('@playwright/test');
const {
    BASE, login, openSyncPlayMenu, expectInGroup
} = require('../helpers.mjs');

// SyncPlay group-visibility UI spec (P5 web lane).
//
// Drives the real web UI against a server with the group-permissions feature
// (image jellyfin-mybuild:permsweb, container on :8097 - NOT the shared
// :8096 server). Complements features/syncplay/api/permissions-test.mjs,
// which pins the API contract; this spec pins the UI surface:
//
//   1. the create-group dialog's Private toggle sends Visibility='Private'
//   2. the private badge renders (owner's in-group view and other sessions)
//   3. a non-invited user does not see the group, and a refused join
//      surfaces the GroupAccessDenied toast ("ask the owner for an invite")
//   4. the owner invites via the UI (user picker + pending-invite row)
//   5. the invitee gets the InviteReceived dialog and accepts it -> joins
//   6. decline (via the group-list action) and revoke (via the pending-invite
//      row) work from the UI
//   7. SOLO: the owner's second device joins their private group with no
//      invite, straight from the group list
//
// Users: admin/adminadmin (owner), bob/bobbob (invitee),
// carol/carolcarol (created by the spec, decline/revoke path).
// Run: JF_BASE=http://localhost:8097 npx playwright test \
//   --config features/syncplay/browser/playwright.config.js permissions-ui

const GROUP_NAME = 'Private UI Group';

/** REST call from the page's own session (token + device of that page). */
async function rest(page, path, method = 'GET', body) {
    return page.evaluate(async ({ path, method, body }) => {
        const token = JSON.parse(localStorage.getItem('jellyfin_credentials')).Servers[0].AccessToken;
        const res = await fetch(path, {
            method,
            headers: {
                Authorization: `MediaBrowser Token="${token}"`,
                'Content-Type': 'application/json'
            },
            body: body ? JSON.stringify(body) : undefined
        });
        let data = null;
        try { data = await res.json(); } catch { /* no body */ }
        return { status: res.status, data };
    }, { path, method, body });
}

async function findGroup(page, name) {
    const { data } = await rest(page, '/SyncPlay/List');
    return (data || []).find(g => g.GroupName === name);
}

/** Creates a group via the real UI, with the Private toggle set or not. */
async function createGroupViaDialog(page, name, isPrivate) {
    await openSyncPlayMenu(page);
    await page.locator('#app-sync-play-menu').getByText('Create a new group').click();
    const input = page.locator('#sync-play-group-name');
    await input.waitFor();
    await input.fill(name);
    if (isPrivate) {
        await page.getByText('Private (invite only)').click();
    }
    await page.getByRole('button', { name: 'OK' }).click();
    await expectInGroup(page, name);
}

test('private group: hidden, denied join surfaced, invite accepted via the UI', async ({ browser }) => {
    test.setTimeout(150_000);
    const adminCtx = await browser.newContext();
    const bobCtx = await browser.newContext();
    const pageA = await adminCtx.newPage();
    const pageB = await bobCtx.newPage();
    await login(pageA, 'admin', 'adminadmin');
    await login(pageB, 'bob', 'bobbob');

    // 1. Create a private group via the dialog's Private toggle.
    await createGroupViaDialog(pageA, GROUP_NAME, true);
    const group = await findGroup(pageA, GROUP_NAME);
    expect(group).toBeTruthy();
    expect(group.Visibility).toBe('Private');

    // 2. The private badge renders in the owner's in-group view, which is
    //    also where the owner's invite affordance lives.
    await openSyncPlayMenu(pageA);
    const menuA = pageA.locator('#app-sync-play-menu');
    await expect(menuA.getByText('Private', { exact: true })).toBeVisible();

    // 3. Bob does not see the group at all.
    await openSyncPlayMenu(pageB);
    const menuB = pageB.locator('#app-sync-play-menu');
    await expect(menuB).not.toContainText(GROUP_NAME);

    // 4. Bob's join attempt (from his own session) is refused and the
    //    GroupAccessDenied websocket update surfaces a clear message.
    const join = await rest(pageB, '/SyncPlay/Join', 'POST', { GroupId: group.GroupId });
    expect(join.status).toBe(403);
    await pageB.locator('.toast')
        .filter({ hasText: 'This group is private. Ask the group owner for an invite.' })
        .waitFor({ timeout: 15_000 });

    // 5. Admin invites bob via the user picker.
    await menuA.locator('[data-testid="sync-play-invite-user"]').click();
    await pageA.getByRole('dialog').getByText('bob', { exact: true }).click();
    await pageA.locator('.toast').filter({ hasText: 'Invited bob.' }).waitFor({ timeout: 15_000 });
    await expect(menuA.locator('[data-testid="sync-play-pending-invite"]'))
        .toContainText('bob');
    await expect(menuA.locator('[data-testid="sync-play-revoke-invite"]')).toBeVisible();

    // 6. Bob got the InviteReceived dialog, and his group list shows the
    //    Invited badge with accept/decline actions.
    await expect(pageB.getByRole('dialog'))
        .toContainText(`You've been invited to the group "${GROUP_NAME}" by admin.`);
    await expect(menuB.getByText('Invited', { exact: true })).toBeVisible();
    await expect(menuB.locator('[data-testid="sync-play-accept-invite"]')).toBeVisible();

    // 7. Bob accepts from the dialog and is in the group.
    await pageB.getByRole('dialog').getByRole('button', { name: 'Accept invite' }).click();
    await expectInGroup(pageB, GROUP_NAME);

    // 8. The private badge renders for the joined member too.
    await openSyncPlayMenu(pageB);
    await expect(pageB.locator('#app-sync-play-menu').getByText('Private', { exact: true }))
        .toBeVisible();

    await adminCtx.close();
    await bobCtx.close();
});

test('decline and revoke via the UI; solo second device joins without an invite', async ({ browser }) => {
    test.setTimeout(150_000);
    const adminCtx = await browser.newContext();
    const adminPage2Ctx = await browser.newContext(); // same user, other device
    const carolCtx = await browser.newContext();
    const pageA = await adminCtx.newPage();
    const pageA2 = await adminPage2Ctx.newPage();
    const pageC = await carolCtx.newPage();
    await login(pageA, 'admin', 'adminadmin');
    await login(pageA2, 'admin', 'adminadmin');

    // carol exists (spec-owned user; idempotent across reruns).
    const users = await rest(pageA, '/Users');
    if (!(users.data || []).some(u => u.Name === 'carol')) {
        const created = await rest(pageA, '/Users/New', 'POST', { Name: 'carol', Password: 'carolcarol' });
        expect([200, 204]).toContain(created.status);
    }
    await login(pageC, 'carol', 'carolcarol');

    // A fresh private group via the dialog (the previous test's group is
    // gone: empty-group teardown when its members' sessions died, as designed).
    await createGroupViaDialog(pageA, GROUP_NAME, true);
    const group = await findGroup(pageA, GROUP_NAME);
    expect(group?.Visibility).toBe('Private');

    // SOLO: the owner's second device joins their private group with NO
    // invite, straight from the group list.
    await openSyncPlayMenu(pageA2);
    const menuA2 = pageA2.locator('#app-sync-play-menu');
    await expect(menuA2).toContainText(GROUP_NAME);
    await expect(menuA2.getByText('Private', { exact: true })).toBeVisible();
    await menuA2.getByTestId('sync-play-join-group').click();
    await expectInGroup(pageA2, GROUP_NAME);

    // Admin invites carol via the in-group affordance.
    await openSyncPlayMenu(pageA);
    const menuA = pageA.locator('#app-sync-play-menu');
    await menuA.locator('[data-testid="sync-play-invite-user"]').click();
    await pageA.getByRole('dialog').getByText('carol', { exact: true }).click();
    await pageA.locator('.toast').filter({ hasText: 'Invited carol.' }).waitFor({ timeout: 15_000 });

    // Carol sees the group with the Invited badge and declines from the list.
    await expect(pageC.getByRole('dialog'))
        .toContainText(`You've been invited to the group "${GROUP_NAME}" by admin.`);
    await pageC.keyboard.press('Escape'); // dismiss the invitation dialog
    await openSyncPlayMenu(pageC);
    const menuC = pageC.locator('#app-sync-play-menu');
    await expect(menuC.getByText('Invited', { exact: true })).toBeVisible();
    await menuC.getByTestId('sync-play-decline-invite').click();
    await expect.poll(() => findGroup(pageC, GROUP_NAME), { timeout: 15_000 })
        .toBeFalsy(); // declined: hidden again

    // Re-invite, then revoke from the pending-invite row. Admin's menu is
    // still open from the first invite (opening it again is not possible
    // while it is open: the modal makes the toolbar aria-hidden).
    await menuA.locator('[data-testid="sync-play-invite-user"]').click();
    await pageA.getByRole('dialog').getByText('carol', { exact: true }).click();
    await pageA.locator('.toast').filter({ hasText: 'Invited carol.' }).waitFor({ timeout: 15_000 });
    await menuA.locator('[data-testid="sync-play-pending-invite"]')
        .filter({ hasText: 'carol' })
        .locator('[data-testid="sync-play-revoke-invite"]')
        .click();
    await expect.poll(() => findGroup(pageC, GROUP_NAME), { timeout: 15_000 })
        .toBeFalsy(); // revoked: hidden again

    await adminCtx.close();
    await adminPage2Ctx.close();
    await carolCtx.close();
});
