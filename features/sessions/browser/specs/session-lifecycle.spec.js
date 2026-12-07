const { test, expect } = require('@playwright/test');
const { login } = require('../../../../lib/browser/helpers.mjs');
const { api, ADMIN_PW } = require('../../../../lib/api.mjs');

// Session lifecycle at the browser level: a web login registers a
// "Jellyfin Web" session; signing out from the drawer removes it. Pairs
// with features/sessions/api/sessions-test.mjs (identity scenario).
//
// NOTE: never run two playwright instances concurrently against this
// server - they share test-results/ and the server state.

// Node-side REST session view (the test harness is its own session).
const harnessToken = async () => {
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId: 'sessions-browser-spec',
        body: { Username: 'admin', Pw: ADMIN_PW }
    });
    return res.data.AccessToken;
};

async function webAdminSessions(token) {
    const res = await api('/Sessions', { token, deviceId: 'sessions-browser-spec' });
    return (res.data || []).filter(s => s.Client === 'Jellyfin Web' && s.UserName === 'admin');
}

test('a browser login registers a session and sign out removes it', async ({ browser }) => {
    test.setTimeout(120_000);
    const token = await harnessToken();
    const before = await webAdminSessions(token);
    const beforeIds = new Set(before.map(s => s.Id));

    const context = await browser.newContext();
    const page = await context.newPage();
    await login(page, 'admin', 'adminadmin');

    // The new login is a new Jellyfin Web session for admin.
    let now = await webAdminSessions(token);
    const fresh = now.filter(s => !beforeIds.has(s.Id));
    expect(fresh.length).toBe(1);
    const sessionId = fresh[0].Id;
    expect(fresh[0].DeviceId).toBeTruthy();

    // Sign out via the nav drawer's "Sign Out" item. In this layout the
    // drawer chrome is zero-size (the hamburger and the swipe handle have
    // no box, an upstream web quirk), so the item cannot be actionably
    // clicked - dispatch its click instead. The logout code path
    // (Dashboard.logout) is what this spec exercises.
    await page.locator('.btnLogout').waitFor({ state: 'attached', timeout: 15_000 });
    await page.locator('.btnLogout').evaluate(el => el.click());

    // The login form is back and the credentials are gone from storage.
    await page.locator('#txtManualName').waitFor({ timeout: 30_000 });
    const stored = await page.evaluate(() => localStorage.getItem('jellyfin_credentials'));
    const parsed = stored ? JSON.parse(stored) : null;
    expect(parsed?.Servers?.[0]?.AccessToken).toBeFalsy();

    // Server-side, the session is gone.
    await expect.poll(async () => {
        const sessions = await webAdminSessions(token);
        return sessions.some(s => s.Id === sessionId);
    }, { timeout: 15_000 }).toBe(false);

    await context.close();
});
