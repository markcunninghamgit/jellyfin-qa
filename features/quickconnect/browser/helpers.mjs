/**
 * Quick Connect browser-spec helpers: the node-side "TV" half of the
 * pairing (an anonymous device session driven purely over REST, exactly
 * the contract pinned by features/quickconnect/api/quickconnect-test.mjs)
 * plus page-side navigation into the real web UI authorizer.
 *
 * The web UI under test is the legacy Quick Connect page
 * (src/apps/legacy/routes/quickConnect/index.tsx, served at #/quickconnect,
 * linked from the user menu as the "Quick Connect" entry):
 *   - input #txtQuickConnectCode (6 digits, pattern [0-9\s]*)
 *   - admins additionally get a #userId select (defaults to self)
 *   - submit button "Authorize"
 *   - success affordance: the form is replaced by the text
 *     "You have successfully authenticated your device!" (QuickConnectAuthorizeSuccess)
 *   - error affordance: .quickConnectError with "Unknown Quick Connect code"
 *     (QuickConnectAuthorizeFail)
 */

export { BASE, login } from '../../../lib/browser/helpers.mjs';
import { api, ADMIN_PW } from '../../../lib/api.mjs';
export { api, ADMIN_PW };

const TV_DEVICE = 'qc-browser-spec-tv';

/**
 * The TV initiates: POST /QuickConnect/Initiate with NO token, only its
 * device header (the initiating client is by definition unauthenticated -
 * pinned by the api spec). Returns { Secret, Code, ... }.
 */
export async function initiateTv(deviceId = TV_DEVICE) {
    const res = await api('/QuickConnect/Initiate', { method: 'POST', deviceId });
    if (res.status !== 200 || !res.data?.Secret || !res.data?.Code) {
        throw new Error(`TV Initiate failed: ${res.status} ${JSON.stringify(res.data)}`);
    }
    return res.data;
}

/** The TV polls its secret: GET /QuickConnect/Connect (anonymous). */
export async function pollTv(secret, deviceId = TV_DEVICE) {
    const res = await api(`/QuickConnect/Connect?secret=${secret}`, { deviceId });
    if (res.status !== 200) {
        throw new Error(`TV poll failed: ${res.status} ${JSON.stringify(res.data)}`);
    }
    return res.data;
}

/**
 * The TV exchanges the authorized secret for a session of the user who
 * authorized: POST /Users/AuthenticateWithQuickConnect (no token).
 */
export async function exchangeSecret(secret, deviceId = TV_DEVICE) {
    return api('/Users/AuthenticateWithQuickConnect', {
        method: 'POST', deviceId, body: { Secret: secret }
    });
}

/** Verifies a token as a given user via GET /Users/Me. */
export async function whoAmI(token, deviceId = TV_DEVICE) {
    return api('/Users/Me', { token, deviceId });
}

/**
 * Opens the real Quick Connect authorizer page in a logged-in browser
 * session and waits for the code input to appear.
 */
export async function gotoQuickConnect(page, base) {
    await page.goto(`${base}/web/#/quickconnect`);
    await page.locator('#txtQuickConnectCode').waitFor({ timeout: 30_000 });
    return page.locator('#quickConnectPreferencesPage');
}

/**
 * Types a code and submits it through the UI. The submit button carries
 * the title "Authorize" (globalize key of the same name).
 */
export async function submitCode(page, code) {
    await page.locator('#txtQuickConnectCode').fill(code);
    await page.getByRole('button', { name: 'Authorize' }).click();
}

/** The success affordance: the form is swapped for the success paragraph. */
export function successText(page) {
    return page.getByText('You have successfully authenticated your device!');
}

/** The error affordance: .quickConnectError ("Unknown Quick Connect code"). */
export function errorBox(page) {
    return page.locator('.quickConnectError');
}
