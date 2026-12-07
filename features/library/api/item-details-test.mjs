// Item details round trip over REST: the data the details page and its
// "more like this" rail consume - the full item (runtime, media sources
// with stream info), Similar items, and Ancestors. Documents the actual
// shapes (e.g. what Similar returns for a single-item library).
//
// Usage: node item-details-test.mjs

import { api, getMovieId, log, assert, ADMIN_PW } from '../../../lib/api.mjs';

const auth = await api('/Users/AuthenticateByName', {
    method: 'POST', deviceId: 'item-details-test',
    body: { Username: 'admin', Pw: ADMIN_PW }
});
const H = { token: auth.data.AccessToken, deviceId: 'item-details-test' };
const userId = auth.data.User.Id;
const itemId = await getMovieId();

// Full item: the fields the details header renders.
const full = await api(`/Users/${userId}/Items/${itemId}`, H);
assert(full.status === 200, `details fetch returns 200 (got ${full.status})`);
assert(full.data.Id === itemId, 'item id round trips');
assert(full.data.RunTimeTicks > 0, `runtime present (${full.data.RunTimeTicks / 10_000_000 / 60} min)`);
assert(Array.isArray(full.data.MediaSources) && full.data.MediaSources.length >= 1,
    'media sources present');
const source = full.data.MediaSources[0];
assert(typeof source.Path === 'string' && source.Path.length > 0, 'media source path present');
assert(Array.isArray(source.MediaStreams) && source.MediaStreams.length >= 1,
    `media streams present (${source.MediaStreams?.length})`);
const video = source.MediaStreams.filter(s => s.Type === 'Video');
assert(video.length >= 1, `video stream present (${video[0]?.Codec})`);
const audio = source.MediaStreams.filter(s => s.Type === 'Audio');
assert(audio.length >= 1, 'audio stream present');
assert(source.Container === 'mp4' || source.Container === 'mov',
    `container matches the test media (${source.Container})`);

// The HEVC movie transcodes for the web: its video codec must be hevc
// (the premise of the transcode-path specs).
const items = await api('/Items?recursive=true&includeItemTypes=Movie', H);
const hevcItem = items.data.Items.find(i => i.Name === 'TheHumanEquationFinal');
assert(!!hevcItem, 'HEVC test movie present in the library');
const hevcFull = await api(`/Users/${userId}/Items/${hevcItem.Id}`, H);
const hevcVideo = hevcFull.data.MediaSources[0].MediaStreams.filter(s => s.Type === 'Video');
assert(hevcVideo[0]?.Codec === 'hevc', `HEVC movie video codec is hevc (got ${hevcVideo[0]?.Codec})`);

// Similar items: the paged response shape ({Items, TotalRecordCount}),
// possibly empty for a 3-item library with no shared metadata.
const similar = await api(`/Items/${itemId}/Similar?userId=${userId}&limit=12`, H);
assert(similar.status === 200, `similar items endpoint returns 200 (got ${similar.status})`);
assert(Array.isArray(similar.data?.Items), `similar items is a paged list (got ${typeof similar.data})`);
log(`similar items for longvideo: ${similar.data?.Items?.length} (documented shape)`);

// Ancestors: the item's parent chain leads to the library root.
const ancestors = await api(`/Items/${itemId}/Ancestors?userId=${userId}`, H);
assert(ancestors.status === 200, `ancestors endpoint returns 200 (got ${ancestors.status})`);
assert(Array.isArray(ancestors.data), 'ancestors is a list');
log(`ancestors: ${ancestors.data.map(a => `${a.Name} (${a.Type})`).join(' > ')}`);

// Playback info: the decision input for the player (the same endpoint the
// web player calls before starting).
const pinfo = await api(`/Items/${itemId}/PlaybackInfo?userId=${userId}`, H);
assert(pinfo.status === 200, `playback info returns 200 (got ${pinfo.status})`);
assert(Array.isArray(pinfo.data.MediaSources) && pinfo.data.MediaSources.length >= 1,
    'playback info includes media sources');

log('PASS: item details round trip holds over REST');
