const { test, expect } = require('@playwright/test');
const {
    BASE, login, ADMIN_PW,
    initiateTv, pollTv, exchangeSecret, whoAmI,
    gotoQuickConnect, submitCode, successText, errorBox
} = require('../helpers.mjs');

// Browser coverage of the Quick Connect pairing flow. The API half of the
// contract is already pinned green in features/quickconnect/api/
// quickconnect-test.mjs; this spec drives the real web UI authorizer
// (src/apps/legacy/routes/quickConnect/index.tsx, reached at #/quickconnect
// - the "Quick Connect" entry of the logged-in user's menu) and pairs it
// with a headless "TV" session that lives purely on the REST side:
//
//   session A (the "TV"): anonymous REST device - POST Initiate with no
//   token, polls Connect with its secret, finally exchanges the secret via
//   POST /Users/AuthenticateWithQuickConnect for a session of the user who
//   authorized (the api spec pinned that the exchange needs NO token).
//
//   session B (the "phone"): a real browser logged in as admin opens the
//   Quick Connect page, types the TV's 6-digit code and submits.
//
// Pinned here:
//   1. happy path - the UI reports success via its actual affordance (the
//      form is replaced by "You have successfully authenticated your
//      device!" + a Go Home link), the TV's poll flips
//      Authenticated=false -> true, and the secret exchange yields an
//      admin token that passes /Users/Me.
//   2. negative path - a garbage code shows the error affordance
//      (.quickConnectError, "Unknown Quick Connect code") and nothing
//      changes server-side: a real pending TV request stays unauthenticated
//      and its secret still refuses to exchange.
//
// Self-cleaning: the only server state created is the TV's quick connect
// request, which the happy path consumes (and the server expires anyway
// after its quick-connect timeout); no media, users or policies touched.

test('TV code authorized through the web UI flips the poll and exchanges for the authorizer\'s session', async ({ page }) => {
    test.setTimeout(150_000);

    // -- session A: the headless TV initiates (no token, device header only)
    const tv = await initiateTv();
    expect(/^\d{6}$/.test(tv.Code), `code is 6 digits (${tv.Code})`).toBeTruthy();
    const before = await pollTv(tv.Secret);
    expect(before.Authenticated).toBe(false);

    // -- session B: the "phone" - admin logs in through the real login form
    await login(page, 'admin', process.env.TEST_ADMIN_PW || ADMIN_PW);

    // Open the Quick Connect authorizer through its real URL and submit
    // the TV's code like a user would.
    await gotoQuickConnect(page, BASE);
    await submitCode(page, tv.Code);

    // The UI's actual success affordance: the form is replaced by the
    // QuickConnectAuthorizeSuccess paragraph (plus a Go Home link).
    await successText(page).waitFor({ timeout: 15_000 });
    await expect(page.getByRole('link', { name: 'Go Home' })).toBeVisible();

    // -- session A observes the flip: Authenticated=true now.
    const after = await pollTv(tv.Secret);
    expect(after.Authenticated).toBe(true);

    // The TV exchanges the secret with NO auth header -> a session of the
    // user who authorized in the browser (admin).
    const exchange = await exchangeSecret(tv.Secret);
    expect(exchange.status).toBe(200);
    expect(exchange.data.AccessToken).toBeTruthy();
    expect(exchange.data.User.Name).toBe('admin');

    // The exchanged token actually works as the authorizing user.
    const me = await whoAmI(exchange.data.AccessToken);
    expect(me.status).toBe(200);
    expect(me.data.Name).toBe('admin');
});

test('garbage code shows the UI error affordance and authorizes nothing', async ({ page }) => {
    test.setTimeout(150_000);

    // A real pending TV request whose state must NOT change.
    const tv = await initiateTv();

    // The "phone" opens the authorizer and types a well-formed but unknown
    // code (passes the client-side pattern/minLength validation, so the
    // failure comes from the server's 404 -> QuickConnectAuthorizeFail).
    await login(page, 'admin', process.env.TEST_ADMIN_PW || ADMIN_PW);
    await gotoQuickConnect(page, BASE);
    await submitCode(page, '000000');

    // The UI's actual error affordance.
    await errorBox(page).waitFor({ timeout: 15_000 });
    await expect(errorBox(page)).toHaveText('Unknown Quick Connect code');

    // Nothing changed server-side: the real request still polls
    // unauthenticated...
    const poll = await pollTv(tv.Secret);
    expect(poll.Authenticated).toBe(false);

    // ...and its secret still refuses to exchange (no session was created).
    const exchange = await exchangeSecret(tv.Secret);
    expect(exchange.status).toBe(404);

    // The form is still there (no success state), so a retry with the real
    // code still works - the error did not wedge the page. This also
    // consumes/cleans up the pending TV request.
    await submitCode(page, tv.Code);
    await successText(page).waitFor({ timeout: 15_000 });
    const after = await pollTv(tv.Secret);
    expect(after.Authenticated).toBe(true);
});
