// Remote-control session-command matrix: the /Sessions/{id}/Playing family a
// controlling client uses to drive ANOTHER session's playback. Admin is the
// controller, bob's session is the target (a real websocket target, plus a
// REST-only target for the no-connection cells). Verified against v12.4
// (Jellyfin.Api/Controllers/SessionController.cs + Emby.Server.Implementations/
// Session/SessionManager.cs, Jellyfin.Api/Middleware/ExceptionMiddleware.cs).
//
// Surface enumerated from the controller (v12.4 - there is no separate
// /Playing/Seek route; Seek is Playing/{command} + a query param):
//   POST /Sessions/{id}/Playing              playCommand (PlayNow|PlayNext|PlayLast|...), itemIds - BOTH QUERY PARAMS
//   POST /Sessions/{id}/Playing/{command}    PlaystateCommand: Stop|Pause|Unpause|NextTrack|
//                                             PreviousTrack|Seek|Rewind|FastForward|PlayPause
//   POST /Sessions/{id}/System/{command}     GeneralCommandType -> GeneralCommand
//   POST /Sessions/{id}/Command/{command}    GeneralCommandType -> GeneralCommand
//   POST /Sessions/{id}/Command             full GeneralCommand (body: Name + Arguments)
//   POST /Sessions/{id}/Message             MessageCommand -> GeneralCommand "DisplayMessage"
//   POST /Sessions/Capabilities              QUERY params (supportsMediaControl), NOT a body
//
// Matrix pinned (observed 2026-12-08, v12.4 my-build):
//   - Delivery is WEBSOCKET PUSH, never server-side mutation: every command
//     to an existing session returns 204 and is forwarded to the target's
//     session controllers as a ws message (Play / Playstate / GeneralCommand).
//     The server-side session record (NowPlayingItem, PlayState) changes ONLY
//     when the target obeys and reports back (/Sessions/Playing[/Progress]).
//     POST /Sessions/{id}/Playing does NOT set NowPlayingItem by itself.
//   - NO target websocket: still 204, silently dropped (SessionManager.
//     SendMessageToSession iterates zero controllers), record untouched.
//   - Delivery is NOT gated on declared capabilities: the ws target receives
//     commands before declaring anything. SupportsRemoteControl (computed) =
//     capabilities.supportsMediaControl (a QUERY param!) AND a live ws
//     controller; it only gates the /Sessions?controllableByUserId filter.
//     Capabilities PERSIST per device id across sessions (a re-auth on the
//     same device id keeps its declaration - hence the per-run device ids
//     below, so this spec is deterministic on re-runs).
//   - Authz (AssertCanControl + ExceptionMiddleware): admin -> bob 204
//     (EnableRemoteControlOfOtherUsers), bob -> admin 403 (SecurityException),
//     anonymous 401 ([Authorize]), unknown session id 404 FOR EVERYONE
//     (ResourceNotFound is thrown before the permission check).
//     Missing/bad command params: 400 (model binding).
//   - Play/Playstate messages carry ControllingUserId = the controller's user
//     id; the Message command arrives as DisplayMessage with ControllingUserId
//     ALL-ZEROS (SendMessageCommand never populates it).
//
// Usage: node features/sessions/api/remote-control-test.mjs  (repo root)

import WebSocket from 'ws';
import { api, getBase, getMovieId, log, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

// Per-run device ids: capabilities persist per device id across sessions, so
// a fixed id would leak the previous run's supportsMediaControl declaration
// into the "before declaring" cells.
const RUN = Date.now().toString(36);
const DEV_ADMIN = `rc-matrix-admin-${RUN}`;        // the controlling device (admin)
const DEV_BOB = `rc-matrix-bob-${RUN}`;           // target: bob with a live websocket
const DEV_BOB_REST = `rc-matrix-bob-rest-${RUN}`; // target: bob, REST-only (no ws)
const PLAY_SESS = 'rc-matrix-play-1';
const FAKE_ID = '12345678-1234-1234-1234-123456789abc';

async function auth(username, password, deviceId) {
    const res = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId, body: { Username: username, Pw: password }
    });
    if (res.status !== 200) throw new Error(`auth failed for ${deviceId}: ${res.status}`);
    return { token: res.data.AccessToken, userId: res.data.User.Id, deviceId };
}

