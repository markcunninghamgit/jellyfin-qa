// Upstream issue jellyfin#17352: "SyncPlay group membership persists after
// everyone closes their session".
//
// The report (v12.4-era triage): a user who closes their browser / session
// stays listed in the SyncPlay group forever; the group is never emptied or
// removed, and re-login shows the stale membership resurrected.
//
// VERDICT on the my-build 13.0 line (jellyfin-dev13 @ :8097, includes the
// P1-P8 SyncPlay stack): DOES NOT REPRODUCE — scenario (b), fixed by a
// combination of upstream-old code and OUR OWN idle-sweep work:
//   - Clean websocket close (browser tab closed): the last session
//     controller detaching ends the session (SessionManager.CloseIfNeeded-
//     Async, upstream PR #7781) -> SessionEnded -> SyncPlayManager.OnSession-
//     Ended leaves the group immediately. Upstream-old (e4691d45f5).
//   - Abrupt socket death (no close frame; RST from a crashed client):
//     same path, member drops within seconds.
//   - Explicit logout (POST /Sessions/Logout): session ends -> member drops
//     immediately. Upstream-old.
//   - Admin-forced removal (DELETE /Devices?id=, 13.0's way to kill another
//     session): logs out every session of the device -> member drops
//     immediately. Upstream-old.
//   - SILENT members (REST-only join, never a socket, never a logout - or a
//     client that dies without any FIN reaching the server): the server
//     never sees a disconnect, so upstream stock keeps the membership - and
//     the group - alive forever. THAT is the live remainder of #17352, and
//     it is fixed by OUR P-stack idle-member sweep (grace 180 s + sweep
//     every 60 s on the balanced preset, see idle-sweep-test.mjs).
//   - Once the last member is gone the group is REMOVED entirely
//     (IsGroupEmpty -> _groups.Remove; upstream-old), and a re-login (fresh
//     session id) never resurrects the stale group or membership.
//
// All pins are GREEN regression guards. A red [REGRESSION #17352] pin means
// session-end cleanup or the idle sweep regressed and the upstream bug is
// back on our image. Upstream (without our sweep) still has the silent-
// member half of the bug.
//
// Scenarios (arg 1):
//   close   - clean websocket close drops the member at once
//   logout  - POST /Sessions/Logout drops the member at once + no
//             resurrection on re-login
//   abrupt  - socket terminate (no close frame) drops the member at once
//   forced  - admin DELETE /Devices drops the member at once
//   empty   - explicit Leave of the last member removes the group entirely
//   drain   - SLOW (~grace + 2 * sweep + margin): two silent REST-only
//             members, no logout, no socket - the idle sweep must empty the
//             group AND remove it; no resurrection afterwards
//   fast    - close + logout + abrupt + forced + empty (default, ~1 min)
//   all     - fast + drain (~7 min on the balanced preset)
//
// Usage: node session-cleanup-test.mjs [scenario] [port|url]
// Drain timing honors TEST_GRACE_SECONDS (180) / TEST_SWEEP_SECONDS (60) or
// the server's JELLYFIN_SYNCPLAY_* env if you pass matching values.

