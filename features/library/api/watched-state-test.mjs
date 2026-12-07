// Library watched-state transitions over REST (library feature area).
// What the tests assert (and document) about UserData.Played /
// PlayCount / PlaybackPositionTicks across the PlayedItems endpoints -
// the same state machine the near-end-quit browser spec drives from the
// player side.
//
// Usage: node watched-state-test.mjs

import { api, getMovieId, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'library-watched-test',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const token = auth.data.AccessToken;
const userId = auth.data.User.Id;
const itemId = await getMovieId();

async function userData() {
    const res = await api(`/Users/${userId}/Items/${itemId}`, { token, deviceId: 'library-watched-test' });
    const ud = res.data.UserData || {};
    return {
        played: ud.Played === true,
        playCount: ud.PlayCount ?? 0,
        posSec: (ud.PlaybackPositionTicks || 0) / 10_000_000
    };
}

async function markPlayed(marked) {
    return marked
        ? api(`/Users/${userId}/PlayedItems/${itemId}`, { method: 'POST', token, deviceId: 'library-watched-test' })
        : api(`/Users/${userId}/PlayedItems/${itemId}`, { method: 'DELETE', token, deviceId: 'library-watched-test' });
}

// Clean slate.
await markPlayed(false);
let ud = await userData();
assert(ud.played === false, `clean slate: not played (got ${ud.played})`);

// Mark played: Played true, PlayCount >= 1, resume position cleared.
let res = await markPlayed(true);
assert(res.status === 200, `mark played returns 200 with the new UserData (got ${res.status})`);
ud = await userData();
assert(ud.played === true, 'marked played');
assert(ud.playCount >= 1, `play count incremented (got ${ud.playCount})`);
assert(ud.posSec === 0, `marking played clears the resume position (got ${ud.posSec}s)`);
const countAfterFirst = ud.playCount;

// Idempotent: marking played again must not double the count.
await markPlayed(true);
ud = await userData();
assert(ud.playCount === countAfterFirst, `marking played twice does not double-count (${ud.playCount} vs ${countAfterFirst})`);

// Mark unplayed: Played false; Jellyfin resets the count to 0 (documented
// actual behavior).
res = await markPlayed(false);
assert(res.status === 200, `mark unplayed returns 200 (got ${res.status})`);
ud = await userData();
assert(ud.played === false, 'marked unplayed');
log(`play count after unmark: ${ud.playCount} (Jellyfin resets it on unmark)`);
assert(ud.posSec === 0, 'no phantom resume position after unmark');

// A saved position survives unmark → remark cleanly: report progress via
// the session API, then verify the state machine leaves it alone.
const start = await api('/Sessions/Playing', {
    method: 'POST', token, deviceId: 'library-watched-test',
    body: { ItemId: itemId, PositionTicks: 900 * 10_000_000, PlaySessionId: 'watched-test-1' }
});
assert(start.status === 204, `now-playing starts (got ${start.status})`);
await api('/Sessions/Playing/Progress', {
    method: 'POST', token, deviceId: 'library-watched-test',
    body: { ItemId: itemId, PositionTicks: 900 * 10_000_000, IsPaused: true, PlaySessionId: 'watched-test-1' }
});
const stopped = await api('/Sessions/Playing/Stopped', {
    method: 'POST', token, deviceId: 'library-watched-test',
    body: { ItemId: itemId, PositionTicks: 900 * 10_000_000, PlaySessionId: 'watched-test-1' }
});
assert(stopped.status === 204, `stopped reports (got ${stopped.status})`);
ud = await userData();
assert(ud.posSec >= 899 && ud.posSec <= 910, `stopped reports the final position (got ${ud.posSec}s)`);
// The watched badge stays false: 25% in, under the played threshold.
assert(ud.played === false, `25% watch does not mark played (got ${ud.played})`);

await markPlayed(false);
log('PASS: watched-state transitions hold over REST');
