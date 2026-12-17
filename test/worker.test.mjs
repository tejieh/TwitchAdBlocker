import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { loadLikeUBO } from './ubo-load.mjs';

const master = 'https://usher.ttvnw.net/api/channel/hls/example.m3u8';
const nextMaster = 'https://usher.ttvnw.net/api/channel/hls/another.m3u8';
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

const backupMedia = 'https://backup.example/variant/index.m3u8';
const variants = url => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\n${url}`;
const live = (seq, seconds) => `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:${seq}
#EXT-X-PROGRAM-DATE-TIME:2026-12-01T00:00:${seconds}.000Z
#EXTINF:2,live
show.ts
#EXT-X-TWITCH-PREFETCH:unknown.ts`;

async function worker({ masterFor = variants, low, main = () => playlist, backup, onAttempt, now = Date.now, states = [], player } = {}) {
  let onMessage;
  const page = {
    location: new URL('https://www.twitch.tv/example'),
    document: { querySelector: () => player, createElement: () => ({ style: {} }) },
    clearInterval() {}, setInterval() {},
    URL, Blob, window: { Worker: class {
      constructor(url) { this.source = fetch(url).then(r => r.text()); }
      addEventListener(type, listener) { if (type === 'message') onMessage = listener; }
    } },
  };
  vm.runInNewContext(loadLikeUBO('twitch-adblock.js', 'twitch-adblock'), page);
  const source = await new page.window.Worker('https://www.twitch.tv/player.js').source;
  const self = { fetch: async input => {
    const url = input.url ?? String(input);
    if (url === master) return new Response(masterFor(media));
    if (url === nextMaster) return new Response(variants('https://video.example/another/index.m3u8'));
    if (url.startsWith(media)) return new Response(main());
    if (url === 'https://gql.twitch.tv/gql') {
      onAttempt?.();
      if (!backup) return Response.json({});
      return Response.json({ data: { streamPlaybackAccessToken: { signature: 'test', value: '{"expires":4102444800}' } } });
    }
    if (url.startsWith(master + '?')) return new Response(masterFor(backupMedia));
    if (url === backupMedia) return new Response(await backup());
    if (low && url.endsWith('/low.m3u8')) return new Response(low(url));
    if (url.startsWith('data:')) return fetch(url);
    return new Response('network: ' + url);
  } };
  vm.runInNewContext(source, {
    self, URL, Response, AbortSignal, Date: class extends Date { static now() { return now(); } },
    importScripts() {}, setTimeout() {},
    postMessage(message) {
      if (message.key === 'tab:state') states.push(message.state);
      onMessage({ data: message });
    },
  });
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

test('a live playlist does not expose unclassified segments ahead of an ad break', async () => {
  const request = await worker({ main: () => live(100, 10) + '\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="unclassified.ts"' });
  await request(master);
  const text = await (await request(media)).text();
  assert.doesNotMatch(text, /unknown\.ts|unclassified\.ts/);
  assert.match(text, /#EXTINF:2,live\nshow\.ts/);
});

test('switches to a playable backup and back with aligned sequences and correct URL bases', async () => {
  const states = [];
  let main = live(100, 10);
  const request = await worker({
    main: () => main, states,
    backup: () => live(900, 12).replace('#EXTINF', '#EXT-X-MAP:URI="../init.mp4"\n#EXTINF'),
  });
  await request(master);
  assert.match(await (await request(media)).text(), /MEDIA-SEQUENCE:100100\b/);
  main = playlist;
  const swapped = await (await request(media)).text();
  assert.match(swapped, /MEDIA-SEQUENCE:100101\b/);
  assert.ok(swapped.includes('URI="https://backup.example/init.mp4"'));
  assert.ok(swapped.includes('https://backup.example/variant/show.ts'));
  assert.doesNotMatch(swapped, /ad\.ts|PREFETCH/);
  main = live(105, 14);
  assert.match(await (await request(media)).text(), /MEDIA-SEQUENCE:100102\b/);
  assert.deepEqual(states, ['swapped', 'none']);
});

test('overlapping polls share failed setup and retry only after a cooldown', async () => {
  let attempts = 0, time = Date.now();
  const request = await worker({ onAttempt: () => attempts++, now: () => time });
  await request(master);
  await Promise.all([request(media), request(media + '?_HLS_msn=13')]);
  await request(media);
  assert.equal(attempts, 3);
  time += 10000;
  await request(media);
  assert.equal(attempts, 6);
});

test('invalid backup responses do not replace the playlist or expose ads', async () => {
  const request = await worker({ backup: () => '<html>temporarily unavailable</html>' });
  await request(master);
  const text = await (await request(media)).text();
  assert.match(text, /^#EXTM3U/);
  assert.match(text, /show\.ts/);
  assert.equal((await request(new URL('ad.ts', media))).headers.get('content-type'), 'video/mp4');
});

test('uses the live tail of the main playlist when backups still end in ads', async () => {
  const main = () => playlist + '\n#EXTINF:2,live\nrecovered.ts';
  const states = [];
  const request = await worker({ main, backup: () => playlist, states });
  await request(master);
  assert.match(await (await request(media)).text(), /recovered\.ts/);
  assert.deepEqual(states, ['partial']);
});

test('keeps polling the same backup through its preroll and blanks only its ads', async () => {
  let attempts = 0, backup = playlist, time = Date.now();
  const states = [];
  const request = await worker({ backup: () => backup, onAttempt: () => attempts++, now: () => time, states });
  await request(master);
  await request(media);
  assert.equal((await request(new URL('ad.ts', backupMedia))).headers.get('content-type'), 'video/mp4');
  backup += '\n#EXTINF:2,live\nback.ts';
  time += 45000;
  assert.match(await (await request(media)).text(), /https:\/\/backup\.example\/variant\/back\.ts/);
  backup = live(15, 20);
  await request(media);
  assert.deepEqual(states, ['stripping', 'partial', 'swapped']);
  assert.equal(attempts, 3);
});

test('switching channels clears the banner and ignores late messages from the old stream', async () => {
  const player = {
    appendChild(label) { this.label = label; },
    contains(label) { return this.label === label; },
  };
  const request = await worker({ player });
  await request(master);
  await request(media);
  assert.equal(player.label.style.display, 'block');
  await request(nextMaster);
  assert.equal(player.label.style.display, 'none');
  await request(media);
  assert.equal(player.label.style.display, 'none');
});

const ladder = url => `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2"
${url}
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001F,mp4a.40.2"
medium.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42001E,mp4a.40.2"
${new URL('low.m3u8', url)}
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
audio.m3u8`;

test('plays 360p from a backup during ads and restores the main feed', async () => {
  const states = [];
  let main = playlist;
  const player = { appendChild(label) { this.label = label; }, contains(label) { return this.label === label; } };
  const request = await worker({
    masterFor: ladder, main: () => main, backup: () => playlist, states, player,
    low: url => url.includes('backup.example') ? live(900, 12) : playlist,
  });
  await request(master);
  const low = await (await request(media)).text();
  assert.match(low, /https:\/\/backup.example\/variant\/show.ts/);
  assert.equal(player.label.textContent, 'Ad blocked · 360p');
  main = live(14, 14);
  const restored = await (await request(media)).text();
  assert.match(restored, /#EXT-X-MEDIA-SEQUENCE:100901/);
  assert.doesNotMatch(restored, /backup.example/);
  assert.deepEqual(states, ['swapped', 'none']);
});

test('tries lower main quality without backup tokens and keeps blocking ads there', async () => {
  const states = [];
  let low = playlist;
  const request = await worker({ masterFor: ladder, states, low: () => low });
  await request(master);
  await request(media);
  low = playlist + '\n#EXTINF:2,live\nreturned.ts';
  const text = await (await request(media)).text();
  assert.match(text, /https:\/\/video.example\/live\/returned.ts/);
  assert.doesNotMatch(text, /stitched-ad|PREFETCH/);
  assert.equal((await request(new URL('ad.ts', media))).headers.get('content-type'), 'video/mp4');
  assert.deepEqual(states, ['stripping', 'partial']);
});
