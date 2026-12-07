// Sessions rapid-churn consistency: REST clients authenticating and logging
// out in quick succession (the flapper persona's class). Invariants:
//   1. /Sessions never shows two sessions for one device id (the P2/P4
//      REST-vs-websocket split was the original bug; here REST-only churn),
//   2. a logout removes the device's session promptly,
//   3. token rotation on re-auth leaves exactly one session per device,
//   4. repeated cycles leave no accumulating stale sessions.
//
// Usage: node sessions-test.mjs  (runs the 'churn' scenario)
// Credentials: admin/adminadmin (created by setup/setup-server.sh).

import { api, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const ROUNDS = 8;

async function sessionsFor(token, deviceId) {
    const res = await api('/Sessions', { token, deviceId });
    return (res.data || []).filter(s => s.DeviceId === deviceId);
}

async function authDevice(deviceId) {
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId,
        body: { Username: 'admin', Pw: ADMIN_PW }
    });
    return res.data.AccessToken;
}

let failures = 0;

// Round A: fresh device each cycle (auth -> list -> logout).
for (let i = 0; i < ROUNDS; i++) {
    const dev = `11111111-1111-1111-1111-111111110${10 + i}`;
    const token = await authDevice(dev);
    const mine = await sessionsFor(token, dev);
    if (mine.length !== 1) {
        failures++;
        log(`FAIL: round A.${i}: expected 1 session for ${dev}, got ${mine.length}`);
    }
    const out = await api('/Sessions/Logout', { method: 'POST', token, deviceId: dev });
    if (out.status !== 204) {
        failures++;
        log(`FAIL: round A.${i}: logout returned ${out.status}`);
    }
    const after = await sessionsFor(token, dev);
    if (after.length !== 0) {
        failures++;
        log(`FAIL: round A.${i}: session survived logout (${after.length})`);
    }
    await new Promise(r => setTimeout(r, 300));
}
if (failures === 0) log(`PASS: ${ROUNDS} auth->logout cycles: one session at a time, clean removal`);

// Round B: the SAME device re-authing repeatedly (token rotation) - must
// never split into two concurrent sessions.
const dev = '33333333-3333-3333-3333-333333333333';
let splitFailures = 0;
let maxConcurrent = 0;
for (let i = 0; i < ROUNDS; i++) {
    const token = await authDevice(dev);
    const mine = await sessionsFor(token, dev);
    if (mine.length > maxConcurrent) maxConcurrent = mine.length;
    if (mine.length > 1) {
        splitFailures++;
        log(`FAIL: round B.${i}: device split into ${mine.length} sessions`);
    }
    await new Promise(r => setTimeout(r, 300));
}
if (splitFailures === 0) log(`PASS: ${ROUNDS} re-auth cycles on one device: never split (max concurrent ${maxConcurrent})`);

// Round C: interleaved - keep two devices alive across the churn of a third.
const devA = '44444444-4444-4444-4444-444444444444';
const devB = '55555555-5555-5555-5555-555555555555';
const tokenA = await authDevice(devA);
const tokenB = await authDevice(devB);
let interleaveFailures = 0;
for (let i = 0; i < ROUNDS; i++) {
    const devC = `66666666-6666-6666-6666-6666666666${String(10 + i).slice(0, 2)}`;
    const tokenC = await authDevice(devC);
    const a = await sessionsFor(tokenA, devA);
    const b = await sessionsFor(tokenB, devB);
    if (a.length !== 1 || b.length !== 1) {
        interleaveFailures++;
        log(`FAIL: round C.${i}: stable devices disturbed (A=${a.length}, B=${b.length})`);
    }
    await api('/Sessions/Logout', { method: 'POST', token: tokenC, deviceId: devC });
}
if (interleaveFailures === 0) log(`PASS: churn of third devices never disturbed two stable sessions`);

// Cleanup: logout the stable pair.
await api('/Sessions/Logout', { method: 'POST', token: tokenA, deviceId: devA });
await api('/Sessions/Logout', { method: 'POST', token: tokenB, deviceId: devB });

const total = failures + splitFailures + interleaveFailures;
assert(total === 0, `rapid churn consistency (${total} failures)`);