// All sessions belonging to THIS spec (so cleanup checks are self-scoped).
async function mySessions() {
    const res = await api('/Sessions', { token: admin.token, deviceId: DEV_ADMIN });
    return (res.data || []).filter(s =>
        s.DeviceId === DEV_ADMIN || s.DeviceId === DEV_BOB || s.DeviceId === DEV_BOB_REST);
}
const byDevice = (list, deviceId) => list.find(s => s.DeviceId === deviceId);

// The sessions websocket harness (same socket auth + KeepAlive mirroring as
// sessions-test.mjs): all inbound messages buffered, each delivery awaited.
function openSocket(client) {
    const messages = [];
    const ws = new WebSocket(`${getBase().replace(/^http/, 'ws')}/socket?ApiKey=${client.token}`, {
        headers: {
            'Authorization': `MediaBrowser Token="${client.token}", Client="RemoteControlTest", Device="test-device", DeviceId="${client.deviceId}", Version="1.0.0"`
        }
    });
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.MessageType === 'ForceKeepAlive') {
            ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        }
        messages.push(msg);
    });
    const opened = new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
    });
    // Resolves the first buffered message matching predicate, or null at timeout.
    const next = (predicate, timeout = 10_000) => {
        const deadline = Date.now() + timeout;
        return (function poll() {
            const hit = messages.find(predicate);
            if (hit) return Promise.resolve(hit);
            if (Date.now() > deadline) return Promise.resolve(null);
            return new Promise(r => setTimeout(r, 100)).then(poll);
        })();
    };
    return { ws, messages, opened, next };
}

// ---------------------------------------------------------------- setup

const admin = await auth('admin', ADMIN_PW, DEV_ADMIN);
const bob = await auth('bob', BOB_PW, DEV_BOB);
const bobRest = await auth('bob', BOB_PW, DEV_BOB_REST);
const movieId = await getMovieId();

const socket = openSocket(bob);
await socket.opened;
await new Promise(r => setTimeout(r, 1500)); // let the server attach the socket

let list = await mySessions();
let target = byDevice(list, DEV_BOB);
let restTarget = byDevice(list, DEV_BOB_REST);
assert(!!target && !!restTarget, 'admin lists both bob target sessions');
assert(target.Id !== restTarget.Id, 'the ws target and REST-only target are distinct sessions');
assert(target.SupportsRemoteControl === false,
    'ws target has SupportsRemoteControl=false before declaring capabilities (delivery is asserted below anyway)');
const targetId = target.Id;
const restId = restTarget.Id;

// The controller (admin) and the target's own report calls.
const ctrl = (path, opts = {}) => api(path, { method: 'POST', token: admin.token, deviceId: DEV_ADMIN, ...opts });
const report = (path, body) => api(path, {
    method: 'POST', token: bob.token, deviceId: DEV_BOB, body
});
const restReport = (path, body) => api(path, {
    method: 'POST', token: bobRest.token, deviceId: DEV_BOB_REST, body
});

// ---------------------------------------- 1. delivery: the /Playing command

// POST /Sessions/{id}/Playing: accepted, delivered as a ws "Play" message -
// and the server record does NOT change until the target reports.
const waitPlay = socket.next(m => m.MessageType === 'Play' && m.Data?.PlayCommand === 'PlayNow');
let res = await ctrl(`/Sessions/${targetId}/Playing?playCommand=PlayNow&itemIds=${movieId}&startPositionTicks=${600 * 10_000_000}`);
assert(res.status === 204, `admin -> bob /Playing (PlayNow): 204 (got ${res.status})`);
const playMsg = await waitPlay;
assert(!!playMsg, 'target ws receives the Play message');
assert(playMsg?.Data?.ItemIds?.[0] === movieId,
    `Play message carries the resolved item id (${playMsg?.Data?.ItemIds?.[0]})`);
