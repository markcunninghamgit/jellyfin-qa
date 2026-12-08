// Standing test-fixture provisioning for the dev13 line (wave-5 prep).
//
// Unlike the throwaway per-spec libraries (qa-* under /cache, created and
// removed by each spec), this provisions STANDING fixture libraries that
// persist in the dev13 data dir so future specs can rely on them:
//
//   /cache/standing-shows  -> "Fixture Shows"  (tvshows)
//     Fixture Show (2010)/
//       Fixture Show S01E01.mp4 + .nfo     (episodes flat in the show
//       Fixture Show S01E02.mp4 + .nfo      folder -> virtual Season 1)
//       Season 02/Fixture Show - S02E01 - The Return.mp4 + .nfo (physical
//                                            season folder, " - Title")
//       Season 03/03 - A Simple Number.mp4 + .nfo (leading "NN - Title"
//                                            Kodi expression)
//   /cache/standing-music  -> "Fixture Music"  (music)
//     Artist A/Album One (2010)/01 - First Track.mp3 (ffmpeg sine, ID3 tags)
//     Artist A/Album One (2010)/02 - Second Track.flac (Vorbis tags)
//     Artist B/Album Two (2011)/01 - Solo Piece.mp3
//   /cache/standing-books  -> "Fixture Books"  (books)
//     Author One/Book Alpha.epub / Book Beta.pdf / Author Two/Book Gamma.epub
//   /cache/standing-nfo    -> "Fixture NFO"  (movies)
//     Nfo Fixture (2009)/Nfo Fixture.mp4 + Nfo Fixture.nfo (rich NFO:
//       plot/outline/tagline/genres/studio/country/actors/ratings/tags)
//
// Idempotent: re-running skips existing files and libraries. It NEVER
// touches the standing Movies library (/media mount) and never restarts
// the container - libraries are added live via the AddVirtualFolder API.
//
// The green specs pinning these fixtures live in
// features/library/api/fixtures-{shows,music,books,nfo}-test.mjs.
//
// Usage: node setup/fixtures-provision.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { api, setBase, log, sleep, ADMIN_PW } from '../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(REPO, 'jellyfin-data13', 'cache'); // container /cache
const MEDIA = path.join(REPO, 'jellyfin-data', 'media'); // container /media (Movies - NEVER touched)
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'fixtures-setup', body: { Username: 'admin', Pw: ADMIN_PW }
});
if (auth.status !== 200) {
    throw new Error(`admin login failed (${auth.status})`);
}
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'fixtures-setup' };

const ensureDir = (d) => fs.mkdirSync(d, { recursive: true });

// ---------------------------------------------------------------- video copy
const copyVideo = (dest) => {
    if (!fs.existsSync(dest)) {
        fs.copyFileSync(path.join(MEDIA, 'testvideo.mp4'), dest);
    }
};

// ------------------------------------------------------------ audio crafting
const craftAudio = (dest, opts) => {
    if (fs.existsSync(dest)) {
        return;
    }
    const args = [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
        '-f', 'lavfi', '-i', 'sine=frequency=660:duration=10',
        '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=first',
        ...opts.args,
        ...Object.entries(opts.tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]),
        dest
    ];
    execFileSync(FFMPEG, args, { stdio: 'inherit' });
};

// --------------------------------------------------------------- epub craft
const craftEpub = (dest, title, author) => {
    if (fs.existsSync(dest)) {
        return;
    }
    ensureDir(path.dirname(dest));
    const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
    const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title>
    <dc:creator>${author}</dc:creator>
    <dc:language>en</dc:language>
    <dc:identifier id="uid">urn:uuid:${title.replace(/\W/g, '')}</dc:identifier>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`;
    const xhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head>
<body><h1>${title}</h1><p>Fixture content.</p></body></html>`;
    const stage = path.join(path.dirname(dest), `.${path.basename(dest, '.epub')}-stage`);
    ensureDir(path.join(stage, 'META-INF'));
    ensureDir(path.join(stage, 'OEBPS'));
    fs.writeFileSync(path.join(stage, 'mimetype'), 'application/epub+zip');
    fs.writeFileSync(path.join(stage, 'META-INF', 'container.xml'), container);
    fs.writeFileSync(path.join(stage, 'OEBPS', 'content.opf'), opf);
    fs.writeFileSync(path.join(stage, 'OEBPS', 'ch1.xhtml'), xhtml);
    // zip: mimetype must be first and stored uncompressed
    execFileSync('python3', ['-c', `
import os, zipfile, sys
dest, stage = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dest, 'w') as z:
    z.write(os.path.join(stage, 'mimetype'), 'mimetype', compress_type=zipfile.ZIP_STORED)
    for rel in ['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/ch1.xhtml']:
        z.write(os.path.join(stage, rel), rel, compress_type=zipfile.ZIP_DEFLATED)
`, dest, stage]);
    fs.rmSync(stage, { recursive: true, force: true });
};

