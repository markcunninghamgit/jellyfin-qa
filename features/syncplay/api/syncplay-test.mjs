// SyncPlay integration test harness.
// Simulates browser sessions against a running Jellyfin server: each Client
// is one (user, deviceId) pair, i.e. one session, with a websocket attached.
//
// Usage: node syncplay-test.mjs [scenario] [port|baseURL]
// Scenarios: phase21 (default), phase22, phase21quiet, phase25, phase26,
//            phase26drop, cfidle
//
// Credentials: admin/adminadmin and bob/bobbob (created by setup-server.sh).

import { Client } from '../lib/client.mjs';
import { api, setBase, getMovieId, log, sleep, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

if (process.argv[3]) {
    setBase(/^https?:\/\//.test(process.argv[3]) ? process.argv[3] : `http://localhost:${process.argv[3]}`);
}

// ---------------------------------------------------------------- scenarios

// Verify Phase 2.1 behavior on the current server image.
async function phase21() {
    const movieId = await getMovieId();
    log(`movie id: ${movieId}`);

    const alice = await new Client('alice-tab1', 'admin', ADMIN_PW, 'device-alice').auth();
    await alice.openSocket();

    // Create a named group.
    const createRes = await alice.createGroup('Movie Night');
    assert(createRes.status === 200, `create group returns 200 (got ${createRes.status})`);
    const groupId = createRes.data.GroupId;
    assert(createRes.data.GroupName === 'Movie Night', `group name echoed: ${createRes.data.GroupName}`);
    // The creating session IS a member: New must say so (fork fix 202e1cfd3a;
    // previously IsMember/IsSelf defaulted to false in the New response).
    assert(createRes.data.IsMember === true, `New response IsMember=true (got ${createRes.data.IsMember})`);
    const newSelf = (createRes.data.Members || []).find(m => m.IsSelf);
    assert(!!newSelf && newSelf.UserName === 'admin', 'New response marks the creator IsSelf');
    log(`group id: ${groupId}`);

    // Own listing flags membership (IsMember is the Phase 2.1 server change).
    let list = (await alice.listGroups()).data;
    const own = list.find(g => g.GroupId === groupId);
    assert(!!own, 'group visible in own list');
    assert(own.IsMember === true, `own listing IsMember=true (got ${own.IsMember})`);

    // Second session, second user, joins.
    const bob = await new Client('bob-laptop', 'bob', BOB_PW, 'device-bob').auth();
    await bob.openSocket();
    list = (await bob.listGroups()).data;
    const bobsView = list.find(g => g.GroupId === groupId);
    assert(!!bobsView, 'group visible to bob');
    assert(bobsView.IsMember === false, `bob sees IsMember=false (got ${bobsView.IsMember})`);
    const bobJoinedPromise = bob.wait(m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'GroupJoined', 10000, 'GroupJoined');
    assert((await bob.joinGroup(groupId)).status === 204, 'bob joins');
    const bobJoined = await bobJoinedPromise;
    assert(bobJoined.Data.Data.GroupName === 'Movie Night', 'bob GroupJoined carries group name');

    // Ghost-refresh scenario: a second tab of the same browser (same deviceId =
    // same session) opens a new socket BEFORE the old one dies, exactly like a
    // page refresh racing the old socket's close. The session must survive with
    // its membership, and the new tab must be able to DISCOVER it (IsMember).
    const aliceTab2 = new Client('alice-tab2', 'admin', ADMIN_PW, 'device-alice');
    await aliceTab2.auth();
    await aliceTab2.openSocket();
    // Give the server time to attach the new socket to the session's
    // websocket controller before the old socket dies.
    await sleep(2000);
    alice.ws.terminate(); // old tab's socket dies late, like a browser refresh
    await sleep(1000);

    // The old session survives the race (ghost); the new tab can DISCOVER the
    // membership via IsMember and rejoin (the Phase 2.1 client fix).
    list = (await aliceTab2.listGroups()).data;
    const afterRefresh = list.find(g => g.GroupId === groupId);
    assert(!!afterRefresh, 'group still exists after refresh');
    assert(afterRefresh.IsMember === true, `refreshed session discovers IsMember=true (got ${afterRefresh.IsMember})`);
    assert(afterRefresh.Participants.length === 2, `group has 2 participants (got ${afterRefresh.Participants.length})`);

    // Rejoin = restore path; group membership count must not double.
    assert((await aliceTab2.joinGroup(groupId)).status === 204, 'rejoin (restore) succeeds');
    await sleep(500);
    list = (await bob.listGroups()).data;
    assert(list.find(g => g.GroupId === groupId).Participants.length === 2,
        `participants still 2 after restore (got ${list.find(g => g.GroupId === groupId).Participants.length})`);

    // Real teardown: both sessions end (sockets closed properly); group dies.
    await aliceTab2.closeSocket();
    await sleep(1500); // give the server time to process SessionEnded
    await bob.closeSocket();
    await sleep(1500);
    const third = await new Client('checker', 'bob', BOB_PW, 'device-checker').auth();
    list = (await third.listGroups()).data;
    assert(list.length === 0 || !list.find(g => g.GroupId === groupId),
        'group removed after last member session ended (no ghost group)');

    log('phase21 scenario done');
}

// Verify Phase 2.2: per-session member list with device names and self marker.
async function phase22() {
    const alice = await new Client('alice-desktop', 'admin', ADMIN_PW, 'device-alice').auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup('Member Test')).data.GroupId;

    const bob = await new Client('bob-laptop', 'bob', BOB_PW, 'device-bob').auth();
    await bob.openSocket();
    await bob.joinGroup(groupId);
    await sleep(500);

    // Second membership of the same user: same user, different device.
    const alice2 = await new Client('alice-phone', 'admin', ADMIN_PW, 'device-alice-2').auth();
    await alice2.openSocket();
    await alice2.joinGroup(groupId);
    await sleep(500);

    const alicesView = (await alice.listGroups()).data.find(g => g.GroupId === groupId);
    assert(alicesView.Members.length === 3, `3 member sessions (got ${alicesView.Members?.length})`);
    assert(alicesView.Members.filter(m => m.UserName === 'admin').length === 2,
        'two separate admin memberships visible');
    const self = alicesView.Members.find(m => m.IsSelf);
    assert(!!self && self.DeviceName === 'test-device',
        `IsSelf marks this session's device (got ${JSON.stringify(self)})`);
    assert(alicesView.Members.some(m => m.UserName === 'bob' && m.DeviceName === 'test-device'),
        'bob@device listed');

    const bobsView = (await bob.listGroups()).data.find(g => g.GroupId === groupId);
    const bobSelf = bobsView.Members.find(m => m.IsSelf);
    assert(!!bobSelf && bobSelf.UserName === 'bob', 'bob sees himself marked IsSelf');

    log('phase22 scenario done');
}

// Verify Phase 2.5: the Waiting state names the buffering member.
async function phase25() {
    const movieId = await getMovieId();
    const alice = await new Client('alice', 'admin', ADMIN_PW, 'device-a25').auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup('Wait Test')).data.GroupId;

    const bob = await new Client('bob', 'bob', BOB_PW, 'device-b25').auth();
    await bob.openSocket();
    await bob.joinGroup(groupId);
    await sleep(500);

    assert((await alice.setNewQueue([movieId])).status === 204, 'alice sets the group queue');
    await sleep(300);

    // The play queue update carries the playlist item id.
    const bobQueue = bob.groupUpdates.find(u => u.Type === 'PlayQueue');
    const playlistItemId = bobQueue.Data.Playlist[bobQueue.Data.PlayingItemIndex].PlaylistItemId;
    assert(!!playlistItemId, 'got playlist item id from PlayQueue update');

    // Alice is ready; the group then waits on bob only.
    await alice.ready(playlistItemId, 0);
    await sleep(200);

    // Bob buffers: everyone must learn who is holding up the group.
    await bob.buffer(playlistItemId, 0);
    const waitUpdate = await alice.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'StateUpdate' && m.Data.Data.State === 'Waiting',
        10000, 'Waiting StateUpdate');
    const waitingFor = waitUpdate.Data.Data.WaitingFor || [];
    assert(waitingFor.some(label => label.startsWith('bob@')),
        `StateUpdate names the buffering member (got ${JSON.stringify(waitingFor)})`);

    // Bob catches up: everyone resumes.
    await bob.ready(playlistItemId, 0);
    const unpause = await alice.wait(
        m => m.MessageType === 'SyncPlayCommand' && m.Data.Command === 'Unpause',
        10000, 'Unpause after all ready');
    assert(!!unpause, 'group resumes when everyone is ready');

    log('phase25 scenario done');
}

