// Upstream issue jellyfin#18286: "Remote control of another user's session
// disconnects for non-admin users despite 'Allow remote control of other
// users'" (W3-11, wave 3).
//
// The Sessions WS broadcast (SessionInfoWebSocketListener, an EVENT-DRIVEN
// periodic listener - it fires on session/playback events, the target's
// own playback reports being the trigger) is what remote-control clients
// track: a controller that stops seeing the controlled session in the
// list sends SessionsStop and falls back to its local player. For a
// non-admin subscriber the listener filters the list to the user's OWN
// sessions (s.UserId == userId || s.ContainsUser(userId)) with NO carve-
// out for EnableRemoteControlOfOtherUsers - so a non-admin controller's
// list never contains the session they are controlling, and the client
// drops the remote-control connection even though every server-side
// command still works (the issue's exact symptom). Admins get the
// unfiltered list.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, 13.0.0, my-build
// 83eb455105, probed 2026-12-08): throwaway non-admin A with
// EnableRemoteControlOfOtherUsers=true + IsAdministrator=false commands
// bob's session (PlayNow -> 204, the Play command is delivered to bob's
// socket, bob reports playback) - A's next Sessions broadcast contains
// ONLY A's own session; admin's contains all 13 including bob's; A's
// follow-up Pause is still 204 and still delivered (server-side control
// persists - the breakage is purely the broadcast content).
//
// GREEN pins: the server-side remote-control machinery works for the
// permissioned non-admin (authz 204, command delivery, target playback
// reporting, follow-up commands, own session listed, admin contrast
// row), and cleanup restores everything.
// RED pin ([ISSUE #18286]) FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@a8e407e4cd (fix bb78780e2c): the controlled
// session appears in the controller's Sessions broadcast, so the
// client-side connection can persist. Verified x2.
//
// Fix: branch issue-18286-rc-sessions-broadcast @ bb78780e2c - in
// SessionInfoWebSocketListener.GetDataToSendForConnection, skip the
// own-sessions filter for users holding EnableRemoteControlOfOtherUsers
// (mirroring SessionManager.AssertCanControl, which is exactly the
// permission that lets them control those sessions).
//
// Companion spec: features/sessions/api/remote-control-test.mjs pins the
// admin-controls-bob command matrix (delivery, authz, capabilities);
// this spec only adds the NON-ADMIN controller + broadcast-contract
// rows.
//
// Setup: throwaway controller user (never admin/bob); bob is the target.
// The spec never restricts bob or admin and cleans up after itself:
// playback reported stopped, sockets closed, sessions logged out, the
// throwaway user deleted.
//
// Usage: node features/sessions/api/remote-control-persist-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import WebSocket from 'ws';
import { api, setBase, getBase, getMovieId, log, assert, sleep, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const RUN = Date.now().toString(36);
const NAME = `rcctrl-qa-${RUN}`;
const PW = 'rcctrl-pw-1';
const DEV_A = `rc18286-a-${RUN}`;
const DEV_BOB = `rc18286-bob-${RUN}`;
const DEV_ADMIN = `rc18286-admin-${RUN}`;
const PLAY_SESS = `rc18286-ps-${RUN}`;

const auth = (u, p, d) => api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: d, body: { Username: u, Pw: p }
}).then(r => ({ token: r.data.AccessToken, userId: r.data.User.Id, deviceId: d }));

