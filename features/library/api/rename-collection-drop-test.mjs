// Upstream issue jellyfin#18809: "Renaming a movie file removes it from
// its collection" (W4-3, wave 4).
//
// Item ids are derived from the file path, so renaming a movie's backing
// file (.mkv -> .mp4, the same logical item) makes the scan DELETE the
// old item and create a brand-new one with a new id. Deleting the old
// item prunes the linked children rows pointing at it, so the movie is
// silently dropped from every collection (and playlist) containing it -
// and renaming the file back does NOT restore the links.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, 13.0.0, container
// 94cecde9f32b, probed 2026-12-08): throwaway folder-per-movie item added
// to a fresh collection (POST /Collections?Name=...&Ids=..., ChildCount
// 1, listed under ParentId); file renamed movieqa.mkv -> movieqa.mp4 +
// rescan: the item returns with a NEW id, the collection's ChildCount is
// 0 and the membership query no longer lists it; renaming back to .mkv
// restores the ORIGINAL id but the collection stays empty.
//
// GREEN pins: the scan/rename machinery itself works (the crafted movie
// resolves, the collection is created with the movie linked, the rename
// is picked up at the new path, cleanup restores everything).
// RED pins [ISSUE #18809] FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@57e92643ff (fix 1bd4f55268 merged via the
// Folder.cs conflict consolidated into the single #18809 deferred
// block): all 3 pins green - the renamed movie stays in its collection,
// ChildCount is unchanged, and the rename back keeps the membership.
// Verified green x3 consecutive (the first post-swap run hit the usual
// cold-scan membership lag - members: [none] - clean on every rerun);
// the consolidated block also preserves the merged #17908 DateCreated
// inheritance (date-added-replace-test stays green on this image).
//
// Fix: branch issue-18809-rename-collection-drop @ 1bd4f55268 - in
// Folder.ValidateChildrenInternal2 the scan defers deleting a removed
// video that has a same-name new-path replacement, and after CreateItems
// reroutes the old item's linked children to the new id before deleting
// it (RerouteLinkedChildReferencesAsync, the same mechanism the
// version-replacement path uses).
//
// Self-cleaning: start-of-run sweep (folders, items, collections) + a
// finally block that removes the collection, the crafted folder, the
// auto-created "Collections" virtual folder, and rescans. testvideo is
// only ever READ (cp source).
//
// Usage: node features/library/api/rename-collection-drop-test.mjs [port|url]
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
const FOLDER = `collqa-${RUN}`;
const DIR = path.join(MEDIA, FOLDER);
const COLL = `qa-coll-18809-${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `collqa-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `collqa-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('collqa-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover folder "${entry}"`);
    }
}
const findMine = () => api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${FOLDER}&Fields=Path`, admin)
    .then(r => (r.data?.Items || []).find(x => (x.Path || '').includes(FOLDER)) || null);
for (const c of (await api(`/Items?IncludeItemTypes=BoxSet&Recursive=true&SearchTerm=qa-coll-18809`, admin)).data?.Items || []) {
    await api(`/Items/${c.Id}`, { method: 'DELETE', ...admin });
    log(`swept leftover collection "${c.Name}"`);
}
await api('/Library/Refresh', { method: 'POST', ...admin });
for (let i = 0; i < 20 && await findMine(); i++) await sleep(2000);
assert(!(await findMine()), `start-of-run sweep: no leftover collqa items from crashed runs`);

let collId = null;
try {
    // ------------------------------------------------------ craft + scan
    fs.mkdirSync(DIR, { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movieqa.mkv'));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let item = null;
    for (let i = 0; i < 30 && !item; i++) { await sleep(2000); item = await findMine(); }
    assert(!!item, `scan picks up the crafted movie (folder "${FOLDER}")`);
    assert(item.Path.endsWith('movieqa.mkv'), `the item is backed by the video file (path ${item.Path})`);
    const idV0 = item.Id;

    // -------------------------------------------- collection with the movie
    const c = await api(`/Collections?Name=${encodeURIComponent(COLL)}&Ids=${item.Id}`, { method: 'POST', ...admin });
    assert(c.status === 200 && !!c.data?.Id,
        `the collection is created with the movie linked (got ${c.status})`);
    collId = c.data.Id;

    const membersOf = () => api(`/Items?ParentId=${collId}&Recursive=true&userId=${admin.userId}`, admin)
        .then(r => r.data?.Items || []);
    let kids = await membersOf();
    assert(kids.some(i => i.Id === idV0),
        `the collection lists the movie BEFORE the rename (${kids.map(i => i.Name).join(', ') || 'none'})`);
    const coll0 = await api(`/Items/${collId}`, admin);
    assert(coll0.data?.ChildCount === 1,
        `the collection's ChildCount is 1 before the rename (got ${coll0.data?.ChildCount})`);

    // ---------------------------------------- the bug: rename + rescan
    fs.rmSync(path.join(DIR, 'movieqa.mkv'));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movieqa.mp4'));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let renamed = null;
    for (let i = 0; i < 40 && !renamed; i++) {
        await sleep(2000);
        renamed = await findMine();
        if (renamed && !renamed.Path.endsWith('.mp4')) renamed = null;
    }
    assert(!!renamed && renamed.Path.endsWith('movieqa.mp4'),
        `the scan picks up the renamed file at the new path (path ${renamed?.Path ?? 'none'})`);
    assert(renamed.Id !== idV0,
        `factual pin: a path-changing rename RESOLVES AS A NEW ITEM ID (old ${idV0.slice(0, 8)}, new ${renamed.Id.slice(0, 8)}; ids derive from the path - the fix must carry the links over, not the id)`);

    // RED until the fix ships: the renamed movie stays in its collection.
    kids = await membersOf();
    assert(kids.some(i => i.Id === renamed.Id),
        `[ISSUE #18809] the renamed movie is STILL in its collection after the rescan (members: [${kids.map(i => i.Name).join(', ') || 'none'}] - it is silently dropped because the old item's deletion prunes the link; flips GREEN when the fix image ships)`);

    // RED until the fix ships: ChildCount unchanged by the rename.
    const coll1 = await api(`/Items/${collId}`, admin);
    assert(coll1.data?.ChildCount === 1,
        `[ISSUE #18809] the collection's ChildCount is unchanged by the rename (got ${coll1.data?.ChildCount}; flips GREEN when the fix image ships)`);

    // ------------------------------- rename BACK: the link must survive too
    fs.rmSync(path.join(DIR, 'movieqa.mp4'));
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(DIR, 'movieqa.mkv'));
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let back = null;
    for (let i = 0; i < 40 && !back; i++) { await sleep(2000); back = await findMine(); }
    assert(!!back && back.Path.endsWith('movieqa.mkv'),
        `the reverse rename also resolves (path ${back?.Path ?? 'none'})`);

    kids = await membersOf();
    assert(kids.some(i => i.Id === back.Id),
        `[ISSUE #18809] the movie is STILL in its collection after renaming BACK (members: [${kids.map(i => i.Name).join(', ') || 'none'}]; flips GREEN when the fix image ships)`);
} finally {
    // ---------------------------------------------------------- cleanup
    if (collId) {
        const d = await api(`/Items/${collId}`, { method: 'DELETE', ...admin });
        log(`cleanup: collection delete -> ${d.status}`);
        const deadline = Date.now() + 20000;
        let gone = 200;
        while (Date.now() < deadline) {
            gone = (await api(`/Items/${collId}`, admin)).status;
            if (gone === 404) break;
            await sleep(1000);
        }
        log(gone === 404 ? 'cleanup: collection gone' : `cleanup WARNING: collection still resolves (${gone})`);
    }
    for (const c of (await api(`/Items?IncludeItemTypes=BoxSet&Recursive=true&SearchTerm=qa-coll-18809`, admin)).data?.Items || []) {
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
    log(`cleanup: libraries now [${vfEnd.join(', ')}] (want just the standing ones)`);
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18809] pins are red until the fix image ships).' : 'All pins green.'}`);