// Verify Phase 2.6: heartbeats arrive on the SyncPlay channel.
async function phase26() {
    const alice = await new Client('alice', 'admin', ADMIN_PW, 'device-a26').auth();
    await alice.openSocket();
    await alice.createGroup('Heartbeat Test');

    const heartbeat = await alice.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'Heartbeat',
        45000, 'Heartbeat');
    assert(!!heartbeat, 'received a heartbeat within ~30s of joining');
    console.log(`heartbeat data: ${heartbeat.Data.Data}`);

    // No heartbeat storm: server interval is 30s.
    await sleep(3000);
    const count = alice.groupUpdates.filter(u => u.Type === 'Heartbeat').length;
    assert(count === 1, `exactly one heartbeat so far (got ${count})`);

    log('phase26 scenario done');
}

// Cloudflare edge idle test: sit in a group with no playback for 200s and
// count SyncPlay heartbeats. Cloudflare drops proxied websockets after
// ~100s without traffic; the 30s heartbeat must keep the socket alive the
// whole time (no drops, no missed beats).
async function cfidle() {
    const alice = await new Client('alice', 'admin', ADMIN_PW, 'device-cfidle').auth();
    await alice.openSocket();
    await alice.createGroup('CF Idle Test');

    const countBeats = () => alice.groupUpdates.filter(u => u.Type === 'Heartbeat').length;
    const before = countBeats();
    const started = Date.now();
    while (Date.now() - started < 200_000) {
        await sleep(10_000);
        log(`cfidle t=${Math.round((Date.now() - started) / 1000)}s heartbeats=${countBeats() - before}`);
    }
    const beats = countBeats() - before;
    assert(beats >= 4, `heartbeats kept the edge-proxied socket alive over 200s idle (got ${beats})`);
    log(`cfidle scenario done: ${beats} heartbeats over 200s idle through the edge`);
}