import { Client } from '../lib/client.mjs';
import { api, setBase, log, sleep, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const SCENARIO = process.argv[2] || 'fast';
if (process.argv[3]) {
    setBase(/^https?:\/\//.test(process.argv[3]) ? process.argv[3] : `http://localhost:${process.argv[3]}`);
} else {
    setBase('http://localhost:8097');
}
const GRACE = parseInt(process.env.TEST_GRACE_SECONDS || '180', 10);
const SWEEP = parseInt(process.env.TEST_SWEEP_SECONDS || '60', 10);
const TAG = 'cleanup-17352';
const GROUP_PREFIX = 'Cleanup17352';

// ---------------------------------------------------------------- helpers ---

// Poll until cond() holds or timeout; returns the last value of cond().
async function pollUntil(cond, timeoutMs, intervalMs, label) {
    const t0 = Date.now();
    for (;;) {
        const v = await cond();
        if (v) return v;
        if (Date.now() - t0 > timeoutMs) {
            log(`timeout waiting for: ${label}`);
            return v;
        }
        await sleep(intervalMs);
    }
}

// Fresh admin session used as a non-member observer of the group listings.
async function observer(name) {
    return new Client(name, 'admin', ADMIN_PW, `${TAG}-obs-${name}`).auth();
}

const findGroup = async (client, groupId) =>
    ((await client.listGroups()).data || []).find(x => x.GroupId === groupId);

const memberNames = (g) => (g?.Members || []).map(m => m.UserName);

// ---------------------------------------------------------------- close -----

async function closeScenario() {
    log('--- close: a clean websocket close (closed browser tab) drops the member at once');
    const alice = await new Client('alice', 'admin', ADMIN_PW, `${TAG}-close-a`).auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup(`${GROUP_PREFIX} close`)).data.GroupId;
    assert(true, `group created (${groupId.slice(0, 8)})`);

    const bob = await new Client('bob', 'bob', BOB_PW, `${TAG}-close-b`).auth();
    await bob.openSocket();
    assert((await bob.joinGroup(groupId)).status === 204, 'bob joins with a websocket');
    let g = await findGroup(alice, groupId);
    assert(g && memberNames(g).length === 2, `both members listed ([${memberNames(g).join(',')}])`);

    const userLeft = alice.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'UserLeft',
        15_000, 'UserLeft update');

    await bob.closeSocket();
    const gone = await pollUntil(async () => {
        g = await findGroup(alice, groupId);
        return g && memberNames(g).length === 1;
    }, 15_000, 1000, 'bob leaves after socket close');
    assert(gone, `[REGRESSION #17352] clean socket close drops bob from the group ([${memberNames(g).join(',')}])`);
    const upd = await userLeft;
    assert(!!upd, '[REGRESSION #17352] group broadcast UserLeft on the socket close');

    const sessions = await api('/Sessions', { token: alice.token, deviceId: `${TAG}-close-a` });
    assert(!(sessions.data || []).some(s => s.DeviceId === `${TAG}-close-b`),
        '[REGRESSION #17352] bob\'s session ended with the socket (not listed in /Sessions)');

    assert((await alice.leaveGroup()).status === 204, 'cleanup: alice leaves');
    assert(await pollUntil(async () => !(await findGroup(alice, groupId)), 10_000, 1000, 'group removal'),
        'cleanup: empty group removed');
    await alice.closeSocket();
}

// ---------------------------------------------------------------- logout ----

async function logoutScenario() {
    log('--- logout: POST /Sessions/Logout drops the member at once; re-login does not resurrect');
    const alice = await new Client('alice', 'admin', ADMIN_PW, `${TAG}-logout-a`).auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup(`${GROUP_PREFIX} logout`)).data.GroupId;

    // REST-only member: the logout (not a socket close) is the only trigger.
    const bob = await new Client('bob', 'bob', BOB_PW, `${TAG}-logout-b`).auth();
    assert((await bob.joinGroup(groupId)).status === 204, 'bob joins over REST');
    let g = await findGroup(alice, groupId);
    assert(g && memberNames(g).length === 2, `both members listed ([${memberNames(g).join(',')}])`);

    const userLeft = alice.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'UserLeft',
        15_000, 'UserLeft update');

    const lo = await api('/Sessions/Logout', { method: 'POST', token: bob.token, deviceId: `${TAG}-logout-b` });
    assert(lo.status === 204, `bob /Sessions/Logout accepted (${lo.status})`);

    const gone = await pollUntil(async () => {
        g = await findGroup(alice, groupId);
        return g && memberNames(g).length === 1;
    }, 15_000, 1000, 'bob leaves after logout');
    assert(gone, `[REGRESSION #17352] logout drops bob from the group ([${memberNames(g).join(',')}])`);
    assert(await userLeft, '[REGRESSION #17352] group broadcast UserLeft on the logout');

    // Re-login: a fresh session must NOT inherit the stale membership.
    const bob2 = await new Client('bob-relogin', 'bob', BOB_PW, `${TAG}-logout-b2`).auth();
    g = await findGroup(bob2, groupId);
    assert(!!g, 're-login still sees the (still-alive) group');
    assert(g.IsMember === false, `[REGRESSION #17352] re-login IsMember=false (got ${g.IsMember})`);
    assert(!memberNames(g).some(n => n === 'bob'),
        `[REGRESSION #17352] re-login does not resurrect bob's membership ([${memberNames(g).join(',')}])`);

    assert((await alice.leaveGroup()).status === 204, 'cleanup: alice leaves');
    await alice.closeSocket();
}

