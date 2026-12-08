// Upstream issue jellyfin#7140: "User with max sessions can't log in even
// after all sessions are logged out without a restart" (W3-10, wave 3) -
// GREEN REGRESSION GUARD: does NOT reproduce on the 13.0 line.
//
// Reported against 10.7.7: with a max-session limit of 1, after the second
// login was refused, closing ALL of the user's sessions from the admin
// Devices tab still blocked login until a server restart (a stale session
// count). Old report - probed first.
//
// NOT REPRODUCED on the final 13.0 line (jellyfin-dev13 @ :8097, 13.0.0,
// container 3f580f6c6d62, probed 2026-12-08): the 10.7-era setting is now
// the policy field MaxActiveSessions (the legacy MaxSessionCount name is
// GONE - it is dropped from the policy round-trip, and this spec pins
// that). With MaxActiveSessions=1: login #1 succeeds, a second
// concurrent login is refused (403), and after the admin removes the
// session's device through the Devices-tab flow (DELETE /Devices?id=)
// the very next login succeeds immediately - no restart needed. The
// self-logout path (POST /Sessions/Logout) also frees the slot.
//
// NOTE (aside, not part of the contract): DELETE
// /Sessions/{sessionId}/User/{userId} is not the Devices-tab flow and
// 400s for the session owner; it exists for removing an additional user
// from a shared device session.
//
// The spec never touches admin/bob policies and cleans up after itself:
// every session it creates is logged out and the throwaway user is
// deleted (which also sweeps its sessions).
//
// Usage: node features/authz/api/max-session-relogin-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const DEVICE = 'qa-7140';
const NAME = `maxsess-qa-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
const PW = 'maxsess-pw-1';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${DEVICE}-admin`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `${DEVICE}-admin` };

const userSessions = async () => (await api('/Sessions', admin)).data.filter(s => s.UserId !== null && s.UserName === NAME);
const login = (dev) => api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `${NAME}-${dev}`, body: { Username: NAME, Pw: PW }
});
const logout = (r, dev) => r.data?.AccessToken
    ? api('/Sessions/Logout', { method: 'POST', token: r.data.AccessToken, deviceId: `${NAME}-${dev}` })
    : Promise.resolve();

// -------------------------------------------------- setup: throwaway user
const created = await api('/Users/New', { method: 'POST', ...admin, body: { Name: NAME } });
assert(created.status === 200, `throwaway user created (got ${created.status})`);
const uid = created.data.Id;
const setPw = await api(`/Users/${uid}/Password`, { method: 'POST', ...admin, body: { Id: uid, NewPw: PW } });
assert(setPw.status === 204, `password set for the throwaway user (got ${setPw.status})`);

// sweep any crashed-run leftovers of this user's sessions
for (const s of await userSessions()) {
    await api(`/Devices?id=${encodeURIComponent(s.DeviceId)}`, { method: 'DELETE', ...admin });
}

const userDto = await api(`/Users/${uid}`, admin);
const policy = userDto.data?.Policy || {};
assert(policy.MaxActiveSessions === 0, `the fresh user starts with no session limit (MaxActiveSessions=${policy.MaxActiveSessions})`);
assert(!('MaxSessionCount' in policy),
    'the 10.7-era MaxSessionCount field is GONE from the policy dto (the setting was renamed; a leftover stale-count bug from that era cannot exist in this shape)');

const setLimit = await api(`/Users/${uid}/Policy`, { method: 'POST', ...admin, body: { ...policy, MaxActiveSessions: 1 } });
assert(setLimit.status === 204, `MaxActiveSessions=1 set (got ${setLimit.status})`);
assert((await api(`/Users/${uid}`, admin)).data?.Policy?.MaxActiveSessions === 1,
    'the session limit round-trips through the policy');

let s1 = null, s2 = null, s3 = null, s4 = null;
try {
    // ------------------------------------------------------ the limit works
    s1 = await login('dev1');
    assert(s1.status === 200, `first login succeeds under MaxActiveSessions=1 (got ${s1.status})`);
    s2 = await login('dev2');
    assert(s2.status === 403,
        `a SECOND concurrent login is refused while the limit is reached (got ${s2.status} - the #7140 repro's starting state)`);
    assert((await userSessions()).length === 1, 'only the first session is active for the user');

    // ---------------------------------- the #7140 flow: admin closes ALL sessions
    const sess = (await userSessions())[0];
    assert(!!sess?.DeviceId, `the active session exposes its device id (${JSON.stringify(sess?.DeviceId)})`);
    const delDev = await api(`/Devices?id=${encodeURIComponent(sess.DeviceId)}`, { method: 'DELETE', ...admin });
    assert(delDev.status === 204, `the Devices-tab flow removes the device (DELETE /Devices, got ${delDev.status})`);
    for (let i = 0; i < 10 && (await userSessions()).length > 0; i++) await sleep(300);
    assert((await userSessions()).length === 0, 'the user has NO active sessions after the Devices-tab removal');

    // THE GUARD: re-login must work immediately, no restart needed.
    s3 = await login('dev3');
    assert(s3.status === 200,
        `[REGRESSION #7140] the user can log in again immediately after the admin closed all sessions (got ${s3.status} - the 10.7 bug kept the user locked out until a server restart)`);

    // -------------------------------------------- self-logout frees the slot
    await logout(s3, 'dev3');
    await sleep(300);
    s4 = await login('dev4');
    assert(s4.status === 200,
        `after the user logs themselves out, the next login succeeds again (got ${s4.status})`);
} finally {
    // ------------------------------------------------------------- cleanup
    await logout(s1, 'dev1');
    await logout(s3, 'dev3');
    await logout(s4, 'dev4');
    // any survivor (e.g. a crashed run's session): sweep via Devices
    for (const s of await userSessions()) {
        await api(`/Devices?id=${encodeURIComponent(s.DeviceId)}`, { method: 'DELETE', ...admin });
    }
    const del = await api(`/Users/${uid}`, { method: 'DELETE', ...admin });
    assert(del.status === 204, `throwaway user deleted (got ${del.status})`);
    for (let i = 0; i < 10 && (await userSessions()).length > 0; i++) await sleep(300);
    assert((await userSessions()).length === 0, 'cleanup: no sessions of the throwaway user remain');
}

log('done. All pins green - #7140 does not reproduce on the 13.0 line; this spec guards the re-login contract.');
