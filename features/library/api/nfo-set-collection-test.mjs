// Upstream issue jellyfin#12722: "Movies are no longer automatically added
// to collection based on <set> in .nfo" (W5-10, wave 5) - TRIAGED AS NO CODE
// DEFECT on the 13.0 line (probed server 13.0.0, container as noted at run
// time, 2026-12-08).
//
// The <set><name>X</name></set> NFO mechanism WORKS on 13.0, but it is
// OPT-IN per library: MovieNfoParser reads <set> into Movie.CollectionName,
// and CollectionPostScanTask (an ILibraryPostScanTask) groups movies by
// CollectionName into BoxSets - but only for libraries whose
// LibraryOptions.AutomaticallyAddToCollection is true (the option defaults
// to FALSE in LibraryOptions). The 2024 report (22 comments) predates /
// tracks the introduction of that opt-in gate; with the option enabled the
// reporter's expected behavior is fully present.
//
// Probe evidence (13.0): two movies with <set><name>Probe Set Collection>
// NFOs in a library created with AutomaticallyAddToCollection=true ->
// after the scan a BoxSet "Probe Set Collection" exists containing BOTH
// movies. With the option left at its default (false) no BoxSet is created.
//
// All pins are GREEN on the current image:
//   [REGRESSION #12722] the option-enabled auto-collection works: a BoxSet
//     named from <set> exists and contains both movies.
//   Documentation pin: with the option OFF (the default) no BoxSet is
//     created for that library's movies - the opt-in gate itself.
//   Control: both movies scan in and read their NFO titles.
//
// Self-cleaning: start-of-run sweep removes leftover qa-nfoset-* libraries
// and "NfoSet *" BoxSets; the finally block removes the libraries, the
// auto-created BoxSet and the files. testvideo is only ever READ (cp
// source). The standing fixture libraries are never modified.
//
// Usage: node features/library/api/nfo-set-collection-test.mjs [port|url]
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
const CACHE = path.join(REPO, 'jellyfin-data13', 'cache'); // container /cache
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media (Movies - never touched)
const RUN = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const LIB_ON = `qa-nfoset-on-${RUN}`;
const LIB_OFF = `qa-nfoset-off-${RUN}`;
const SET_ON = 'NfoSet On Collection';
const SET_OFF = 'NfoSet Off Collection';

const nfo = (title, setName) => `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>${title}</title>
  <plot>probe plot for ${title}</plot>
  <year>2015</year>
  <set><name>${setName}</name></set>
</movie>
`;

// ---------------------------------------------------------------- sweep old
const admin = (await api('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'admin', Pw: ADMIN_PW } })).data.AccessToken;
for (const v of (await api('/Library/VirtualFolders', { token: admin })).data || []) {
    if (String(v.Name || '').startsWith('qa-nfoset-')) {
        await api(`/Library/VirtualFolders?name=${encodeURIComponent(v.Name)}&refreshLibrary=false`, { method: 'DELETE', token: admin });
    }
}
for (const s of ((await api('/Items?IncludeItemTypes=BoxSet&Recursive=true', { token: admin })).data?.Items || [])) {
    if (String(s.Name || '').startsWith('NfoSet ')) {
        await api(`/Items/${s.Id}`, { method: 'DELETE', token: admin });
    }
}
for (const d of [LIB_ON, LIB_OFF]) {
    fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
}

// boxSets: all BoxSets whose name starts with NfoSet, with children
const nfoSetBoxes = async () => {
    const sets = (await api('/Items?IncludeItemTypes=BoxSet&Recursive=true&Fields=ChildCount', { token: admin })).data?.Items || [];
    const mine = sets.filter(s => String(s.Name || '').startsWith('NfoSet '));
    const out = [];
    for (const s of mine) {
        const kids = (await api(`/Items?ParentId=${s.Id}&Recursive=true&Fields=Path`, { token: admin })).data?.Items || [];
        out.push({ Name: s.Name, Kids: kids.map(k => ({ Name: k.Name, Path: k.Path })) });
    }
    return out;
};

const moviesIn = async (lib) => {
    for (let t = 0; t < 30; t++) {
        const res = await api(`/Items?IncludeItemTypes=Movie&Recursive=true&Fields=Path&SearchTerm=${encodeURIComponent('Set Movie')}`, { token: admin });
        const mine = (res.data?.Items || []).filter(m => (m.Path || '').includes(`/${lib}/`));
        if (mine.length >= 2) return mine;
        await sleep(2000);
    }
    return [];
};

const makeLib = async (name, withOption) => {
    const dir = path.join(CACHE, name);
    const setName = withOption ? SET_ON : SET_OFF;
    for (const t of ['Alpha', 'Beta']) {
        fs.mkdirSync(path.join(dir, `Set Movie ${t} (2015)`), { recursive: true });
        fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), path.join(dir, `Set Movie ${t} (2015)`, `Set Movie ${t}.mp4`));
        fs.writeFileSync(path.join(dir, `Set Movie ${t} (2015)`, `Set Movie ${t}.nfo`), nfo(`Set Movie ${t}`, setName));
    }
    const r = await api(`/Library/VirtualFolders?name=${encodeURIComponent(name)}&collectionType=movies&paths=${encodeURIComponent(`/cache/${name}`)}&refreshLibrary=true`, {
        method: 'POST', token: admin,
        body: { LibraryOptions: { EnableRealtimeMonitor: false, AutomaticallyAddToCollection: withOption } }
    });
    return r.status === 204;
};