assert(playMsg?.Data?.StartPositionTicks === 600 * 10_000_000,
    `Play message carries startPositionTicks (${playMsg?.Data?.StartPositionTicks})`);
assert(playMsg?.Data?.ControllingUserId === admin.userId,
    `Play message carries ControllingUserId = admin (${playMsg?.Data?.ControllingUserId})`);
target = byDevice(await mySessions(), DEV_BOB);
assert(!target.NowPlayingItem,
    'remote /Playing alone does NOT set NowPlayingItem (no server-side mutation)');

// The target obeys (starts the item) and reports: NOW the record flips.
res = await report('/Sessions/Playing', {
    ItemId: movieId, PositionTicks: 600 * 10_000_000, PlaySessionId: PLAY_SESS
});
assert(res.status === 204, `target reports playback start (got ${res.status})`);
target = byDevice(await mySessions(), DEV_BOB);
assert(target.NowPlayingItem?.Id === movieId,
    'target report sets NowPlayingItem on the session record');
assert(Math.abs((target.PlayState?.PositionTicks || 0) / 10_000_000 - 600) <= 5,
    `session PlayState at ~10min after the report (got ${(target.PlayState?.PositionTicks || 0) / 10_000_000}s)`);

// --------------------------------------- 2. delivery: the playstate family

// Each PlaystateCommand value: 204 + Playstate ws message with the command
// name and the controller's user id. The target obeys pause/unpause/seek/stop
// and reports; the remaining commands are pinned as delivered-only.
const playstate = async (command, query = '') => {
    const wait = socket.next(m => m.MessageType === 'Playstate' && m.Data?.Command === command);
    const r = await ctrl(`/Sessions/${targetId}/Playing/${command}${query}`);
    const msg = await wait;
    assert(r.status === 204, `admin -> bob Playing/${command}: 204 (got ${r.status})`);
    assert(!!msg, `target ws receives Playstate ${command}`);
    assert(msg?.Data?.ControllingUserId === admin.userId,
        `Playstate ${command} carries ControllingUserId = admin (${msg?.Data?.ControllingUserId})`);
    return msg;
};

await playstate('Pause');
await report('/Sessions/Playing/Progress', {
    ItemId: movieId, PositionTicks: 600 * 10_000_000, IsPaused: true, PlaySessionId: PLAY_SESS
});
target = byDevice(await mySessions(), DEV_BOB);
assert(target.PlayState?.IsPaused === true, 'target paused after obeying remote pause');

await playstate('Unpause');
await report('/Sessions/Playing/Progress', {
    ItemId: movieId, PositionTicks: 700 * 10_000_000, IsPaused: false, PlaySessionId: PLAY_SESS
});
target = byDevice(await mySessions(), DEV_BOB);
assert(target.PlayState?.IsPaused === false, 'target unpaused after obeying remote unpause');

// Seek: the position travels as the seekPositionTicks QUERY parameter.
const seekMsg = await playstate('Seek', `?seekPositionTicks=${1500 * 10_000_000}`);
assert(seekMsg?.Data?.SeekPositionTicks === 1500 * 10_000_000,
    `Seek message carries SeekPositionTicks (${seekMsg?.Data?.SeekPositionTicks})`);
await report('/Sessions/Playing/Progress', {
    ItemId: movieId, PositionTicks: 1500 * 10_000_000, IsPaused: false, PlaySessionId: PLAY_SESS
});
target = byDevice(await mySessions(), DEV_BOB);
assert(Math.abs((target.PlayState?.PositionTicks || 0) / 10_000_000 - 1500) <= 5,
    `target at ~25min after obeying remote seek (got ${(target.PlayState?.PositionTicks || 0) / 10_000_000}s)`);

