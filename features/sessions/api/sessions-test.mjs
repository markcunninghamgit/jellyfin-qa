// Sessions integration test harness: REST + websocket session identity,
// per-device sessions, token rotation and logout cleanup.
//
// Usage: node sessions-test.mjs [scenario] [port|baseURL]
// Scenarios: identity (default)
//
// Pairs with the server session-identity PR (one REST + ws pair on the same
// device must be ONE session) and the android per-user device id PR. Guards
// the regression class where a device's websocket bound as a second session
// and broke session-scoped features (seen as ghost SyncPlay members).
//
// Credentials: admin/adminadmin (created by setup-server.sh).

import WebSocket from 'ws';
import { api, setBase, getBase, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

if (process.argv[3]) {
    setBase(/^https?:\/\//.test(process.argv[3]) ? process.argv[3] : `http://localhost:${process.argv[3]}`);
}

const DEV_A = '11111111-1111-1111-1111-111111111111';
const DEV_B = '22222222-2222-2222-2222-222222222222';

async function authAdmin(deviceId) {
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId,
        body: { Username: 'admin', Pw: ADMIN_PW }
    });
    if (res.status !== 200) throw new Error(`auth failed for ${deviceId}: ${res.status}`);
    return res.data.AccessToken;
}

async function sessionsFor(token, deviceId) {
    const res = await api('/Sessions', { token, deviceId });
    return (res.data || []).filter(s => s.DeviceId === deviceId);
}

async function openSocket(token, deviceId) {
    // Mirror the web client's socket auth: ApiKey query param plus the
    // MediaBrowser Authorization header carrying the DeviceId.
    const ws = new WebSocket(`${getBase()}/socket?ApiKey=${token}`.replace('http', 'ws'), {
        headers: {
            'Authorization': `MediaBrowser Token="${token}", Client="SessionsTest", Device="test-device", DeviceId="${deviceId}", Version="1.0.0"`
        }
    });
    await new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
    });
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.MessageType === 'ForceKeepAlive') {
            ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        }
    });
    return ws;
}

// ---------------------------------------------------------------- scenarios

async function identity() {
    const tokenA = await authAdmin(DEV_A);
    let mine = await sessionsFor(tokenA, DEV_A);
    assert(mine.length === 1, `auth registers one session for device A (got ${mine.length})`);
    assert(mine[0].UserName === 'admin', `session carries the user name (got ${mine[0].UserName})`);
    assert(!!mine[0].Id, 'session has an id');

    // Same user from a second device: two sessions, one per device.
    const tokenB = await authAdmin(DEV_B);
    mine = await sessionsFor(tokenA, DEV_A);
    const b = await sessionsFor(tokenA, DEV_B);
    assert(mine.length === 1, `device A still has exactly one session (got ${mine.length})`);
    assert(b.length === 1, `device B registered its own session (got ${b.length})`);
    assert(mine[0].Id !== b[0].Id, 'the two device sessions are distinct');

    // Re-auth on device A: token rotates, the device keeps ONE session
    // (the old session for that device is replaced, not duplicated).
    const tokenA2 = await authAdmin(DEV_A);
    assert(tokenA2 !== tokenA, 're-auth rotates the access token');
    mine = await sessionsFor(tokenA2, DEV_A);
    assert(mine.length === 1, `re-auth leaves one session for device A (got ${mine.length})`);
    // The rotated-out token must no longer list sessions.
    const stale = await api('/Sessions', { token: tokenA, deviceId: DEV_A });
    assert(stale.status === 401, `old token invalidated (got ${stale.status})`);

    // Attach a websocket from device A (same device, same token): the
    // session must NOT split in two. This is the REST-vs-ws identity bug
    // the server P2 / android device-id PRs fix.
    const ws = await openSocket(tokenA2, DEV_A);
    await new Promise(r => setTimeout(r, 2000)); // let the server attach the socket
    mine = await sessionsFor(tokenA2, DEV_A);
    assert(mine.length === 1, `websocket on same device does NOT create a second session (got ${mine.length})`);

    // A clean websocket close ends the session: the socket is the session's
    // active controller, so losing it cleanly is a logout-equivalent (the
    // idle sweep's grace period only covers SILENT connection loss).
    ws.close();
    await new Promise(r => setTimeout(r, 2000));
    mine = await sessionsFor(tokenA2, DEV_A);
    assert(mine.length === 0, `clean websocket close ends the session (got ${mine.length})`);
    // The token itself survives the session end (REST tokens are not
    // revoked by the close - only by logout or re-auth rotation).
    const afterClose = await api('/Sessions', { token: tokenA2, deviceId: DEV_A });
    assert(afterClose.status === 200, `token still valid for REST after session end (got ${afterClose.status})`);
}

// ---------------------------------------------------------------- entrypoint

const scenario = process.argv[2] || 'identity';
const scenarios = { identity };
if (!scenarios[scenario]) {
    log(`unknown scenario: ${scenario}`);
    process.exit(2);
}
await scenarios[scenario]();
