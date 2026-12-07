// Resume-position semantics probe: how PlaybackProgress reports from
// multiple sessions of one user interact in saved user data.
//
// Scenarios:
//   races     - two sessions report different positions; last write wins
//               (documents the server semantics, no bug)
//   stale     - a paused session re-reports its old position and overwrites
//               a fresher position from another session (THE multi-tab bug:
//               the web client keeps its 10s progress timer while paused,
//               so a stale paused tab wins simply by reporting last)
//   gates     - near-the-end reports mark the item played and clear the
//               position (why "it didn't save my position" when quitting
//               close to the end); very-early reports are not saved at all
//
// Usage: node features/resume/api/progress-races.mjs [races|stale|gates|all]
// Default: all. Uses admin; longvideo (1h) as the item.

import { api, getMovieId, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const SCENARIO = process.argv[2] || 'all';
const HOUR_TICKS = 3600 * 10_000_000;

function deviceId(name) {
    return `resume-probe-${name}`;
}

async function login(device) {
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId: device,
        body: { Username: 'admin', Pw: ADMIN_PW }
    });
    if (res.status !== 200) throw new Error(`auth failed on ${device}: ${res.status}`);
    return { token: res.data.AccessToken, userId: res.data.User.Id, device };
}

async function start(sess, itemId, posTicks) {
    return api('/Sessions/Playing', {
        method: 'POST', token: sess.token, deviceId: sess.device,
        body: { ItemId: itemId, PositionTicks: posTicks, PlayMethod: 'DirectPlay', PlaySessionId: `probe-${sess.device}` }
    });
}

async function progress(sess, itemId, posTicks, isPaused) {
    return api('/Sessions/Playing/Progress', {
        method: 'POST', token: sess.token, deviceId: sess.device,
        body: {
            ItemId: itemId, PositionTicks: posTicks, IsPaused: isPaused,
            PlayMethod: 'DirectPlay', PlaySessionId: `probe-${sess.device}`
        }
    });
}

async function stop(sess, itemId, posTicks) {
    return api('/Sessions/Playing/Stopped', {
        method: 'POST', token: sess.token, deviceId: sess.device,
        body: { ItemId: itemId, PositionTicks: posTicks, PlayMethod: 'DirectPlay', PlaySessionId: `probe-${sess.device}` }
    });
}

async function userData(sess, itemId) {
    const res = await api(`/Users/${sess.userId}/Items/${itemId}`, { token: sess.token, deviceId: sess.device });
    return res.data.UserData;
}

async function reset(sessA, sessB, itemId) {
    // clean slate: stop both sessions at position 0 (clears resume data)
    await progress(sessA, itemId, 0, false);
    await stop(sessA, itemId, 0);
    await progress(sessB, itemId, 0, false);
    await stop(sessB, itemId, 0);
    await sleep(500);
}

async function races(sessA, sessB, itemId) {
    log('--- races: last write wins across sessions');
    await reset(sessA, sessB, itemId);
    await start(sessA, itemId, 0);
    await start(sessB, itemId, 0);
    await progress(sessA, itemId, 0.3 * HOUR_TICKS, true);
    await progress(sessB, itemId, 0.6 * HOUR_TICKS, false);
    await sleep(500);
    const posB = (await userData(sessA, itemId)).PlaybackPositionTicks;
    assert(Math.abs(posB - 0.6 * HOUR_TICKS) < 5_000_000, `saved position follows the LAST writer (got ${(posB / HOUR_TICKS * 100).toFixed(1)}%, want ~60%)`);
    await stop(sessA, itemId, 0.3 * HOUR_TICKS);
    await stop(sessB, itemId, 0.6 * HOUR_TICKS);
}

async function stale(sessA, sessB, itemId) {
    log('--- stale: a paused session re-reporting overwrites fresher progress');
    await reset(sessA, sessB, itemId);
    await start(sessA, itemId, 0);
    await start(sessB, itemId, 0);
    // tab A: watches 30%, pauses (its 10s progress timer keeps firing)
    await progress(sessA, itemId, 0.3 * HOUR_TICKS, true);
    // tab B (same user, same profile, ahead at 60%)
    await progress(sessB, itemId, 0.6 * HOUR_TICKS, false);
    await sleep(500);
    const posAfterB = (await userData(sessA, itemId)).PlaybackPositionTicks;
    assert(Math.abs(posAfterB - 0.6 * HOUR_TICKS) < 5_000_000, `position is 60% while B is the last reporter (got ${(posAfterB / HOUR_TICKS * 100).toFixed(1)}%)`);
    // B's tab closes; paused A keeps ticking its STALE position every 10s
    await stop(sessB, itemId, 0.6 * HOUR_TICKS);
    await progress(sessA, itemId, 0.3 * HOUR_TICKS, true); // one more 10s tick from paused A
    await sleep(500);
    const posAfterA = (await userData(sessA, itemId)).PlaybackPositionTicks;
    const regressed = Math.abs(posAfterA - 0.3 * HOUR_TICKS) < 5_000_000;
    assert(regressed, `KNOWN BUG documented: paused stale tab overwrites position (now ${(posAfterA / HOUR_TICKS * 100).toFixed(1)}%, regressed from 60%)`);
    if (!regressed) log(`position stayed at ${(posAfterA / HOUR_TICKS * 100).toFixed(1)}% - the bug is FIXED, update this scenario to assert the fix`);
    await stop(sessA, itemId, 0.3 * HOUR_TICKS);
}

async function gates(sessA, itemId) {
    log('--- gates: near-the-end marks played, very-early is not saved');
    await reset(sessA, sessA, itemId);
    await start(sessA, itemId, 0);
    await progress(sessA, itemId, 0.96 * HOUR_TICKS, false);
    await sleep(500);
    let ud = await userData(sessA, itemId);
    assert(ud.Played, `96% marks the item played (Played=${ud.Played}) - position cleared, "it didn't save" when quitting near the end`);
    await progress(sessA, itemId, 0.02 * HOUR_TICKS, true);
    await sleep(500);
    ud = await userData(sessA, itemId);
    assert(ud.PlaybackPositionTicks === 0, `2% is below MinResumePct and is not saved (position=${ud.PlaybackPositionTicks}; Played stays ${ud.Played} - the watched flag survives rewind, by design)`);
    await stop(sessA, itemId, 0);
}

const itemId = await getMovieId();
log(`item: ${itemId}`);
const sessA = await login(deviceId('A'));
const sessB = await login(deviceId('B'));
log(`admin user ${sessA.userId}, sessions A/B on separate devices (one user, two sessions - like two tabs after session-merging, or phone+browser)`);

if (SCENARIO === 'all' || SCENARIO === 'races') await races(sessA, sessB, itemId);
if (SCENARIO === 'all' || SCENARIO === 'stale') await stale(sessA, sessB, itemId);
if (SCENARIO === 'all' || SCENARIO === 'gates') await gates(sessA, itemId);
log('done');