// The transport-only commands: delivered, target need not act on them.
await playstate('NextTrack');
await playstate('PreviousTrack');
await playstate('Rewind');
await playstate('FastForward');
await playstate('PlayPause');

// Stop: the last remote playstate command; obeying it ends playback.
await playstate('Stop');
await report('/Sessions/Playing/Stopped', {
    ItemId: movieId, PositionTicks: 1500 * 10_000_000, PlaySessionId: PLAY_SESS
});
target = byDevice(await mySessions(), DEV_BOB);
assert(!target.NowPlayingItem, 'target stopped after obeying remote stop (NowPlayingItem cleared)');

// --------------------------- 3. delivery: general commands and the message

// /Command/{command} and /System/{command} are the same wire shape:
// a GeneralCommand ws message with Name + ControllingUserId + Arguments.
const waitFull = socket.next(m => m.MessageType === 'GeneralCommand' && m.Data?.Name === 'SetVolume');
res = await ctrl(`/Sessions/${targetId}/Command/VolumeUp`);
assert(res.status === 204, `admin -> bob Command/VolumeUp: 204 (got ${res.status})`);
const volMsg = await socket.next(m => m.MessageType === 'GeneralCommand' && m.Data?.Name === 'VolumeUp');
assert(!!volMsg, 'target ws receives GeneralCommand VolumeUp');
assert(volMsg?.Data?.ControllingUserId === admin.userId,
    `GeneralCommand carries ControllingUserId = admin (${volMsg?.Data?.ControllingUserId})`);

res = await ctrl(`/Sessions/${targetId}/System/ToggleFullscreen`);
assert(res.status === 204, `admin -> bob System/ToggleFullscreen: 204 (got ${res.status})`);
const sysMsg = await socket.next(m => m.MessageType === 'GeneralCommand' && m.Data?.Name === 'ToggleFullscreen');
assert(!!sysMsg, 'System command arrives as a GeneralCommand message too');

// Full general command: the Arguments body survives the hop.
res = await ctrl(`/Sessions/${targetId}/Command`, {
    body: { Name: 'SetVolume', Arguments: { Volume: '42' } }
});
assert(res.status === 204, `admin -> bob Command (full): 204 (got ${res.status})`);
const fullMsg = await waitFull;
assert(!!fullMsg, 'target ws receives the full general command');
assert(fullMsg?.Data?.Arguments?.Volume === '42',
    `full command Arguments survive the hop (${JSON.stringify(fullMsg?.Data?.Arguments)})`);

// /Message: text command delivered as DisplayMessage; pinned quirk - its
// ControllingUserId is ALL-ZEROS (SendMessageCommand never populates it).
res = await ctrl(`/Sessions/${targetId}/Message`, {
    body: { Header: 'rc-matrix', Text: 'hello target', TimeoutMs: 5000 }
});
assert(res.status === 204, `admin -> bob Message: 204 (got ${res.status})`);
const displayMsg = await socket.next(m =>
    m.MessageType === 'GeneralCommand' && m.Data?.Name === 'DisplayMessage'
    && m.Data?.Arguments?.Text === 'hello target');
assert(!!displayMsg, 'target ws receives the message as DisplayMessage');
assert(displayMsg?.Data?.Arguments?.Header === 'rc-matrix'
    && displayMsg?.Data?.Arguments?.TimeoutMs === '5000',
    `DisplayMessage carries Header/Text/TimeoutMs (${JSON.stringify(displayMsg?.Data?.Arguments)})`);
assert(displayMsg?.Data?.ControllingUserId === '00000000000000000000000000000000',
    `DisplayMessage ControllingUserId is all-zeros (pinned quirk, got ${displayMsg?.Data?.ControllingUserId})`);

// ------------------------------------ 4. no target websocket: silent drop

