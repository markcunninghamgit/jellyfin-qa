// Upstream issue jellyfin#18362: "Renaming a person in the metadata
// editor renames the global person item" (W4-4, wave 4).
//
// Two editor flows touch person names; 13.0 handles them differently:
//
// A) MOVIE editor rename (payload: People[{Id: old, Name: new}] on the
//    movie) - does NOT reproduce: the server relinks the movie's credit
//    to a (new) person under the new name and leaves the global person
//    item untouched, so other movies referencing the old person keep
//    seeing it. The 12.4 report (global rename + stale map rows) no
//    longer reproduces on 13.0 -> green regression guard.
//
// B) PERSON's own editor rename (POST /Items/{personId} with a new Name)
//    - REPRODUCES: the person BaseItem is renamed but the Peoples/
//    PeopleBaseItemMap credit rows keep the old name. Every person
//    lookup is name-keyed: the movie's cast list drops the person
//    (DtoService.AttachPeople keys its dictionary by the renamed
//    item's new name and looks it up with the credit's old name),
//    /Persons finds the person under NEITHER name (the MustHaveItem
//    join needs BaseItems.Name == credit Name), and PersonIds queries
//    resolve 0 items. The person is hidden from every item referencing
//    it - the exact split-brain of the issue.
//
// REPRODUCED on the 13.0 line (jellyfin-dev13 @ :8097, container
// 94cecde9f32b, probed 2026-12-08): probe evidence in the triage doc.
//
// GREEN pins: the scan/cast machinery works (crafted movie resolves,
// actor added to two movies resolves to ONE person id, both movies
// list it, PersonIds finds both), the movie-editor rename (A) is
// consistent, and cleanup restores everything.
// RED pins [ISSUE #18362] FLIPPED GREEN 2026-12-08 on the dev13 image
// built from server my-build@57e92643ff (fix 147b7fb164 merged): all 3
// pins green - the movie's cast lists the person after the person
// rename, /Persons finds the person under its new name, PersonIds
// still resolves the referencing movies. Verified green x2 consecutive.
//
// Fix: branch issue-18362-person-rename @ 147b7fb164 - the person rename
// carries the credit rows over (PeopleRepository.UpdatePeopleName),
// and GetPerson/GetPersonId fall back to a name lookup because the
// renamed person item keeps its original path-derived id.
//
// Self-cleaning: start-of-run sweep + finally-block folder removal +
// rescan; orphaned invisible person items may linger in the DB (they
// are unreachable from any query), which is standing 13.0 behavior for
// person removal. testvideo is only ever READ (cp source).
//
// Usage: node features/library/api/person-rename-test.mjs [port|url]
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
const FOLDER = `personqa-${RUN}`;
const ACTOR = `Zz Actor ${RUN}`;
const MOVIE_RENAMED = `Zz Cast Renamed ${RUN}`;
const PERSON_RENAMED = `Zz Person Renamed ${RUN}`;

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: `personqa-a-${RUN}`, body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: `personqa-a-${RUN}` };

// ------------------------------------------------ start-of-run sweep
for (const entry of fs.readdirSync(MEDIA)) {
    if (entry.startsWith('personqa-')) {
        fs.rmSync(path.join(MEDIA, entry), { recursive: true, force: true });
        log(`swept leftover folder "${entry}"`);
    }
}
const findMine = (sfx) => api(`/Items?IncludeItemTypes=Movie&Recursive=true&SearchTerm=${FOLDER}${sfx}&Fields=Path`, admin)
    .then(r => (r.data?.Items || []).find(x => (x.Path || '').includes(`${FOLDER}${sfx}`)) || null);

// craft two movies
for (const sfx of ['a', 'b']) {
    fs.mkdirSync(path.join(MEDIA, `${FOLDER}${sfx}`), { recursive: true });
    fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(MEDIA, `${FOLDER}${sfx}`, 'movieqa.mkv'));
}
await api('/Library/Refresh', { method: 'POST', ...admin });
let ma = null, mb = null;
for (let i = 0; i < 30 && (!ma || !mb); i++) {
    await sleep(2000);
    ma = ma || await findMine('a');
    mb = mb || await findMine('b');
}
assert(!!ma && !!mb, `scan picks up both crafted movies (a: ${!!ma}, b: ${!!mb})`);

