// Remote session control (the cast/control surface): one session commands
// another session's playback. The protocol is WEBSOCKET PUSH: the server
// accepts the REST command (204) and sends a 'Play' message to the player's
// websocket; the player's REPORTED state only changes once it obeys and
// reports back. A REST-only player never receives anything (documented
// here) - remote control requires a live connection.
//
// Usage: node remote-control-test.mjs

import { Client } from '../../syncplay/lib/client.mjs';
import { api, getMovieId, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

// The "player": a real client with a websocket (like the web app).
const player = await new Client('player', 'admin', ADMIN_PW, 'remote-control-player').auth();
await player.openSocket();
// The web client declares its capabilities on connect; the server only
// delivers control commands to sessions that opted in via
// /Sessions/Capabilities.
const capRes = await player.call('/Sessions/Capabilities', 'POST', {
    SupportsRemoteControl: true
});
assert(capRes.status === 204, `player declares remote-control capability (got ${capRes.status})`);

// The "remote" device: the admin issuing commands.
const remote = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'remote-control-remote',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const rH = { token: remote.data.AccessToken, deviceId: 'remote-control-remote' };

const movieId = await getMovieId();

async function playerSession() {
    const res = await api('/Sessions', { token: player.token, deviceId: 'remote-control-player' });
    return (res.data || []).find(s => s.DeviceId === 'remote-control-player');
}

// The player starts playback at 10 min.
let res = await player.call('/Sessions/Playing', 'POST', {
    ItemId: movieId, PositionTicks: 600 * 10_000_000, PlaySessionId: 'remote-control-test-1'
});
assert(res.status === 204, `player starts playback (got ${res.status})`);
const sid = (await playerSession())?.Id;
assert(!!sid, 'player session listed');

// The player obeys remote commands when they arrive over its websocket
// (mirrors what the web client's RemoteControlProvider does), then reports.
// Remote control arrives as a 'Playstate' websocket message.
const waitCommand = (cmd, timeout = 10_000) => player.wait(
    m => m.MessageType === 'Playstate' && m.Data?.Command === cmd, timeout, `command ${cmd}`
);
async function reportProgress(posSec, isPaused) {
    await player.call('/Sessions/Playing/Progress', 'POST', {
        ItemId: movieId, PositionTicks: posSec * 10_000_000, IsPaused: isPaused,
        PlaySessionId: 'remote-control-test-1'
    });
}

// PAUSE: accepted, delivered, obeyed, reported.
let waitPause = waitCommand('Pause');
res = await api(`/Sessions/${sid}/Playing/Pause`, { method: 'POST', ...rH });
assert(res.status === 204, `remote pause accepted (got ${res.status})`);
assert(!!(await waitPause), 'pause command delivered over the player websocket');
await reportProgress(600, true);
let session = await playerSession();
assert(session.PlayState?.IsPaused === true, 'player reports paused after obeying remote pause');

// UNPAUSE.
let waitUnpause = waitCommand('Unpause');
res = await api(`/Sessions/${sid}/Playing/Unpause`, { method: 'POST', ...rH });
assert(res.status === 204, `remote unpause accepted (got ${res.status})`);
assert(!!(await waitUnpause), 'unpause command delivered');
await reportProgress(1500, false);
session = await playerSession();
assert(session.PlayState?.IsPaused === false, 'player reports unpaused');

// SEEK: the position travels as the seekPositionTicks QUERY parameter
// ([FromQuery] on the controller) - a body PositionTicks is silently
// ignored.
let waitSeek = waitCommand('Seek');
res = await api(`/Sessions/${sid}/Playing/Seek?seekPositionTicks=${1500 * 10_000_000}`, {
    method: 'POST', ...rH
});
assert(res.status === 204, `remote seek accepted (got ${res.status})`);
const seekMsg = await waitSeek;
assert(seekMsg.Data.SeekPositionTicks === 1500 * 10_000_000,
    `seek command carries the position (${seekMsg.Data.SeekPositionTicks})`);
session = await playerSession();
const posS = (session.PlayState?.PositionTicks || 0) / 10_000_000;
assert(Math.abs(posS - 1500) <= 15, `player position ~25 min after obeying seek (got ${posS}s)`);

// STOP: ends playback.
let waitStop = waitCommand('Stop');
res = await api(`/Sessions/${sid}/Playing/Stop`, { method: 'POST', ...rH });
assert(res.status === 204, `remote stop accepted (got ${res.status})`);
assert(!!(await waitStop), 'stop command delivered');
await player.call('/Sessions/Playing/Stopped', 'POST', {
    ItemId: movieId, PositionTicks: 1500 * 10_000_000, PlaySessionId: 'remote-control-test-1'
});
session = await playerSession();
assert(!session.NowPlayingItem, 'player no longer playing after obeying remote stop');

// REST-only sessions never receive commands: a second REST-only player gets
// 204s but no state change (the command has nowhere to be delivered).
const dumb = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'remote-control-dumb',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const dH = { token: dumb.data.AccessToken, deviceId: 'remote-control-dumb' };
await api('/Sessions/Playing', {
    method: 'POST', ...dH, body: { ItemId: movieId, PositionTicks: 60 * 10_000_000, PlaySessionId: 'remote-control-test-2' }
});
const dumbSession = (await api('/Sessions', dH)).data.find(s => s.DeviceId === 'remote-control-dumb');
res = await api(`/Sessions/${dumbSession.Id}/Playing/Pause`, { method: 'POST', ...rH });
assert(res.status === 204, `command to a REST-only session is still accepted (got ${res.status})`);
const dumbAfter = (await api('/Sessions', dH)).data.find(s => s.DeviceId === 'remote-control-dumb');
assert(dumbAfter.PlayState?.IsPaused !== true,
    'REST-only session state does not change (no live connection to deliver to)');
await api('/Sessions/Logout', { method: 'POST', ...dH });

await player.closeSocket();
log('PASS: remote control protocol (accept -> websocket deliver -> obey -> report) holds');