// The REST-only bob session: every command family still 204s (nothing to
// deliver to), the server-side record never changes, nothing errors.
await restReport('/Sessions/Playing', {
    ItemId: movieId, PositionTicks: 60 * 10_000_000, PlaySessionId: 'rc-matrix-play-2'
});
restTarget = byDevice(await mySessions(), DEV_BOB_REST);
assert(restTarget.NowPlayingItem?.Id === movieId, 'REST-only target is playing after its own report');

for (const [name, path, opts] of [
    ['Playing', `/Sessions/${restId}/Playing?playCommand=PlayNow&itemIds=${movieId}`],
    ['Playing/Pause', `/Sessions/${restId}/Playing/Pause`],
    ['Command/Back', `/Sessions/${restId}/Command/Back`],
    ['System/GoHome', `/Sessions/${restId}/System/GoHome`],
    ['Message', `/Sessions/${restId}/Message`, { body: { Header: 'h', Text: 'rest-only' } }]
]) {
    const r = await ctrl(path, opts);
    assert(r.status === 204, `no-ws target ${name}: still 204 (got ${r.status})`);
    await new Promise(r2 => setTimeout(r2, 300));
}
restTarget = byDevice(await mySessions(), DEV_BOB_REST);
assert(restTarget.PlayState?.IsPaused !== true,
    'no-ws target: Pause did NOT mutate the session record (silent drop)');
// The record's PositionTicks extrapolates over wall-clock time while the
// target reports active playback, so compare against the reported ~10min,
// not exact ticks: the dropped commands moved it nowhere.
const restPosSec = (restTarget.PlayState?.PositionTicks || 0) / 10_000_000;
assert(Math.abs(restPosSec - 60) <= 30,
    `no-ws target: position still ~10min, the dropped commands moved it nowhere (got ${restPosSec}s)`);
await restReport('/Sessions/Playing/Stopped', {
    ItemId: movieId, PositionTicks: 60 * 10_000_000, PlaySessionId: 'rc-matrix-play-2'
});
restTarget = byDevice(await mySessions(), DEV_BOB_REST);
assert(!restTarget.NowPlayingItem, 'REST-only target playback stopped by its own report');

// ----------------------------------------------- 5. authz status matrix

// The per-caller cells for one representative of each command family.
// bob -> admin: 403 everywhere (SecurityException - bob lacks
// EnableRemoteControlOfOtherUsers). anonymous: 401 ([Authorize]). Unknown
// session id: 404 for admin AND bob (lookup precedes the permission check).
const adminSessionId = byDevice(await mySessions(), DEV_ADMIN).Id;
const FAMILY = (sid) => ([
    ['Playing', `/Sessions/${sid}/Playing?playCommand=PlayNow&itemIds=${movieId}`, {}],
    ['Playing/Pause', `/Sessions/${sid}/Playing/Pause`, {}],
    ['System/cmd', `/Sessions/${sid}/System/ToggleFullscreen`, {}],
    ['Command/cmd', `/Sessions/${sid}/Command/Back`, {}],
    ['Command (full)', `/Sessions/${sid}/Command`, { body: { Name: 'SetVolume', Arguments: { Volume: '1' } } }],
    ['Message', `/Sessions/${sid}/Message`, { body: { Header: 'h', Text: 't' } }],
]);

let bobCells = 0;
for (const [name, path, opts] of FAMILY(adminSessionId)) {
    const r = await api(path, { method: 'POST', token: bob.token, deviceId: DEV_BOB, ...opts });
    assert(r.status === 403, `authz bob->admin ${name}: 403 (got ${r.status})`);
    bobCells++;
}
log(`authz matrix: bob->admin uniformly 403 across all ${bobCells} command families`);

let anonCells = 0;
for (const [name, path] of FAMILY(targetId).map(([n, p]) => [n, p])) {
    const status = await fetch(getBase() + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ Header: 'h', Text: 't' })
    }).then(r => r.status);
    assert(status === 401, `authz anonymous ${name}: 401 (got ${status})`);
    anonCells++;
}
log(`authz matrix: anonymous uniformly 401 across all ${anonCells} command families`);