try {
    // ------------------------------------------ add the actor to both movies
    const edit = async (id, people) => {
        const dto = (await api(`/Items/${id}`, admin)).data;
        const r = await api(`/Items/${id}`, { method: 'POST', ...admin, body: { ...dto, People: people } });
        assert(r.status === 204, `cast edit accepted (got ${r.status})`);
    };
    await edit(ma.Id, [{ Name: ACTOR, Type: 'Actor', Role: 'a' }]);
    await edit(mb.Id, [{ Name: ACTOR, Type: 'Actor', Role: 'b' }]);
    await sleep(1000);

    const pa = (await api(`/Items/${ma.Id}`, admin)).data.People || [];
    const pb = (await api(`/Items/${mb.Id}`, admin)).data.People || [];
    assert(pa.length === 1 && pa[0].Name === ACTOR, `movie A lists the actor (got ${JSON.stringify(pa)})`);
    assert(pb.length === 1 && pb[0].Name === ACTOR, `movie B lists the actor (got ${JSON.stringify(pb)})`);
    const pid = pa[0].Id;
    assert(!!pid && pb[0].Id === pid, `both movies resolve the actor to ONE person item id (${pid})`);

    const refs = () => api(`/Items?PersonIds=${pid}&Recursive=true`, admin).then(r => r.data?.Items || []);
    assert((await refs()).length === 2, `PersonIds finds both movies before any rename`);

    // ------------------- scenario A: MOVIE-editor rename (old Id + new Name)
    await edit(ma.Id, [{ Id: pid, Name: MOVIE_RENAMED, Type: 'Actor', Role: 'a' }]);
    await sleep(1000);
    const paA = (await api(`/Items/${ma.Id}`, admin)).data.People || [];
    const pbA = (await api(`/Items/${mb.Id}`, admin)).data.People || [];
    const personA = await api(`/Items/${pid}`, admin);
    assert(personA.status === 200 && personA.data.Name === ACTOR,
        `[REGRESSION #18362] movie-editor rename does NOT rename the global person (got "${personA.data?.Name}", want "${ACTOR}" - the 12.4 global-rename regression must not come back)`);
    assert(paA.length === 1 && paA[0].Name === MOVIE_RENAMED,
        `[REGRESSION #18362] movie A's cast shows the renamed name after the movie-editor rename (got ${JSON.stringify(paA)})`);
    assert(pbA.length === 1 && pbA[0].Name === ACTOR && pbA[0].Id === pid,
        `[REGRESSION #18362] movie B is untouched by movie A's cast rename (got ${JSON.stringify(pbA)})`);
    const newPid = paA[0].Id;
    assert((await refs()).some(i => i.Id === mb.Id) && (await api(`/Items?PersonIds=${newPid}&Recursive=true`, admin)).data?.Items?.some(i => i.Id === ma.Id),
        `[REGRESSION #18362] each movie resolves through ITS OWN person after the movie-editor rename (old-id refs: ${JSON.stringify((await refs()).map(i => i.Name))})`);

    // ------------------- scenario B: PERSON's own editor rename
    const personDto = (await api(`/Items/${pid}`, admin)).data;
    const pr = await api(`/Items/${pid}`, { method: 'POST', ...admin, body: { ...personDto, Name: PERSON_RENAMED } });
    assert(pr.status === 204, `person editor rename accepted (got ${pr.status})`);
    await sleep(1500);

    const personAfter = await api(`/Items/${pid}`, admin);
    assert(personAfter.status === 200 && personAfter.data.Name === PERSON_RENAMED,
        `the person item itself is renamed (got "${personAfter.data?.Name}")`);

    const pbB = (await api(`/Items/${mb.Id}`, admin)).data.People || [];
    assert(pbB.length === 1 && pbB[0].Name === PERSON_RENAMED,
        `[ISSUE #18362] movie B's cast still lists the person under its NEW name after the person rename (got ${JSON.stringify(pbB)} - the credit rows keep the old name and the name-keyed lookup drops the person entirely; flips GREEN when the fix image ships)`);

    const sNew = await api(`/Persons?SearchTerm=${encodeURIComponent(PERSON_RENAMED)}`, admin);
    assert((sNew.data?.Items || []).some(p => p.Id === pid),
        `[ISSUE #18362] /Persons finds the person under its NEW name after the person rename (got ${JSON.stringify((sNew.data?.Items || []).map(p => p.Name))} - neither the old nor the new name matches anything; flips GREEN when the fix image ships)`);

    const refsB = await refs();
    assert(refsB.some(i => i.Id === mb.Id),
        `[ISSUE #18362] PersonIds still resolves the movies referencing the person after the person rename (got ${JSON.stringify(refsB.map(i => i.Name))}; flips GREEN when the fix image ships)`);
} finally {
    // ---------------------------------------------------------- cleanup
    for (const sfx of ['a', 'b']) {
        fs.rmSync(path.join(MEDIA, `${FOLDER}${sfx}`), { recursive: true, force: true });
    }
    await api('/Library/Refresh', { method: 'POST', ...admin });
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) { await sleep(2000); left = (await findMine('a') || await findMine('b')) ? 1 : 0; }
    log(left === 0 ? 'cleanup: crafted movies gone after rescan' : 'cleanup WARNING: items still listed after rescan');
}

log(`done. ${process.exitCode ? 'FAILURES above (expected: the [ISSUE #18362] pins are red until the fix image ships).' : 'All pins green.'}`);
