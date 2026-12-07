// Library items query surface over REST: search, sorting, paging and
// type filters - the endpoints the web library views are built on.
// Asserts the contract the UI relies on (and documents actual behavior
// where the server is looser than the UI assumes).
//
// Usage: node items-query-test.mjs

import { api, ADMIN_PW, log, assert } from '../../../lib/api.mjs';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'items-query-test',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const token = auth.data.AccessToken;
const deviceId = 'items-query-test';
const H = { token, deviceId };

async function items(query) {
    const res = await api(`/Items?recursive=true&${query}`, H);
    assert(res.status === 200, `query '${query}' returns 200 (got ${res.status})`);
    return res.data;
}

// Type filter: the library has exactly 3 movies.
const movies = await items('includeItemTypes=Movie');
assert(movies.Items.length === 3, `movie type filter returns 3 items (got ${movies.Items.length})`);
assert(movies.TotalRecordCount >= movies.Items.length, 'TotalRecordCount present');
assert(movies.Items.every(i => i.Type === 'Movie'), 'filtered items are all movies');

// Search by name fragment (case-tolerant).
const hit = await items('includeItemTypes=Movie&searchTerm=longvideo');
assert(hit.Items.length === 1 && hit.Items[0].Name === 'longvideo',
    `searchTerm 'longvideo' finds the movie (got ${hit.Items.map(i => i.Name)})`);
const caseHit = await items('includeItemTypes=Movie&searchTerm=LONGVIDEO');
assert(caseHit.Items.length === 1, 'searchTerm is case-insensitive');

// Sort by name ascending.
const sorted = await items('includeItemTypes=Movie&sortBy=SortName&sortOrder=Ascending');
const names = sorted.Items.map(i => i.Name);
const sortedCopy = [...names].sort((a, b) => a.localeCompare(b));
assert(JSON.stringify(names) === JSON.stringify(sortedCopy),
    `sortBy SortName ascending orders the list (${names.join(', ')})`);

// Sort descending is the exact reverse.
const desc = await items('includeItemTypes=Movie&sortBy=SortName&sortOrder=Descending');
assert(JSON.stringify(desc.Items.map(i => i.Name)) === JSON.stringify(names.slice().reverse()),
    'sortOrder Descending reverses the ascending order');

// Paging: StartIndex/Limit windows tile the list without overlap or gaps.
const page1 = await items('includeItemTypes=Movie&sortBy=SortName&sortOrder=Ascending&startIndex=0&limit=2');
const page2 = await items('includeItemTypes=Movie&sortBy=SortName&sortOrder=Ascending&startIndex=2&limit=2');
const paged = [...page1.Items, ...page2.Items].map(i => i.Name);
assert(JSON.stringify(paged) === JSON.stringify(names),
    `paging windows tile the full list (${paged.join(', ')})`);
assert(page1.Items.length === 2 && page2.Items.length === 1,
    `page sizes respect limit (2 + 1 for 3 items)`);

// A window past the end is empty, not an error.
const past = await items('includeItemTypes=Movie&startIndex=50&limit=10');
assert(past.Items.length === 0, `startIndex past the end returns empty (got ${past.Items.length})`);

// Fields projection: requesting UserData includes per-user state.
const withUd = await items('includeItemTypes=Movie&fields=UserData');
assert(withUd.Items.every(i => 'UserData' in i), 'fields=UserData includes the per-user state');

// No-parents filter sanity: recursive without includeItemTypes still lists
// items but may include others; assert the movies are all present at least.
const allRecursive = await items('');
assert(names.every(n => allRecursive.Items.some(i => i.Name === n)),
    'unfiltered recursive query includes all movies');

log('PASS: items query surface (search/sort/paging/filters) holds over REST');
