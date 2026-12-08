// Upstream issue jellyfin#12927: "Able to create Admin user with empty
// password" (W3-1, wave 3).
//
// The server already forbids empty passwords for admins in the
// password-change path (UserManager.ChangePassword throws
// "Admin user passwords must not be empty"). But that guard is trivially
// bypassed: create a user with NO password (a supported feature -
// passwordless users can log in with an empty password by design), then
// promote them via POST /Users/{id}/Policy with IsAdministrator=true -
// the policy update path has no password guard at all.
//
// REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097,
// server my-build dae5753e69): the no-password user authenticates with an
// empty Pw (200, the passwordless feature), the policy promotion returns
// 204, and the resulting EMPTY-PASSWORD ADMIN authenticates (200) with a
// fully privileged session.
//
// GREEN pins (hold today, pin the intended features + the existing guard):
//   - creating a passwordless user is allowed (feature);
//   - the passwordless NON-admin can log in with an empty password (feature);
//   - changing an existing admin's password to empty is rejected (400) -
//     the guard the issue cites as already present.
// RED pins ([ISSUE #12927]) FLIPPED GREEN 2026-12-08 on the dev13
// image built from server my-build@c8390cf152 (fix 62633e039d merged as
// 714fa88707): promoting a passwordless user to IsAdministrator is
// REJECTED (400), the stored policy is unchanged, and the user's
// empty-password session stays a NON-admin session. Verified x2.
//
// Fix: branch issue-12927-admin-empty-password - UserManager.UpdatePolicyAsync
// mirrors the ChangePassword guard (ArgumentException when
// policy.IsAdministrator && the user has no password).
//
// Usage: node features/authz/api/admin-empty-password-test.mjs [port|url]
// Self-cleaning: the throwaway user is deleted on exit.

import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const DEVICE = 'qa-12927';
const NAME = `qa-nopw-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
const REAL_PW = 'qa-nopw-real-password-1';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: DEVICE,
    body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: DEVICE };

const authenticate = (username, pw, deviceId) =>
    api('/Users/AuthenticateByName', { method: 'POST', deviceId, body: { Username: username, Pw: pw } });

const getUser = () => api(`/Users/${userId}`, admin).then(r => r.data);
const policy = () => getUser().then(u => u?.Policy);
const setPolicy = (patch) =>
    api(`/Users/${userId}/Policy`, { method: 'POST', ...admin, body: patch });

let userId = null;
try {
    // ------------------------------------------------ setup: passwordless user
    const created = await api('/Users/New', { method: 'POST', ...admin, body: { Name: NAME } });
    assert(created.status === 200, `create passwordless user (got ${created.status})`);
    userId = created.data?.Id;
    assert(!!userId, `user id returned (${JSON.stringify(created.data).slice(0, 60)})`);
    log(`created passwordless user "${NAME}" (${userId})`);

    // -------------------------------------- green: the passwordless features
    const pwlessLogin = await authenticate(NAME, '', `${DEVICE}-pwless`);
    assert(pwlessLogin.status === 200, `passwordless user logs in with empty password (got ${pwlessLogin.status})`);
    assert(pwlessLogin.data?.User?.Policy?.IsAdministrator === false,
        `passwordless user's session is a NON-admin session (IsAdministrator=${pwlessLogin.data?.User?.Policy?.IsAdministrator})`);

    // -------------------------------- green: the existing ChangePassword guard
    const toEmpty = await api(`/Users/${admin.userId}/Password`, {
        method: 'POST', ...admin,
        body: { Id: admin.userId, CurrentPw: ADMIN_PW, NewPw: '' }
    });
    assert(toEmpty.status === 400, `changing an admin's password to empty is rejected (got ${toEmpty.status})`);

    // ----------------------- red: the #12927 promotion contract (post-fix)
    const currentPolicy = (await getUser())?.Policy;
    const promote = await setPolicy({ ...currentPolicy, IsAdministrator: true });
    assert(promote.status === 400,
        `[ISSUE #12927] promoting a passwordless user to admin is REJECTED (got ${promote.status} - 204 on pre-fix servers; flips GREEN when the UpdatePolicyAsync guard ships)`);
    assert((await policy())?.IsAdministrator === false,
        `[ISSUE #12927] the failed promotion leaves IsAdministrator=false (got ${(await policy())?.IsAdministrator})`);
    const postPromote = await authenticate(NAME, '', `${DEVICE}-post`);
    assert(postPromote.data?.User?.Policy?.IsAdministrator === false,
        `[ISSUE #12927] the empty-password session is NOT an admin session after the rejected promotion (got IsAdministrator=${postPromote.data?.User?.Policy?.IsAdministrator})`);

    // ------------------------- contrast: with a real password, promotion OK
    const setPw = await api(`/Users/${userId}/Password`, {
        method: 'POST', ...admin, body: { Id: userId, NewPw: REAL_PW }
    });
    assert(setPw.status === 204, `set a real password for the user (got ${setPw.status})`);
    const promoteWithPw = await setPolicy({ ...(await policy()), IsAdministrator: true });
    assert(promoteWithPw.status === 204,
        `[REGRESSION #12927] promoting a user WITH a password to admin still succeeds (got ${promoteWithPw.status})`);
    assert((await policy())?.IsAdministrator === true,
        `[REGRESSION #12927] IsAdministrator=true is stored after a legitimate promotion`);

    // demote again so the cleanup below can delete the user cleanly
    await setPolicy({ ...(await policy()), IsAdministrator: false });
    await sleep(300);
    assert((await policy())?.IsAdministrator === false, 'demote back to non-admin for cleanup');
} finally {
    // ------------------------------------------------------------- cleanup
    if (userId) {
        const del = await api(`/Users/${userId}`, { method: 'DELETE', ...admin });
        assert(del.status === 204, `cleanup: throwaway user deleted (got ${del.status})`);
    }
    log('cleanup done');
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #12927] pins are red until the fix image ships).' : 'All pins green.'}`);
