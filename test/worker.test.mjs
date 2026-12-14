import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { loadLikeUBO } from './ubo-load.mjs';

const master = 'https://usher.ttvnw.net/api/channel/hls/example.m3u8';
const media = 'https://video.example/live/index.m3u8';
const playlist = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:12
#EXTINF:2,live
https://video.example/live/show.ts
#EXT-X-DATERANGE:ID="stitched-ad-1"
#EXTINF:2,Amazon|123
#EXT-X-BYTERANGE:100@0
ad.ts
#EXT-X-TWITCH-PREFETCH:next.ts
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="next.ts"`;

async function worker() {
  const page = {
    location: new URL('https://www.twitch.tv/example'),
    URL, Blob, window: { Worker: class {
      constructor(url) { this.source = fetch(url).then(r => r.text()); }
      addEventListener() {}
    } },
  };
  vm.runInNewContext(loadLikeUBO('twitch-adblock.js', 'twitch-adblock'), page);
  const source = await new page.window.Worker('https://www.twitch.tv/player.js').source;
  const self = { fetch: async input => {
    const url = input.url ?? String(input);
    if (url === master) return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\n${media}`);
    if (url.startsWith(media)) return new Response(playlist);
    if (url === 'https://gql.twitch.tv/gql') return Response.json({}); // no backup available
    if (url.startsWith('data:')) return fetch(url);
    return new Response('network: ' + url);
  } };
  vm.runInNewContext(source, { self, URL, Response, importScripts() {}, postMessage() {}, setTimeout() {} });
  return self.fetch;
}

test('Request objects and query parameters do not bypass ad filtering', async () => {
  const request = await worker();
  await request(new Request(master));
  const text = await (await request(new Request(media + '?_HLS_msn=13'))).text();
  assert.doesNotMatch(text, /stitched-ad|PREFETCH|PRELOAD-HINT/);
  assert.match(text, /show\.ts/);
});

test('fallback blanks relative ad segments across intervening tags, not live segments', async () => {
  const request = await worker();
  await request(master);
  await request(new URL(media));
  const ad = await request(new Request(new URL('ad.ts', media)));
  assert.equal(ad.headers.get('content-type'), 'video/mp4');
  const live = new URL('show.ts', media);
  assert.equal(await (await request(live)).text(), 'network: ' + live);
});