// ---------------------------------------------------------------- pdf craft
const craftPdf = (dest, title, author) => {
    if (fs.existsSync(dest)) {
        return;
    }
    ensureDir(path.dirname(dest));
    const objs = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        `<< /Length ${`BT /F1 24 Tf 72 700 Td (${title}) Tj ET BT /F1 12 Tf 72 660 Td (by ${author} - fixture content) Tj ET`.length} >>\nstream\nBT /F1 24 Tf 72 700 Td (${title}) Tj ET BT /F1 12 Tf 72 660 Td (by ${author} - fixture content) Tj ET\nendstream`,
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    objs.forEach((o, i) => {
        offsets.push(pdf.length);
        pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objs.length; i++) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    fs.writeFileSync(dest, pdf, 'binary');
};

// ================================================================== PROVISION

// ------------------------------------------------------------ Shows library
const SHOWS = path.join(CACHE, 'standing-shows');
const SHOW = 'Fixture Show';
const epNfo = (season, ep, plot, title) => `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<episodedetails>\n  <title>${title}</title>\n  <plot>${plot}</plot>\n  <season>${season}</season>\n  <episodenumber>${ep}</episodenumber>\n</episodedetails>\n`;
{
    ensureDir(path.join(SHOWS, SHOW));
    copyVideo(path.join(SHOWS, SHOW, `${SHOW} S01E01.mp4`));
    fs.writeFileSync(path.join(SHOWS, SHOW, `${SHOW} S01E01.nfo`), epNfo(1, 1, 'fixture episode one plot', 'First Steps'));
    copyVideo(path.join(SHOWS, SHOW, `${SHOW} S01E02.mp4`));
    fs.writeFileSync(path.join(SHOWS, SHOW, `${SHOW} S01E02.nfo`), epNfo(1, 2, 'fixture episode two plot', 'Second Thoughts'));
    ensureDir(path.join(SHOWS, SHOW, 'Season 02'));
    copyVideo(path.join(SHOWS, SHOW, 'Season 02', `${SHOW} - S02E01 - The Return.mp4`));
    fs.writeFileSync(path.join(SHOWS, SHOW, 'Season 02', `${SHOW} - S02E01 - The Return.nfo`), epNfo(2, 1, 'fixture season two plot', 'The Return'));
    ensureDir(path.join(SHOWS, SHOW, 'Season 03'));
    copyVideo(path.join(SHOWS, SHOW, 'Season 03', '03 - A Simple Number.mp4'));
    fs.writeFileSync(path.join(SHOWS, SHOW, 'Season 03', '03 - A Simple Number.nfo'), epNfo(3, 3, 'fixture season three plot', 'A Simple Number'));
    log('shows tree ready');
}

// ------------------------------------------------------------ Music library
const MUSIC = path.join(CACHE, 'standing-music');
{
    ensureDir(path.join(MUSIC, 'Artist A', 'Album One (2010)'));
    craftAudio(path.join(MUSIC, 'Artist A', 'Album One (2010)', '01 - First Track.mp3'), {
        tags: { title: 'First Track', artist: 'Artist A', album: 'Album One', track: '1', date: '2010' },
        args: ['-t', '10', '-c:a', 'libmp3lame', '-b:a', '128k']
    });
    craftAudio(path.join(MUSIC, 'Artist A', 'Album One (2010)', '02 - Second Track.flac'), {
        tags: { title: 'Second Track', artist: 'Artist A', album: 'Album One', track: '2', date: '2010' },
        args: ['-t', '10', '-c:a', 'flac']
    });
    ensureDir(path.join(MUSIC, 'Artist B', 'Album Two (2011)'));
    craftAudio(path.join(MUSIC, 'Artist B', 'Album Two (2011)', '01 - Solo Piece.mp3'), {
        tags: { title: 'Solo Piece', artist: 'Artist B', album: 'Album Two', track: '1', date: '2011' },
        args: ['-t', '10', '-c:a', 'libmp3lame', '-b:a', '128k']
    });
    log('music tree ready');
}

// ------------------------------------------------------------ Books library
const BOOKS = path.join(CACHE, 'standing-books');
{
    ensureDir(path.join(BOOKS, 'Author One'));
    craftEpub(path.join(BOOKS, 'Author One', 'Book Alpha.epub'), 'Book Alpha', 'Author One');
    craftPdf(path.join(BOOKS, 'Author One', 'Book Beta.pdf'), 'Book Beta', 'Author One');
    ensureDir(path.join(BOOKS, 'Author Two'));
    craftEpub(path.join(BOOKS, 'Author Two', 'Book Gamma.epub'), 'Book Gamma', 'Author Two');
    log('books tree ready');
}

// -------------------------------------------------------------- NFO library
const NFO = path.join(CACHE, 'standing-nfo');
{
    ensureDir(path.join(NFO, 'Nfo Fixture (2009)'));
    copyVideo(path.join(NFO, 'Nfo Fixture (2009)', 'Nfo Fixture.mp4'));
    fs.writeFileSync(path.join(NFO, 'Nfo Fixture (2009)', 'Nfo Fixture.nfo'), `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<movie>\n  <title>Nfo Fixture</title>\n  <plot>Fixture movie plot with provider-independent metadata.</plot>\n  <outline>Fixture outline</outline>\n  <tagline>A fixture tagline</tagline>\n  <year>2009</year>\n  <runtime>2</runtime>\n  <mpaa>PG</mpaa>\n  <country>USA</country>\n  <genre>Fixture Genre One</genre>\n  <genre>Fixture Genre Two</genre>\n  <studio>Fixture Studio</studio>\n  <tag>fixturetag</tag>\n  <ratings>\n    <rating name="default" max="10" default="true">\n      <value>7.5</value>\n      <votes>100</votes>\n    </rating>\n  </ratings>\n  <director>Fixture Director</director>\n  <actor>\n    <name>Fixture Actor One</name>\n    <role>Lead</role>\n  </actor>\n  <actor>\n    <name>Fixture Actor Two</name>\n    <role>Support</role>\n  </actor>\n</movie>\n`);
    log('nfo tree ready');
}

// ----------------------------------------------- create the virtual folders
const DESIRED = [
    { name: 'Fixture Shows', type: 'tvshows', dir: '/cache/standing-shows' },
    { name: 'Fixture Music', type: 'music', dir: '/cache/standing-music' },
    { name: 'Fixture Books', type: 'books', dir: '/cache/standing-books' },
    { name: 'Fixture NFO', type: 'movies', dir: '/cache/standing-nfo' },
];
const existing = (await api('/Library/VirtualFolders', admin)).data || [];
const moviesBefore = existing.filter(v => v.Name === 'Movies').length;
for (const want of DESIRED) {
    if (existing.some(v => v.Name === want.name)) {
        log(`library "${want.name}" already exists`);
        continue;
    }
    const r = await api(`/Library/VirtualFolders?name=${encodeURIComponent(want.name)}&collectionType=${want.type}&paths=${encodeURIComponent(want.dir)}&refreshLibrary=true`, { method: 'POST', ...admin });
    log(`library "${want.name}" created (${r.status})`);
}
if (moviesBefore !== 1) {
    log(`WARNING: expected exactly one Movies library, found ${moviesBefore}`);
}

// ------------------------------------------------------------ wait for scans
await api('/Library/Refresh', { method: 'POST', ...admin });
const counts = async () => {
    const vfs = (await api('/Library/VirtualFolders', admin)).data || [];
    const out = {};
    for (const vf of vfs) {
        if (!vf.Name.startsWith('Fixture')) {
            continue;
        }
        const types = vf.CollectionType === 'tvshows' ? 'Series,Episode,Season' : (vf.CollectionType === 'music' ? 'MusicArtist,MusicAlbum,Audio' : (vf.CollectionType === 'books' ? 'Book' : 'Movie'));
        let n = -1;
        for (let t = 0; t < 10 && n < 0; t++) {
            const res = await api(`/Items?ParentId=${vf.ItemId}&Recursive=true&IncludeItemTypes=${types}&Fields=Path`, admin);
            n = res.data?.TotalRecordCount ?? res.data?.Items?.length ?? -1;
            if (n >= 0) {
                break;
            }
            await sleep(2000);
        }
        out[vf.Name] = n;
    }
    return out;
};
let seen = {};
for (let t = 0; t < 24; t++) {
    await sleep(5000);
    seen = await counts();
    log(`t${t}:`, JSON.stringify(seen));
    if (seen['Fixture Shows'] >= 8 && seen['Fixture Music'] >= 6 && seen['Fixture Books'] >= 3 && seen['Fixture NFO'] >= 1) {
        break;
    }
}
log('provisioning done:', JSON.stringify(seen));
log('NOTE: pin the resolved items with features/library/api/fixtures-*-test.mjs');