// Phase 2.6 behind a proxy: a heartbeat must arrive through the tunnel, and
// after the tunnel is killed and restarted the client (with reconnect logic
// like the web client's) must receive another heartbeat. The harness client's
// websocket reconnects on close; membership is restored via REST (IsMember),
// which is the same path the web client's staleness watchdog uses.
async function phase26drop() {
    const alice = await new Client('alice', 'admin', ADMIN_PW, 'device-drop26').auth();
    await alice.openSocket();
    await alice.createGroup('Drop Test');

    const first = await alice.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'Heartbeat',
        45000, 'first heartbeat through the tunnel');
    assert(!!first, 'received a heartbeat through the proxy');

    // The proxy is killed by the caller right after this log line. The
    // session ends server-side when the socket dies, which also removes the
    // membership; recovering means reopening the socket and rejoining the
    // group via REST, exactly what the web client's staleness watchdog does.
    log('DROPPING NOW: kill/restart the proxy');
    const groupId = alice.groupInfo?.GroupId ?? ((await alice.listGroups()).data).find(g => g.GroupName === 'Drop Test')?.GroupId;
    const started = Date.now();
    let reconnected = false;
    let rejoined = false;
    let second = null;
    while (!second && Date.now() - started < 120000) {
        if (!reconnected) {
            try {
                await alice.openSocket();
                reconnected = true;
                log('socket re-opened after the drop');
            } catch { await sleep(2000); continue; }
        }
        if (!rejoined) {
            try {
                const groups = (await alice.listGroups()).data;
                const own = groups.find(g => g.GroupName === 'Drop Test');
                if (own && !own.IsMember) {
                    await alice.joinGroup(own.GroupId);
                    log('membership restored via rejoin');
                } else {
                    log('membership still present');
                }
                rejoined = true;
            } catch { await sleep(2000); continue; }
        }
        second = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), 10000);
            const w = { match: (m) => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'Heartbeat', resolve: (m) => { clearTimeout(timer); resolve(m); } };
            alice._waiters.push(w);
            setTimeout(() => { const i = alice._waiters.indexOf(w); if (i !== -1) alice._waiters.splice(i, 1); }, 10000);
        });
    }
    assert(!!second, 'received a heartbeat again after the tunnel came back');
    log('phase26drop scenario done');
}

