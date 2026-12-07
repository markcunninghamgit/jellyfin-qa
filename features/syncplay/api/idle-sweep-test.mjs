// Idle-sweep timing spec (P3): a group member whose session has NO live
// connection - never attached a websocket, joined over REST and then went
// silent - must be removed from the group after the grace period, and NOT
// before. The ghost-membership fix: without the sweep such a member (and
// its group) lingered forever.
//
// Timing on the default image: grace 180 s (JELLYFIN_SYNCPLAY_IDLE_GRACE_
// SECONDS unset -> balanced preset), sweep every 60 s, so the member is
// swept between t=180 s and t=240 s.
//
// Usage: node idle-sweep-test.mjs [graceSeconds [sweepIntervalSeconds]]
//   (defaults 180/60; pass the server's configured values if overridden)

import { Client } from '../lib/client.mjs';
import { log, sleep, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const GRACE = parseInt(process.argv[2] || '180', 10);
const SWEEP = parseInt(process.argv[3] || '60', 10);

// Alice (websocket member) keeps the group alive and reports membership.
const alice = await new Client('alice', 'admin', ADMIN_PW, 'device-sweep-alice').auth();
await alice.openSocket();
const createRes = await alice.createGroup('Sweep Test');
assert(createRes.status === 200, `create group (got ${createRes.status})`);
const groupId = createRes.data.GroupId;

// Bob joins over REST ONLY - no websocket, then goes completely silent.
const bob = await new Client('bob', 'bob', BOB_PW, 'device-sweep-bob').auth();
const joinRes = await bob.joinGroup(groupId);
assert(joinRes.status === 204, `bob joins over REST (got ${joinRes.status})`);

async function bobIsMember() {
    const list = (await alice.listGroups()).data;
    const g = list.find(x => x.GroupId === groupId);
    if (!g) return { groupGone: true, member: false };
    // Participants lists USER NAMES; session ids live in Members[].SessionId.
    return {
        groupGone: false,
        member: (g.Members || []).some(m => m.SessionId === bob.sessionId),
        participants: (g.Participants || []).length
    };
}

let s = await bobIsMember();
assert(!s.groupGone, 'group exists');
assert(s.member, `bob is a member right after joining (${s.participants} participants)`);

// Before the grace period, the sweep must NOT have removed bob.
const preWaitMs = Math.max(15_000, (GRACE - 30) * 1000);
log(`waiting ${preWaitMs / 1000}s (grace ${GRACE}s must not elapse)...`);
await sleep(preWaitMs);
s = await bobIsMember();
assert(!s.groupGone, 'group intact before grace');
assert(s.member, `bob still a member before the grace period (${s.participants} participants)`);

// After the grace period, bob must be swept. The sweep ticks on its own
// schedule and a session that never had a controller only enters the
// idle-tracking on the first tick after it joined, so worst-case removal
// is grace + up to two sweep intervals - poll to the deadline instead of
// sampling once.
const deadlineMs = (GRACE + 2 * SWEEP + 30) * 1000;
log(`polling up to ${deadlineMs / 1000}s for the sweep...`);
const t0 = Date.now();
let sweptAt = null;
while (Date.now() - t0 < deadlineMs) {
    s = await bobIsMember();
    if (!s.member) { sweptAt = Math.round((Date.now() - t0) / 1000); break; }
    await sleep(20_000);
}
assert(sweptAt !== null, `silent REST-only member swept within ${GRACE + 2 * SWEEP + 30}s of grace`);
if (sweptAt !== null) log(`bob swept ${sweptAt}s into the post-grace poll`);
s = await bobIsMember();
assert(!s.groupGone, 'group still exists (alice keeps it alive)');

const aliceList = (await alice.listGroups()).data;
const g = aliceList.find(x => x.GroupId === groupId);
assert(g?.IsMember === true, 'alice still a member of the group');

await alice.closeSocket();
log(`PASS: idle-sweep timing holds (grace ${GRACE}s, sweep ${SWEEP}s)`);