// ---------------------------------------------------------------- abrupt ----

async function abruptScenario() {
    log('--- abrupt: a socket terminated without a close frame (crashed client) drops the member at once');
    const alice = await new Client('alice', 'admin', ADMIN_PW, `${TAG}-abrupt-a`).auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup(`${GROUP_PREFIX} abrupt`)).data.GroupId;

    const bob = await new Client('bob', 'bob', BOB_PW, `${TAG}-abrupt-b`).auth();
    await bob.openSocket();
    assert((await bob.joinGroup(groupId)).status === 204, 'bob joins with a websocket');
    let g = await findGroup(alice, groupId);
    assert(g && memberNames(g).length === 2, `both members listed ([${memberNames(g).join(',')}])`);

    bob.killSocket();
    const gone = await pollUntil(async () => {
        g = await findGroup(alice, groupId);
        return g && memberNames(g).length === 1;
    }, 15_000, 1000, 'bob leaves after abrupt kill');
    assert(gone, `[REGRESSION #17352] abrupt socket death drops bob from the group ([${memberNames(g).join(',')}])`);

    assert((await alice.leaveGroup()).status === 204, 'cleanup: alice leaves');
    await alice.closeSocket();
}

// ---------------------------------------------------------------- forced ----

async function forcedScenario() {
    log('--- forced: admin DELETE /Devices (13.0 session kill) drops the member at once');
    const alice = await new Client('alice', 'admin', ADMIN_PW, `${TAG}-forced-a`).auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup(`${GROUP_PREFIX} forced`)).data.GroupId;

    const bob = await new Client('bob', 'bob', BOB_PW, `${TAG}-forced-b`).auth();
    assert((await bob.joinGroup(groupId)).status === 204, 'bob joins over REST');
    let g = await findGroup(alice, groupId);
    assert(g && memberNames(g).length === 2, `both members listed ([${memberNames(g).join(',')}])`);

    const del = await api(`/Devices?id=${TAG}-forced-b`, { method: 'DELETE', token: alice.token, deviceId: `${TAG}-forced-a` });
    assert(del.status === 204, `admin DELETE /Devices accepted (${del.status})`);

    const gone = await pollUntil(async () => {
        g = await findGroup(alice, groupId);
        return g && memberNames(g).length === 1;
    }, 15_000, 1000, 'bob leaves after device removal');
    assert(gone, `[REGRESSION #17352] forced session removal drops bob from the group ([${memberNames(g).join(',')}])`);

    assert((await alice.leaveGroup()).status === 204, 'cleanup: alice leaves');
    await alice.closeSocket();
}

// ---------------------------------------------------------------- empty -----

async function emptyScenario() {
    log('--- empty: once the last member leaves, the group is removed entirely');
    const alice = await new Client('alice', 'admin', ADMIN_PW, `${TAG}-empty-a`).auth();
    await alice.openSocket();
    const groupId = (await alice.createGroup(`${GROUP_PREFIX} empty`)).data.GroupId;

    const bob = await new Client('bob', 'bob', BOB_PW, `${TAG}-empty-b`).auth();
    assert((await bob.joinGroup(groupId)).status === 204, 'bob joins');
    let g = await findGroup(alice, groupId);
    assert(g && memberNames(g).length === 2, `both members listed ([${memberNames(g).join(',')}])`);

    assert((await bob.leaveGroup()).status === 204, 'bob leaves the group');
    g = await findGroup(alice, groupId);
    assert(g && memberNames(g).length === 1 && g.IsMember === true,
        `[REGRESSION #17352] bob's leave drops him but keeps the group alive ([${memberNames(g).join(',')}])`);

    assert((await alice.leaveGroup()).status === 204, 'alice (last member) leaves');

    const obs = await observer('empty');
    const goneEverywhere = await pollUntil(async () =>
        !(await findGroup(alice, groupId)) && !(await findGroup(obs, groupId)),
        10_000, 1000, 'group removal for everyone');
    assert(goneEverywhere, '[REGRESSION #17352] empty group removed - gone from every listing');

    const rex = await new Client('rex', 'bob', BOB_PW, `${TAG}-empty-rex`).auth();
    assert(!((await rex.listGroups()).data || []).some(x => x.GroupId === groupId),
        '[REGRESSION #17352] a fresh login does not resurrect the removed group');
    await alice.closeSocket();
}