// Sessions-broadcast harness: socket + buffered messages + a waiter that
// scans from a caller-supplied mark (captured BEFORE the triggering call,
// so a message that lands during the trigger is still found).
function openSocket(client) {
    const messages = [];
    const ws = new WebSocket(`${getBase().replace(/^http/, 'ws')}/socket?ApiKey=${client.token}`, {
        headers: {
            Authorization: `MediaBrowser Token="${client.token}", Client="RCPersist", Device="test-device", DeviceId="${client.deviceId}", Version="1.0.0"`
        }
    });
    ws.on('message', raw => {
        const m = JSON.parse(raw.toString());
        if (m.MessageType === 'ForceKeepAlive') ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        else messages.push(m);
    });
    const opened = new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    const next = (from, pred, timeout = 12_000) => {
        const deadline = Date.now() + timeout;
        return (function poll() {
            for (let i = from; i < messages.length; i++) {
                if (pred(messages[i])) return Promise.resolve(messages[i]);
            }
            if (Date.now() > deadline) return Promise.resolve(null);
            return new Promise(r => setTimeout(r, 100)).then(poll);
        })();
    };
    return { ws, messages, opened, next };
}

const admin = await auth('admin', ADMIN_PW, DEV_ADMIN);
assert(!!admin.token, 'admin session login');

// sweep crashed-run leftovers (throwaway users from failed runs)
for (const u of (await api('/Users', admin)).data) {
    if ((u.Name || '').startsWith('rcctrl-qa-')) {
        await api(`/Users/${u.Id}`, { method: 'DELETE', ...admin });
        log(`swept leftover user "${u.Name}"`);
    }
}

// -------------------------------------------- setup: the non-admin controller
const created = await api('/Users/New', { method: 'POST', ...admin, body: { Name: NAME } });
assert(created.status === 200, `throwaway controller user created (got ${created.status})`);
const uidA = created.data.Id;
assert((await api(`/Users/${uidA}/Password`, { method: 'POST', ...admin, body: { Id: uidA, NewPw: PW } })).status === 204,
    'password set for the controller user');

const dtoA = await api(`/Users/${uidA}`, admin);
const grant = await api(`/Users/${uidA}/Policy`, {
    method: 'POST', ...admin,
    body: { ...dtoA.data.Policy, EnableRemoteControlOfOtherUsers: true, IsAdministrator: false }
});
assert(grant.status === 204, `EnableRemoteControlOfOtherUsers granted (got ${grant.status})`);
const polA = (await api(`/Users/${uidA}`, admin)).data?.Policy;
assert(polA?.EnableRemoteControlOfOtherUsers === true && polA?.IsAdministrator === false,
    `controller is a NON-ADMIN with the remote-control permission (RC=${polA?.EnableRemoteControlOfOtherUsers}, admin=${polA?.IsAdministrator})`);

const bob = await auth('bob', BOB_PW, DEV_BOB);
const A = await auth(NAME, PW, DEV_A);
const movieId = await getMovieId();

const sockBob = openSocket(bob);
const sockA = openSocket(A);
const sockAdmin = openSocket(admin);
await Promise.all([sockBob.opened, sockA.opened, sockAdmin.opened]);
await sleep(1500); // let the server attach the sockets
sockA.ws.send(JSON.stringify({ MessageType: 'SessionsStart', Data: '0,1000' }));
sockAdmin.ws.send(JSON.stringify({ MessageType: 'SessionsStart', Data: '0,1000' }));

const sessions = (await api('/Sessions', admin)).data;
const bobSess = sessions.find(s => s.DeviceId === DEV_BOB);
assert(!!bobSess, 'bob has an active session (the control target)');