let fakeCells = 0;
for (const caller of [admin, bob]) {
    for (const [name, path, opts] of FAMILY(FAKE_ID)) {
        const r = await api(path, { method: 'POST', token: caller.token, deviceId: caller.deviceId, ...opts });
        assert(r.status === 404, `authz ${caller === bob ? 'bob' : 'admin'} -> unknown session ${name}: 404 (got ${r.status})`);
        fakeCells++;
    }
}
log(`authz matrix: unknown session id uniformly 404 for admin AND bob (${fakeCells} cells) - lookup precedes permission`);

// Protocol edge cells: model binding rejects before any delivery.
res = await ctrl(`/Sessions/${targetId}/Playing`); // playCommand + itemIds are required
assert(res.status === 400, `Playing without playCommand/itemIds: 400 (got ${res.status})`);
res = await ctrl(`/Sessions/${targetId}/Playing/Bogus`);
assert(res.status === 400, `Playing/{bogus enum}: 400 (got ${res.status})`);
res = await ctrl(`/Sessions/${targetId}/Command/Bogus`);
assert(res.status === 400, `Command/{bogus enum}: 400 (got ${res.status})`);

// ---------------------------- 6. capabilities + the discovery-side filter

// SupportsRemoteControl is computed: declared capability (via the QUERY
// param supportsMediaControl - a request body is ignored, the earlier
// version of this spec declared caps via body and it was a no-op) AND a live
// ws controller. It gates only the controllableByUserId discovery filter.
res = await api('/Sessions/Capabilities?supportsMediaControl=true', {
    method: 'POST', token: bob.token, deviceId: DEV_BOB
});
assert(res.status === 204, `target declares supportsMediaControl via query (got ${res.status})`);
res = await api('/Sessions/Capabilities?supportsMediaControl=true', {
    method: 'POST', token: bobRest.token, deviceId: DEV_BOB_REST
});
assert(res.status === 204, `REST-only target declares the same (got ${res.status})`);
list = await mySessions();
target = byDevice(list, DEV_BOB);
restTarget = byDevice(list, DEV_BOB_REST);
assert(target.SupportsRemoteControl === true,
    'ws target: SupportsRemoteControl flips true after declaring + live ws');
assert(restTarget.SupportsRemoteControl === false,
    'REST-only target: SupportsRemoteControl stays false (no live ws controller)');

const controllable = await api(`/Sessions?controllableByUserId=${admin.userId}`, {
    token: admin.token, deviceId: DEV_ADMIN
});
const seesWs = (controllable.data || []).some(s => s.DeviceId === DEV_BOB);
const seesRest = (controllable.data || []).some(s => s.DeviceId === DEV_BOB_REST);
assert(seesWs && !seesRest,
    `controllableByUserId discovery lists only the ws-capable target (ws=${seesWs}, rest=${seesRest})`);

// ------------------------------------------------------------ cleanup

// Playback state: the ws target is already stopped (section 2); assert no
// spec device is left playing, then end all sessions this spec created.
list = await mySessions();
assert(list.every(s => !s.NowPlayingItem), 'no spec session left in a playing state');

socket.ws.close();
await new Promise(r => setTimeout(r, 1500)); // a clean ws close ends the session
for (const client of [admin, bob, bobRest]) {
    await api('/Sessions/Logout', { method: 'POST', token: client.token, deviceId: client.deviceId });
}
await new Promise(r => setTimeout(r, 500));
const leftovers = await mySessions();
assert(leftovers.length === 0,
    `all spec sessions cleaned up (${leftovers.length} left: ${leftovers.map(s => s.DeviceId).join(', ')})`);

log('PASS: remote-control session-command matrix (delivery, no-ws drop, authz cells, capabilities)');
