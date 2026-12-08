// SyncPlay group-visibility/permissions spec.
//
// Verifies private groups (invite-only) and the invite flow against a
// server with the group-permissions feature (jellyfin-mybuild:perms):
//
//   1. create private group (admin)          -> 200, Visibility/Owner fields
//   2. bob: hidden from List, Get -> 404, Join -> 403 (+ GroupAccessDenied ws)
//   3. admin invites bob                      -> bob sees group (IsInvited),
//      gets an InviteReceived ws update
//   4. non-invited carol still blocked (hidden, 403)
//   5. bob accepts                            -> joins, invite consumed
//   6. revoke: invite -> visible, revoke -> hidden again, repeat revoke 404
//   7. decline: invite -> visible, decline -> hidden again, repeat 404
//   8. non-owner non-admin cannot invite (403); admin override can
//   9. public groups unaffected (no Visibility field = old payload shape)
//  10. SOLO: owner's second device joins their own private group, no invite
//
// Usage: node permissions-test.mjs [port|baseURL]
//        BASE=http://host:8097 node permissions-test.mjs
//
// Users: admin/adminadmin, bob/bobbob, carol/carolcarol (created by the
// spec if missing). Point at the perms container (default :8097), NOT the
// shared :8096 server.

import { Client } from '../lib/client.mjs';
import { api, setBase, log, sleep, assert, ADMIN_PW, BOB_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const CAROL_PW = process.env.TEST_CAROL_PW || 'carolcarol';

let ADMIN_TOKEN = null;
let ADMIN_ID = null;

async function adminCall(path, method = 'GET', body) {
    return api(path, { method, token: ADMIN_TOKEN, deviceId: 'perms-admin', body });
}

// Ensure user `name` exists (created via admin); returns the user id.
async function ensureUser(name, password) {
    const users = (await adminCall('/Users')).data;
    const existing = (users || []).find(u => u.Name === name);
    if (existing) return existing.Id;
    const res = await adminCall('/Users/New', 'POST', { Name: name, Password: password });
    assert(res.status === 200, `created user ${name} (${res.status})`);
    const created = ((await adminCall('/Users')).data || []).find(u => u.Name === name);
    return created.Id;
}

async function main() {
    // ---------------------------------------------------------------- setup
    const auth = await api('/Users/AuthenticateByName', {
        method: 'POST', deviceId: 'perms-admin',
        body: { Username: 'admin', Pw: ADMIN_PW }
    });
    assert(auth.status === 200, `admin authenticated (${auth.status})`);
    ADMIN_TOKEN = auth.data.AccessToken;
    ADMIN_ID = auth.data.User.Id;

    const bobId = await ensureUser('bob', BOB_PW);
    const carolId = await ensureUser('carol', CAROL_PW);

    const alice = await new Client('alice', 'admin', ADMIN_PW, 'perms-alice').auth();
    await alice.openSocket();
    const bob = await new Client('bob', 'bob', BOB_PW, 'perms-bob').auth();
    await bob.openSocket();
    const carol = await new Client('carol', 'carol', CAROL_PW, 'perms-carol').auth();
    await carol.openSocket();

    // ------------------------------------------- 1. create a private group
    const createRes = await alice.call('/SyncPlay/New', 'POST', { GroupName: 'Private Movie Night', Visibility: 'Private' });
    assert(createRes.status === 200, `create private group returns 200 (got ${createRes.status})`);
    const groupId = createRes.data.GroupId;
    assert(createRes.data.Visibility === 'Private', `New response Visibility='Private' (got ${createRes.data.Visibility})`);
    assert(createRes.data.OwnerUserName === 'admin', `New response OwnerUserName='admin' (got ${createRes.data.OwnerUserName})`);
    assert(createRes.data.OwnerUserId === ADMIN_ID, 'New response OwnerUserId is the creating user');
    assert(createRes.data.IsMember === true, 'creator IsMember=true');
    log(`private group: ${groupId}`);

    // ----------------------------------- 2. bob cannot see or join (yet)
    let list = (await bob.listGroups()).data;
    assert(!list.find(g => g.GroupId === groupId), 'private group hidden from bob\'s list');
    const getRes = await bob.call(`/SyncPlay/${groupId}`);
    assert(getRes.status === 404, `Get on hidden private group returns 404 (got ${getRes.status})`);

    const accessDeniedPromise = bob.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'GroupAccessDenied', 10000, 'GroupAccessDenied');
    const joinRes = await bob.joinGroup(groupId);
    assert(joinRes.status === 403, `bob join without invite returns 403 (got ${joinRes.status})`);
    const denied = await accessDeniedPromise;
    assert(denied.Data.GroupId === groupId, 'bob received GroupAccessDenied ws update');
    assert(!((await bob.listGroups()).data).find(g => g.GroupId === groupId), 'bob still not a member');

    // ------------------------------------- 3. admin invites bob; bob sees
    const inviteBobRes = await alice.call('/SyncPlay/Invite', 'POST', { GroupId: groupId, UserId: bobId });
    assert(inviteBobRes.status === 204, `admin invites bob (got ${inviteBobRes.status})`);

    const inviteReceived = await bob.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'InviteReceived', 10000, 'InviteReceived');
    assert(inviteReceived.Data.Data.GroupId === groupId, 'bob received InviteReceived ws update for the right group');
    assert(inviteReceived.Data.Data.GroupName === 'Private Movie Night', 'InviteReceived carries the group name');

    list = (await bob.listGroups()).data;
    const bobsView = list.find(g => g.GroupId === groupId);
    assert(!!bobsView, 'invited bob now sees the private group');
    assert(bobsView.IsInvited === true, `bob's view has IsInvited=true (got ${bobsView.IsInvited})`);
    assert(bobsView.IsMember === false, `bob's view has IsMember=false (got ${bobsView.IsMember})`);
    assert(bobsView.Visibility === 'Private', 'bob\'s view carries Visibility=Private');
    const bobGetRes = await bob.call(`/SyncPlay/${groupId}`);
    assert(bobGetRes.status === 200, `Get by invited bob returns 200 (got ${bobGetRes.status})`);

    // -------------------------------- 4. non-invited carol still blocked
    list = (await carol.listGroups()).data;
    assert(!list.find(g => g.GroupId === groupId), 'private group hidden from non-invited carol');
    const carolJoinRes = await carol.joinGroup(groupId);
    assert(carolJoinRes.status === 403, `carol join returns 403 (got ${carolJoinRes.status})`);

    // -------------------------------------------- 5. bob accepts the invite
    const groupJoinedPromise = bob.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'GroupJoined', 10000, 'GroupJoined on accept');
    const acceptRes = await bob.call('/SyncPlay/AcceptInvite', 'POST', { GroupId: groupId });
    assert(acceptRes.status === 204, `bob accepts invite (got ${acceptRes.status})`);
    const joined = await groupJoinedPromise;
    assert(joined.Data.Data.GroupId === groupId, 'bob got GroupJoined after accepting');
    list = (await bob.listGroups()).data;
    assert(list.find(g => g.GroupId === groupId)?.IsMember === true, 'bob is a member after accepting');
    assert(list.find(g => g.GroupId === groupId)?.IsInvited === false, 'invite consumed on accept');
    const acceptAgain = await bob.call('/SyncPlay/AcceptInvite', 'POST', { GroupId: groupId });
    assert(acceptAgain.status === 404, `second accept with no pending invite returns 404 (got ${acceptAgain.status})`);

    // ------------------------------------------------- 6. revoke an invite
    const inviteCarolRes = await alice.call('/SyncPlay/Invite', 'POST', { GroupId: groupId, UserId: carolId });
    assert(inviteCarolRes.status === 204, `admin invites carol (got ${inviteCarolRes.status})`);
    assert(((await carol.listGroups()).data).find(g => g.GroupId === groupId)?.IsInvited === true,
        'carol sees the group while invited');
    const revokeRes = await alice.call('/SyncPlay/RevokeInvite', 'POST', { GroupId: groupId, UserId: carolId });
    assert(revokeRes.status === 204, `admin revokes carol's invite (got ${revokeRes.status})`);
    assert(!((await carol.listGroups()).data).find(g => g.GroupId === groupId), 'carol hidden again after revoke');
    assert((await carol.joinGroup(groupId)).status === 403, 'carol join blocked after revoke');
    const revokeAgain = await alice.call('/SyncPlay/RevokeInvite', 'POST', { GroupId: groupId, UserId: carolId });
    assert(revokeAgain.status === 404, `revoke with no pending invite returns 404 (got ${revokeAgain.status})`);

    // ------------------------------------------------ 7. decline an invite
    await alice.call('/SyncPlay/Invite', 'POST', { GroupId: groupId, UserId: carolId });
    const declineRes = await carol.call('/SyncPlay/DeclineInvite', 'POST', { GroupId: groupId });
    assert(declineRes.status === 204, `carol declines invite (got ${declineRes.status})`);
    assert(!((await carol.listGroups()).data).find(g => g.GroupId === groupId), 'carol hidden after declining');
    assert((await carol.joinGroup(groupId)).status === 403, 'carol join blocked after declining');
    const declineAgain = await carol.call('/SyncPlay/DeclineInvite', 'POST', { GroupId: groupId });
    assert(declineAgain.status === 404, `second decline returns 404 (got ${declineAgain.status})`);

    // ------------------------------ 8. invite permissions: owner/admin only
    const bobInvites = await bob.call('/SyncPlay/Invite', 'POST', { GroupId: groupId, UserId: carolId });
    assert(bobInvites.status === 403, `non-owner non-admin invite returns 403 (got ${bobInvites.status})`);
    assert(!((await carol.listGroups()).data).find(g => g.GroupId === groupId), 'no invite leaked from the 403');

    // bob creates his own private group; admin overrides to invite carol.
    const bobCreate = await bob.call('/SyncPlay/New', 'POST', { GroupName: 'Bob\'s Private', Visibility: 'Private' });
    assert(bobCreate.status === 200, `bob creates a private group (got ${bobCreate.status})`);
    const bobGroupId = bobCreate.data.GroupId;
    assert(bobCreate.data.OwnerUserName === 'bob', 'bob is the owner of his group');
    const bobInvitesOwn = await bob.call('/SyncPlay/Invite', 'POST', { GroupId: bobGroupId, UserId: carolId });
    assert(bobInvitesOwn.status === 204, `owner bob invites to his own group (got ${bobInvitesOwn.status})`);
    await bob.call('/SyncPlay/RevokeInvite', 'POST', { GroupId: bobGroupId, UserId: carolId });
    const adminOverride = await alice.call('/SyncPlay/Invite', 'POST', { GroupId: bobGroupId, UserId: carolId });
    assert(adminOverride.status === 204, `admin can invite into another user's private group (got ${adminOverride.status})`);

    // --------------------------------------- 9. public groups unaffected
    // Old payload shape: no Visibility field at all.
    const publicCreate = await alice.call('/SyncPlay/New', 'POST', { GroupName: 'Open Movie Night' });
    assert(publicCreate.status === 200, `create group without Visibility (got ${publicCreate.status})`);
    const publicId = publicCreate.data.GroupId;
    assert(publicCreate.data.Visibility === 'Public', `default Visibility='Public' (got ${publicCreate.data.Visibility})`);
    list = (await bob.listGroups()).data;
    assert(!!list.find(g => g.GroupId === publicId), 'public group visible to bob as before');
    assert((await bob.joinGroup(publicId)).status === 204, 'bob joins the public group with 204 as before');
    const ghost = await bob.wait(
        m => m.MessageType === 'SyncPlayGroupUpdate' && m.Data.Type === 'GroupJoined' && m.Data.Data.GroupId === publicId,
        10000, 'GroupJoined on public join');
    assert(!!ghost, 'public join still delivers GroupJoined ws update');

    // --------------------------------------------- 10. SOLO: owner's devices
    // bob (non-admin) re-creates a private group and his second device joins
    // it without any invite: the single-user multi-device flow is unchanged.
    const soloCreate = await bob.call('/SyncPlay/New', 'POST', { GroupName: 'Solo', Visibility: 'Private' });
    assert(soloCreate.status === 200, 'bob creates a solo private group');
    const soloId = soloCreate.data.GroupId;
    const bobPhone = await new Client('bob-phone', 'bob', BOB_PW, 'perms-bob-phone').auth();
    await bobPhone.openSocket();
    const soloJoin = await bobPhone.joinGroup(soloId);
    assert(soloJoin.status === 204, `owner's second device joins private group without invite (got ${soloJoin.status})`);
    const soloList = (await bobPhone.listGroups()).data.find(g => g.GroupId === soloId);
    assert(soloList?.IsMember === true, 'second device is a member of the solo private group');
    // Carol still cannot see or join it (bob is not an admin, no invite).
    assert(!((await carol.listGroups()).data).find(g => g.GroupId === soloId), 'solo private group hidden from others');
    assert((await carol.joinGroup(soloId)).status === 403, 'solo private group not joinable by others');
    // And refresh-restore still works: bob's phone re-joins (restore path).
    assert((await bobPhone.joinGroup(soloId)).status === 204, 'restore re-join on private group still works');

    // ----------------------------------------------- invite endpoint errors
    const inviteGhostGroup = await alice.call('/SyncPlay/Invite', 'POST', { GroupId: crypto.randomUUID(), UserId: bobId });
    assert(inviteGhostGroup.status === 404, `invite to a nonexistent group returns 404 (got ${inviteGhostGroup.status})`);
    const inviteGhostUser = await alice.call('/SyncPlay/Invite', 'POST', { GroupId: soloId, UserId: crypto.randomUUID() });
    assert(inviteGhostUser.status === 404, `invite of a nonexistent user returns 404 (got ${inviteGhostUser.status})`);
    const declineGhost = await bob.call('/SyncPlay/DeclineInvite', 'POST', { GroupId: crypto.randomUUID() });
    assert(declineGhost.status === 404, `decline for a nonexistent group returns 404 (got ${declineGhost.status})`);

    // ------------------------------------------------------- teardown check
    // Leave everywhere; the private groups must vanish (invites die with them).
    await alice.leaveGroup();
    await bob.leaveGroup();
    await bobPhone.leaveGroup();
    await sleep(1500);
    list = (await carol.listGroups()).data;
    assert(!list.find(g => [groupId, bobGroupId, publicId, soloId].includes(g.GroupId)),
        'groups removed after all members left');

    log('permissions scenario done');
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(e => { console.error(e); process.exit(1); });
