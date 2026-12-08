// Quick Connect state machine coverage: the TV-style pairing flow end to end,
// plus the edge cells around it. Verified against v12.4
// (Jellyfin.Api/Controllers/QuickConnectController.cs + UserController's
// AuthenticateWithQuickConnect).
//
// Flow pinned:
//   Enabled (anon) -> Initiate (ANY device - a token is NOT required: the
//   initiating TV is by definition unauthenticated; only a bare request with
//   no Authorization header at all fails 400) -> Connect polling (anon,
//   secret-keyed) -> Authorize (any authenticated user, defaults to self)
//   -> Connect flips Authenticated -> AuthenticateWithQuickConnect (also no
//   token: the TV exchanges the secret for a session of the user who
//   authorized) -> that token works for /Users/Me.
//
// Edge cells pinned (observed 2026-12-08, v12.4 my-build):
//   - Initiate with no token: 400 (the controller's doc comment claims 401).
//   - Connect with unknown secret: 404 "Unknown secret".
//   - Authorize defaults to the CALLING user: bob authorizes his own code.
//   - bob authorizing with admin's explicit userId: 401 (doc comment claims
//     403) - cross-user authorization is refused.
//   - The secret is NOT one-time: a second exchange with the same secret
//     returns 200 again (reusable until the request expires server-side).
//
// Usage: node features/quickconnect/api/quickconnect-test.mjs  (repo root)

import { api, getBase, log, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const adminAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'qc-test-admin',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const bobAuth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'qc-test-bob',
    body: { Username: 'bob', Pw: BOB_PW }
});
assert(adminAuth.status === 200 && bobAuth.status === 200,
    `admin and bob both authenticate (got ${adminAuth.status}/${bobAuth.status})`);
const A = { token: adminAuth.data.AccessToken, deviceId: 'qc-test-admin' };
const B = { token: bobAuth.data.AccessToken, deviceId: 'qc-test-bob' };
const adminId = adminAuth.data.User.Id;

// 1. Enabled is an anonymous endpoint.
const enabled = await api('/QuickConnect/Enabled');
assert(enabled.status === 200 && enabled.data === true,
    `QuickConnect/Enabled is anon-readable true (got ${enabled.status} ${enabled.data})`);
log('Enabled (anon): true');

// 2. Edge: Initiate with NO Authorization header at all -> 400. (The
// controller doc comment claims 401.) A token-less device header, however,
// is the NORMAL case - step 4 below initiates without a token.
const anonInit = await fetch(getBase() + '/QuickConnect/Initiate', { method: 'POST' });
assert(anonInit.status === 400,
    `Initiate with no Authorization header is 400 (got ${anonInit.status}; doc comment claims 401)`);

// 3. Edge: unknown secret -> 404.
const unknown = await api('/QuickConnect/Connect?secret=deadbeefdeadbeef');
assert(unknown.status === 404, `Connect with unknown secret is 404 (got ${unknown.status})`);

// 4. Happy path: the TV initiates WITHOUT a token (only its device header).
// This is the real flow - the initiating client is never authenticated.
const init = await api('/QuickConnect/Initiate', { method: 'POST', deviceId: 'qc-test-tv' });
assert(init.status === 200 && init.data.Secret && init.data.Code,
    `Initiate with no token returns Secret+Code (got ${init.status})`);
assert(init.data.Authenticated === false, 'Initiate result starts unauthenticated');
assert(/^\d{6}$/.test(init.data.Code), `Code is 6 digits (got ${init.data.Code})`);
assert(/^[0-9A-F]{64}$/.test(init.data.Secret), 'Secret is 64 uppercase hex chars');
assert(init.data.DeviceId === 'qc-test-tv', 'Initiate carries the calling device id');
const { Secret, Code } = init.data;
log(`Initiate (anonymous TV device): code ${Code}`);

// 5. Anonymous polling with the secret: still unauthenticated.
const before = await api(`/QuickConnect/Connect?secret=${Secret}`, { deviceId: 'qc-test-tv' });
assert(before.status === 200 && before.data.Authenticated === false,
    'Connect (anon) polls unauthenticated state');

// 6. Admin authorizes the code.
const authz = await api(`/QuickConnect/Authorize?code=${Code}`, { method: 'POST', ...A });
assert(authz.status === 200 && authz.data === true,
    `Authorize as admin returns true (got ${authz.status} ${authz.data})`);

// 7. Poll flips.
const after = await api(`/QuickConnect/Connect?secret=${Secret}`, { deviceId: 'qc-test-tv' });
assert(after.status === 200 && after.data.Authenticated === true,
    'Connect flips to authenticated after Authorize');

// 8. The TV exchanges the secret with NO auth header -> admin's session
// (the user who authorized, not the device that initiated).
const exchange = await api('/Users/AuthenticateWithQuickConnect', {
    method: 'POST', deviceId: 'qc-test-tv', body: { Secret }
});
assert(exchange.status === 200 && exchange.data.AccessToken,
    `secret exchanges for a token (got ${exchange.status})`);
assert(exchange.data.User.Name === 'admin',
    `the exchanged session belongs to the AUTHORIZING user (got ${exchange.data.User.Name})`);

// 9. The exchanged token actually works.
const me = await api('/Users/Me', { token: exchange.data.AccessToken, deviceId: 'qc-test-tv' });
assert(me.status === 200 && me.data.Name === 'admin',
    `the exchanged token passes /Users/Me (got ${me.status} ${me.data && me.data.Name})`);

// 10. Edge pinned: the secret is NOT consumed - a second exchange succeeds
// too. Reusable until the request expires server-side.
const exchange2 = await api('/Users/AuthenticateWithQuickConnect', {
    method: 'POST', deviceId: 'qc-test-tv2', body: { Secret }
});
assert(exchange2.status === 200 && exchange2.data.AccessToken,
    `secret is reusable: second exchange also 200 (got ${exchange2.status}) - pinned observed behavior`);

// 11. Authorize defaults to the calling user: bob authorizes his own code.
const bobInit = await api('/QuickConnect/Initiate', { method: 'POST', ...B });
assert(bobInit.status === 200, `bob initiates his own request (got ${bobInit.status})`);
const bobAuthz = await api(`/QuickConnect/Authorize?code=${bobInit.data.Code}`, { method: 'POST', ...B });
assert(bobAuthz.status === 200 && bobAuthz.data === true,
    `Authorize defaults to the calling user - bob authorizes own code (got ${bobAuthz.status})`);
const bobExchange = await api('/Users/AuthenticateWithQuickConnect', {
    method: 'POST', deviceId: 'qc-test-tv3', body: { Secret: bobInit.data.Secret }
});
assert(bobExchange.status === 200 && bobExchange.data.User.Name === 'bob',
    `bob-authorized code exchanges for a bob session (got ${bobExchange.status})`);

// 12. Edge: bob authorizing explicitly for admin's userId is refused.
// Observed 401 (the controller doc comment claims 403).
const bobInit2 = await api('/QuickConnect/Initiate', { method: 'POST', ...B });
const crossUser = await api(`/QuickConnect/Authorize?code=${bobInit2.data.Code}&userId=${adminId}`, { method: 'POST', ...B });
assert(crossUser.status === 401,
    `bob authorizing for admin's userId is 401 (got ${crossUser.status}; doc comment claims 403)`);

log('Quick Connect state machine: 16 checks green');