// ---------------------------------------------------------------- drain -----

async function drainScenario() {
    log(`--- drain (SLOW): two SILENT REST-only members, no logout, no socket - the idle sweep must empty AND remove the group (grace ${GRACE}s, sweep ${SWEEP}s)`);
    // REST-only members: never attach a websocket, never log out - the
    // server never sees a disconnect. This is the exact state upstream stock
    // keeps alive forever (the live remainder of #17352).
    const alice = await new Client('alice', 'admin', ADMIN_PW, `${TAG}-drain-a`).auth();
    const groupId = (await alice.createGroup(`${GROUP_PREFIX} drain`)).data.GroupId;
    const bob = await new Client('bob', 'bob', BOB_PW, `${TAG}-drain-b`).auth();
    assert((await bob.joinGroup(groupId)).status === 204, 'bob joins over REST');
    const obs = await observer('drain');

    let g = await findGroup(obs, groupId);
    assert(!!g && memberNames(g).length === 2,
        `both silent members listed at t=0 ([${memberNames(g || {}).join(',')}])`);

    // Before the grace period elapses nothing may be swept.
    const preWaitMs = Math.max(15_000, (GRACE - 30) * 1000);
    log(`waiting ${preWaitMs / 1000}s (must NOT be swept before grace ${GRACE}s)...`);
    await sleep(preWaitMs);
    g = await findGroup(obs, groupId);
    assert(!!g && memberNames(g).length === 2,
        `[REGRESSION #17352] silent members NOT swept before the grace period ([${memberNames(g || {}).join(',')}])`);

    // After the grace: both members swept, and the group REMOVED (empty).
    // Worst case removal is grace + up to two sweep intervals after join.
    const deadlineMs = (GRACE + 2 * SWEEP + 60) * 1000;
    log(`polling up to ${deadlineMs / 1000}s for the sweep to drain the group...`);
    const t0 = Date.now();
    let drainedAt = null;
    while (Date.now() - t0 < deadlineMs) {
        g = await findGroup(obs, groupId);
        if (!g) { drainedAt = Math.round((Date.now() - t0) / 1000); break; }
        await sleep(20_000);
    }
    assert(drainedAt !== null,
        `[REGRESSION #17352] idle sweep removes BOTH silent members and the group (drained ${drainedAt}s into the post-grace poll)`);
    if (drainedAt !== null) log(`group drained ${drainedAt}s into the post-grace poll`);

    // No resurrection for a fresh session.
    const rex = await new Client('rex', 'bob', BOB_PW, `${TAG}-drain-rex`).auth();
    assert(!((await rex.listGroups()).data || []).some(x => x.GroupId === groupId),
        '[REGRESSION #17352] the swept group does not resurrect on re-login');
}

// ---------------------------------------------------------------- main ------

const fast = [closeScenario, logoutScenario, abruptScenario, forcedScenario, emptyScenario];
switch (SCENARIO) {
    case 'close': await closeScenario(); break;
    case 'logout': await logoutScenario(); break;
    case 'abrupt': await abruptScenario(); break;
    case 'forced': await forcedScenario(); break;
    case 'empty': await emptyScenario(); break;
    case 'drain': await drainScenario(); break;
    case 'all': {
        for (const s of fast) await s();
        await drainScenario();
        break;
    }
    default: {
        for (const s of fast) await s();
        break;
    }
}

log(`done (${SCENARIO}). ${process.exitCode ? 'FAILURES above.' : 'All pins green.'}`);
