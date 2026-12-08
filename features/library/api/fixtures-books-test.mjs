// STANDING fixture spec (wave-5 prep): the "Fixture Books" library.
//
// PINS a standing library provisioned once into the dev13 data dir by
// setup/fixtures-provision.mjs (tree under jellyfin-data13/cache/
// standing-books = container /cache/standing-books). NOT self-cleaning:
// it asserts the fixture is present so future specs can rely on it.
// If missing: node setup/fixtures-provision.mjs
//
// The fixture covers what book-related upstream issues need:
//   - minimal VALID epub (mimetype/container.xml/content.opf with
//     title+author) and a minimal valid PDF, both hand-crafted;
//   - both formats resolve as Book items with their containers;
//   - note: item names are filename-derived (the Books resolver does
//     not read epub/pdf metadata into Name on this line) - pinned as-is.
//
// Usage: node features/library/api/fixtures-books-test.mjs [port|url]
// Default target http://localhost:8097 (container jellyfin-dev13).

import { api, setBase, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const baseArg = process.argv[2] || process.env.TEST_BASE;
if (baseArg) {
    setBase(/^https?:\/\//.test(baseArg) ? baseArg : `http://localhost:${baseArg}`);
} else {
    setBase('http://localhost:8097');
}

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'fixtures-books', body: { Username: 'admin', Pw: ADMIN_PW }
});
assert(auth.status === 200, `admin session login (got ${auth.status})`);
const admin = { token: auth.data.AccessToken, userId: auth.data.User.Id, deviceId: 'fixtures-books' };

const vfs = (await api('/Library/VirtualFolders', admin)).data || [];
const lib = vfs.find(v => v.Name === 'Fixture Books');
assert(!!lib, `the standing "Fixture Books" library exists (if not, run: node setup/fixtures-provision.mjs)`);
assert(vfs.some(v => v.Name === 'Movies'), `the standing Movies library is untouched (still present)`);

const books = (await api(`/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=Book&Fields=Path,MediaSources`, admin)).data?.Items || [];
assert(books.length === 3, `three books resolve (got ${books.length})`);
const byFile = (f) => books.find(b => (b.Path || '').endsWith(f));

const alpha = byFile('Book Alpha.epub');
assert(!!alpha, `the epub book "Book Alpha" resolves`);
const beta = byFile('Book Beta.pdf');
assert(!!beta, `the pdf book "Book Beta" resolves`);
const gamma = byFile('Book Gamma.epub');
assert(!!gamma, `the second epub "Book Gamma" resolves`);
// Books are not playable media (PlaybackInfo errors by design); the
// functional pin is the Download endpoint + format magic bytes. The
// download route needs the MediaBrowser Authorization header form.
const magic = async (b) => {
    const res = await fetch(`http://localhost:8097/Items/${b.Id}/Download`, {
        headers: { 'Authorization': `MediaBrowser Token="${admin.token}", Client="t", Device="t", DeviceId="fixtures-books", Version="1.0.0"` }
    });
    const buf = new Uint8Array((await res.arrayBuffer()).slice(0, 4));
    return { status: res.status, head: String.fromCharCode(...buf) };
};
const pdfDl = await magic(beta);
assert(pdfDl.status === 200 && pdfDl.head.startsWith('%PDF'),
    `the pdf book downloads with valid PDF magic bytes (status ${pdfDl.status}, "${pdfDl.head}")`);
const epubDl = await magic(alpha);
assert(epubDl.status === 200 && epubDl.head.startsWith('PK'),
    `the epub book downloads with valid zip magic bytes (status ${epubDl.status}, "${epubDl.head}")`);

log('done. The standing Fixture Books library is present (2 epub + 1 pdf).');