try {
    assert(await makeLib(LIB_ON, true), `library "${LIB_ON}" created (AutomaticallyAddToCollection ON)`);
    assert(await makeLib(LIB_OFF, false), `library "${LIB_OFF}" created (option left at its default, OFF)`);

    // wait for both libraries' movies
    const onMovies = await moviesIn(LIB_ON);
    assert(onMovies.length >= 2, `the option-ON library's movies scan in (got ${onMovies.length})`);
    assert(onMovies.every(m => /^Set Movie (Alpha|Beta)$/.test(m.Name)),
        `control: the movies read their NFO titles (${JSON.stringify(onMovies.map(m => m.Name))})`);
    const offMovies = await moviesIn(LIB_OFF);
    assert(offMovies.length >= 2, `the option-OFF library's movies scan in (got ${offMovies.length})`);

    // wait for the post-scan collection task
    let boxes = [];
    for (let t = 0; t < 30; t++) {
        boxes = await nfoSetBoxes();
        const onBox = boxes.find(b => b.Name === SET_ON);
        if (onBox && onBox.Kids.length >= 2) break;
        await sleep(4000);
    }

    // ------------- row 1: the option-enabled mechanism works (the guard)
    const onBox = boxes.find(b => b.Name === SET_ON);
    assert(!!onBox, `[REGRESSION #12722] with AutomaticallyAddToCollection ON, the <set> NFO auto-creates the collection "${SET_ON}"`);
    if (onBox) {
        const kidNames = onBox.Kids.map(k => k.Name).sort();
        assert(kidNames.length >= 2 && kidNames.includes('Set Movie Alpha') && kidNames.includes('Set Movie Beta'),
            `[REGRESSION #12722] the auto-created collection contains BOTH <set> movies (got ${JSON.stringify(kidNames)})`);
        assert(onBox.Kids.every(k => (k.Path || '').includes(`/${LIB_ON}/`)),
            `[REGRESSION #12722] the collection only pulls movies from option-enabled libraries`);
    }

    // ------------- row 2: the opt-in gate (documented default behavior)
    const offBox = boxes.find(b => b.Name === SET_OFF);
    assert(!offBox,
        `documented behavior: with the option at its DEFAULT (off), no auto-collection is created for "${SET_OFF}" (the opt-in gate of #12722)`);
} finally {
    // ------------------------------------------------------------- cleanup
    try {
        for (const n of [LIB_ON, LIB_OFF]) {
            await api(`/Library/VirtualFolders?name=${encodeURIComponent(n)}&refreshLibrary=false`, { method: 'DELETE', token: admin });
        }
        for (const s of ((await api('/Items?IncludeItemTypes=BoxSet&Recursive=true', { token: admin })).data?.Items || [])) {
            if (String(s.Name || '').startsWith('NfoSet ')) {
                await api(`/Items/${s.Id}`, { method: 'DELETE', token: admin });
            }
        }
        // creating the first BoxSet auto-creates a "Collections" virtual
        // folder (server behavior); remove it when it is empty so the
        // standing library list is left as found.
        const vfsNow = (await api('/Library/VirtualFolders', { token: admin })).data || [];
        const coll = vfsNow.find(v => v.Name === 'Collections' && v.CollectionType === 'boxsets');
        if (coll) {
            const inside = (await api(`/Items?ParentId=${coll.ItemId}&Recursive=true`, { token: admin })).data?.Items || [];
            if (inside.length === 0) {
                await api(`/Library/VirtualFolders?name=${encodeURIComponent('Collections')}&refreshLibrary=false`, { method: 'DELETE', token: admin });
                log('cleanup: removed the empty auto-created "Collections" folder');
            }
        }
    } catch (e) {
        log('cleanup error:', e.message);
    }
    for (const d of [LIB_ON, LIB_OFF]) {
        fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
    }
    const vfs = (await api('/Library/VirtualFolders', { token: admin })).data || [];
    assert(vfs.some(v => v.Name === 'Movies'), 'cleanup: the standing Movies library is untouched');
    const leftovers = (await api('/Items?IncludeItemTypes=BoxSet&Recursive=true', { token: admin })).data?.Items || [];
    assert(!leftovers.some(s => String(s.Name || '').startsWith('NfoSet ')), 'cleanup: no NfoSet BoxSets remain');
    log(`cleanup: libraries now [${vfs.map(v => v.Name).join(', ')}]`);
    log('done. All pins GREEN: <set> auto-collections work when the library option is enabled (opt-in by design).');
}