try {
    // ------------------- server-side remote control works for the non-admin
    const markPlay = sockBob.messages.length;
    const play = await api(`/Sessions/${bobSess.Id}/Playing?playCommand=PlayNow&itemIds=${movieId}`,
        { method: 'POST', token: A.token, deviceId: DEV_A });
    assert(play.status === 204,
        `the permissioned non-admin's PlayNow command is ACCEPTED for bob's session (got ${play.status} - the EnableRemoteControlOfOtherUsers authz works server-side)`);
    const playMsg = await sockBob.next(markPlay, m => m.MessageType === 'Play');
    assert(!!playMsg, 'the target session RECEIVES the Play command over its websocket (cross-user delivery works)');

    // the target reports playback, the way a real client does - this is the
    // event that triggers the Sessions broadcast
    const rep = await api('/Sessions/Playing', {
        method: 'POST', token: bob.token, deviceId: DEV_BOB,
        body: { ItemId: movieId, PlayMethod: 'DirectPlay', PlaySessionId: PLAY_SESS }
    });
    assert(rep.status === 204, `the target reports playback start (got ${rep.status})`);

    // -------------------------------- the Sessions broadcast contract
    const markA = sockA.messages.length;
    const markAdmin = sockAdmin.messages.length;
    await api('/Sessions/Playing/Progress', {
        method: 'POST', token: bob.token, deviceId: DEV_BOB,
        body: { ItemId: movieId, PlaySessionId: PLAY_SESS, PlayMethod: 'DirectPlay', PositionTicks: 10_000_000, IsPaused: false }
    });

    const sessA = await sockA.next(markA, m => m.MessageType === 'Sessions' && Array.isArray(m.Data));
    assert(!!sessA, `the controller receives Sessions broadcasts (subscription is live)`);
    const listA = sessA?.Data || [];
    assert(listA.some(s => s.DeviceId === DEV_A),
        `the controller's OWN session is in their Sessions broadcast (${listA.length} sessions listed)`);

    const sessAdmin = await sockAdmin.next(markAdmin, m => m.MessageType === 'Sessions' && Array.isArray(m.Data) && (m.Data || []).some(s => s.Id === bobSess.Id));
    assert(!!sessAdmin, 'contrast: the ADMIN\'s Sessions broadcast contains the controlled session (the admin connection persists - the issue\'s known-good row)');

    // THE PIN: the controlled session must be in the controller's broadcast.
    assert(listA.some(s => s.Id === bobSess.Id),
        `[ISSUE #18286] the controlled session appears in the non-admin controller's Sessions broadcast (got ${listA.length} sessions, bob's missing - the listener filters non-admins to their own sessions with no EnableRemoteControlOfOtherUsers carve-out, so the client-side remote-control connection drops; flips GREEN when the fix image ships)`);

    // ------------------ server-side control persists regardless (green row)
    const markPause = sockBob.messages.length;
    const pause = await api(`/Sessions/${bobSess.Id}/Playing/Pause`, { method: 'POST', token: A.token, deviceId: DEV_A });
    assert(pause.status === 204, `follow-up commands from the controller are still accepted (got ${pause.status})`);
    const pauseMsg = await sockBob.next(markPause, m => m.MessageType === 'Playstate');
    assert(!!pauseMsg, 'follow-up commands are still DELIVERED to the target (the server-side link persists; only the broadcast content is broken)');
} finally {
    // ------------------------------------------------------------- cleanup
    await api('/Sessions/Playing/Stopped', {
        method: 'POST', token: bob.token, deviceId: DEV_BOB,
        body: { ItemId: movieId, PlaySessionId: PLAY_SESS, PlayMethod: 'DirectPlay', PositionTicks: 10_000_000 }
    }).catch(() => {});
    await sleep(300);
    sockBob.ws.close();
    sockA.ws.close();
    sockAdmin.ws.close();
    await api('/Sessions/Logout', { method: 'POST', token: bob.token, deviceId: DEV_BOB });
    await api('/Sessions/Logout', { method: 'POST', token: A.token, deviceId: DEV_A });
    const del = await api(`/Users/${uidA}`, { method: 'DELETE', ...admin });
    assert(del.status === 204, `throwaway controller user deleted (got ${del.status})`);
    const left = (await api('/Sessions', admin)).data.filter(s => s.UserId === uidA).length;
    assert(left === 0, 'cleanup: no sessions of the throwaway user remain');
    await api('/Sessions/Logout', { method: 'POST', token: admin.token, deviceId: DEV_ADMIN });
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18286] pin is red until the fix image ships).' : 'All pins green.'}`);