// Verify the restore-quiet server branch: a refreshed member rejoins without
// pausing or otherwise disturbing the rest of the group.
async function phase21quiet() {
    const movieId = await getMovieId();

    const alice = await new Client('alice-tab1', 'admin', ADMIN_PW, 'device-alice').auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup('Quiet Test')).data.GroupId;

    const bob = await new Client('bob', 'bob', BOB_PW, 'device-bob-q').auth();
    await bob.openSocket();
    await bob.joinGroup(groupId);
    await sleep(300);

    // Get the group into the Playing state.
    assert((await alice.setNewQueue([movieId])).status === 204, 'queue set');
    await sleep(300);
    const bobQueue = bob.groupUpdates.find(u => u.Type === 'PlayQueue');
    const playlistItemId = bobQueue.Data.Playlist[bobQueue.Data.PlayingItemIndex].PlaylistItemId;
    await alice.ready(playlistItemId, 0);
    await bob.ready(playlistItemId, 0);
    const started = await alice.wait(m => m.MessageType === 'SyncPlayCommand' && m.Data.Command === 'Unpause', 10000, 'group Unpause');
    assert(!!started, 'group is playing');

    // Snapshot bob's message count, then simulate alice's page refresh.
    const bobMessagesBefore = bob.messages.length;
    const aliceTab2 = new Client('alice-tab2', 'admin', ADMIN_PW, 'device-alice');
    await aliceTab2.auth();
    await aliceTab2.openSocket();
    await sleep(2000);
    alice.ws.terminate();
    await sleep(1000);

    assert((await aliceTab2.joinGroup(groupId)).status === 204, 'restore join succeeds');

    const aliceJoined = await aliceTab2.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'GroupJoined', 10000, 'restored GroupJoined');
    assert(!!aliceJoined, 'restored client receives GroupJoined');
    const aliceQueue = await aliceTab2.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'PlayQueue', 10000, 'restored PlayQueue');
    assert(!!aliceQueue, 'restored client receives the current play queue');

    // Give any stray broadcasts time to arrive, then check bob was not disturbed.
    await sleep(3000);
    const bobNewMessages = bob.messages.slice(bobMessagesBefore);
    const disturbing = bobNewMessages.filter(m =>
        (m.MessageType === 'SyncPlayCommand' && m.Data.Command === 'Pause') ||
        (m.MessageType === 'SyncPlayGroupUpdate' && ['PlayQueue', 'UserJoined', 'StateUpdate'].includes(m.Data.Type)));
    assert(disturbing.length === 0,
        `bob received nothing disturbing on restore (got ${JSON.stringify(disturbing.map(m => m.MessageType))})`);

    // The restored client re-syncs itself via the ready handshake.
    const alicePlaylistItem = aliceQueue.Data.Data.Playlist[aliceQueue.Data.Data.PlayingItemIndex].PlaylistItemId;
    await aliceTab2.ready(alicePlaylistItem, 0);
    const resync = await aliceTab2.wait(
        m => m.MessageType === 'SyncPlayCommand' && m.Data.Command === 'Unpause', 10000, 'per-session Unpause re-sync');
    assert(!!resync, 'restored client is re-synced with a per-session command');

    const bobAfter = bob.messages.length;
    await sleep(2000);
    assert(bob.messages.length === bobAfter, 'bob still undisturbed after re-sync');

    log('phase21quiet scenario done');
}

async function main() {
    const scenario = process.argv[2] || 'phase21';
    await ({ phase21, phase22, phase21quiet, phase25, phase26, phase26drop, cfidle })[scenario]();
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(e => { console.error(e); process.exit(1); });
