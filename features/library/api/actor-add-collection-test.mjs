// Upstream issue jellyfin#18539: "Adding movies to a collection from an
// actor page adds the actor" (W4-6, wave 4).
//
// Two layers, pinned together:
// 1. WEB ROOT CAUSE: supportsAddingToCollection (jellyfin-web
//    itemHelper.js) did not list Person in invalidTypes, so an actor's
//    detail page offered "Add to Collection" for the PERSON item and
//    the context menu sent the person id to
//    POST /Collections/{id}/Items?ids=<personId>.
// 2. SERVER CONTRACT: the server accepted the person id (204) and
//    linked the Person into the collection's LinkedChildren, where it
//    shows in ChildCount but NEVER in the children listing - a hidden
//    zombie member (probed: ChildCount 1 -> 2, children still list
//    only the movie).
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, container
// bbc02ebd3739, probed 2026-12-08): adding the person id returns 204
// and bumps the collection's ChildCount to 2 while the children
// query keeps listing only the movie.
//
// This API spec pins the SERVER contract (the web menu behavior needs
// a browser): the person id is IGNORED - 204, ChildCount unchanged,
// no person member - while movie ids still work, and a mixed payload
// adds only the media items.
//
// GREEN pins: the crafted movie scans, the actor credit creates a
// person item, the collection is created, adding the MOVIE works
// (204, listed, ChildCount 1), and cleanup restores everything.
// RED pins [ISSUE #18539] FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@134178cdfb + web my-build@5130575b20 (fixes
// 48bb9a7e30 server guard + c34370131b web root cause merged): adding
// the PERSON id leaves ChildCount unchanged (person ignored with a
// warning), and a MIXED [movie, person] payload adds only the movie.
// Verified green x2 consecutive (the first post-swap run hit a
// scan-setup failure that was a container-mount mixup on the swap, not
// a server regression - clean on the corrected container).
//
// Fixes: server branch issue-18539-collection-person-guard @
// 48bb9a7e30 (CollectionManager.AddToCollectionAsync skips Person ids
// with a warning); web branch issue-18539-actor-addcollection @
// c34370131b (itemHelper invalidTypes += 'Person', root cause).
//
// Self-cleaning: start-of-run sweep (folders, collections) + a
// finally block. testvideo is only ever READ (cp source).
//
// Usage: node features/library/api/actor-add-collection-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, setBase, log, assert, sleep, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const FOLDER = `actorqa-${RUN}`;
const DIR = path.join(MEDIA, FOLDER);
const ACTOR = `Zz Actor ${RUN}`;
const COLL = `qa-actorcoll-${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `actorqa-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `actorqa-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('actorqa-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover folder "${entry}"`);
    }
}
for (const c of (await api(`/Items?IncludeItemTypes=BoxSet&Recursive=true&SearchTerm=qa-actorcoll`, admin)).data?.Items || []) {
    await api(`/Items/${c.Id}`, { method: 'DELETE', ...admin });
    log(`swept leftover collection "${c.Name}"`);
}
const findMine = () => api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${FOLDER}&Fields=Path`, admin)
    .then(r => (r.data?.Items || []).find(x => (x.Path || '').includes(FOLDER)) || null);
await api('/Library/Refresh', { method: 'POST', ...admin });
for (let i = 0; i < 20 && await findMine(); i++) await sleep(2000);
assert(!(await findMine()), `start-of-run sweep: no leftover actorqa items from crashed runs`);

let collId = null;
try {
    // --------------------------------------------- craft movie with actor
    fs.mkdirSync(DIR, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movieqa.mkv'));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let item = null;
    for (let i = 0; i < 30 && !item; i++) { await sleep(2000); item = await findMine(); }
    assert(!!item, `scan picks up the crafted movie (folder "${FOLDER}")`);

    const dto = (await api(`/Items/${item.Id}`, admin)).data;
    const upd = await api(`/Items/${item.Id}`, {
        method: 'POST', ...admin,
        body: { ...dto, People: [{ Name: ACTOR, Type: 'Actor', Role: 'x' }] }
    });
    assert(upd.status === 204, `actor credit added to the movie (got ${upd.status})`);
    await sleep(1000);
    const people = (await api(`/Items/${item.Id}`, admin)).data.People || [];
    const pid = people?.[0]?.Id;
    assert(!!pid && people[0].Name === ACTOR,
        `the actor credit resolves to a person item (id ${pid})`);

    // ------------------------------------------------------ the collection
    const c = await api(`/Collections?Name=${encodeURIComponent(COLL)}`, { method: 'POST', ...admin });
    assert(c.status === 200 && !!c.data?.Id, `the collection is created (got ${c.status})`);
    collId = c.data.Id;

    const childCount = async () => (await api(`/Items/${collId}`, admin)).data?.ChildCount;
    const childNames = async () => ((await api(`/Items?ParentId=${collId}&Recursive=true&userId=${admin.userId}`, admin)).data?.Items || []).map(i => `${i.Name} (${i.Type})`);

    // control: adding the MOVIE works
    const addMovie = await api(`/Collections/${collId}/Items?ids=${item.Id}`, { method: 'POST', ...admin });
    assert(addMovie.status === 204, `adding the MOVIE returns 204 (got ${addMovie.status})`);
    await sleep(500);
    assert((await childCount()) === 1, `the movie is the collection's only member (ChildCount ${await childCount()})`);
    assert((await childNames()).length === 1, `the children listing shows the movie ([${(await childNames()).join(', ')}])`);

    // ------------------------------ the bug: adding the PERSON to the
    // collection (exactly the actor-page payload)
    const addPerson = await api(`/Collections/${collId}/Items?ids=${pid}`, { method: 'POST', ...admin });
    await sleep(500);

    // RED until the fix ships: the person does NOT become a member.
    assert((await childCount()) === 1,
        `[ISSUE #18539] adding the PERSON id leaves the collection's ChildCount unchanged (got ${await childCount()} - the person lands in LinkedChildren as a hidden member; flips GREEN when the fix image ships)`);

    // RED until the fix ships: a mixed payload adds only the media item.
    const mixed = await api(`/Collections/${collId}/Items?ids=${item.Id},${pid}`, { method: 'POST', ...admin });
    assert(mixed.status === 204, `a mixed [movie, person] payload is accepted (got ${mixed.status})`);
    await sleep(500);
    assert((await childCount()) === 1 && !((await childNames()).some(n => n.includes(ACTOR))),
        `[ISSUE #18539] a mixed [movie, person] payload adds ONLY the movie (ChildCount ${await childCount()}, children [${(await childNames()).join(', ')}]; flips GREEN when the fix image ships)`);
} finally {
    // ---------------------------------------------------------- cleanup
    if (collId) {
        const d = await api(`/Items/${collId}`, { method: 'DELETE', ...admin });
        log(`cleanup: collection delete -> ${d.status}`);
    }
    for (const c of (await api(`/Items?IncludeItemTypes=BoxSet&Recursive=true&SearchTerm=qa-actorcoll`, admin)).data?.Items || []) {
        await api(`/Items/${c.Id}`, { method: 'DELETE', ...admin });
        log(`cleanup: removed leftover collection "${c.Name}"`);
    }
    fs.rmSync(DIR, { recursive: true, force: true });
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) { await sleep(2000); left = await findMine() ? 1 : 0; }
    log(left === 0 ? 'cleanup: crafted movie gone after rescan' : 'cleanup WARNING: item still listed after rescan');

    if ((await api('/Library/VirtualFolders', admin)).data?.some(v => v.Name === 'Collections')) {
        const rvf = await api('/Library/VirtualFolders?name=Collections&refreshLibrary=true', { method: 'DELETE', ...admin });
        log(`cleanup: removed auto-created "Collections" virtual folder -> ${rvf.status}`);
    }
    const vfEnd = (await api('/Library/VirtualFolders', admin)).data?.map(v => v.Name) || [];
    log(`cleanup: libraries now [${vfEnd.join(', ')}]`);
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18539] pins are red until the fix image ships).' : 'All pins green.'}`);
