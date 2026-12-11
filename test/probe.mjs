// Probe which PlaybackAccessToken variants currently return ad-free HLS playlists.
// Usage: node test/probe.mjs [channel ...]   (defaults to the top live channels)
// Each sample = fresh device id + fresh token + master playlist + media playlist,
// then we look for Twitch's stitched-ad markers in the media playlist.

const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const SAMPLES = Number(process.env.SAMPLES || 4);

const VARIANTS = (process.env.VARIANTS ? JSON.parse(process.env.VARIANTS) : [
  { playerType: 'site', platform: 'web' },
  { playerType: 'embed', platform: 'web' },
  { playerType: 'popout', platform: 'web' },
  { playerType: 'autoplay', platform: 'android' },
  { playerType: 'picture-by-picture', platform: 'web' },
  { playerType: 'frontpage', platform: 'web' },
  { playerType: 'thunderdome', platform: 'web' },
  { playerType: 'channel_home_live', platform: 'web' },
  { playerType: 'mobile_web', platform: 'web' },
  { playerType: 'embed', platform: 'android' },
  { playerType: 'site', platform: 'android' },
  { playerType: 'site', platform: 'ios' },
]);

const rid = (n = 32) => Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.random() * 36 | 0]).join('');

async function gql(body, clientId = WEB_CLIENT_ID) {
  const r = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': clientId, 'X-Device-Id': rid(), 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify(body),
  });
  return r.json();
}

async function topChannels(n) {
  const res = await gql({ query: `query { streams(first: ${n}) { edges { node { broadcaster { login } } } } }` });
  return res.data.streams.edges.map((e) => e.node.broadcaster.login);
}

function classify(m3u8) {
  const stitched = m3u8.includes('stitched');
  const nonLive = m3u8.split('\n').filter((l) => l.startsWith('#EXTINF') && !l.includes(',live')).length;
  const live = m3u8.split('\n').filter((l) => l.startsWith('#EXTINF') && l.includes(',live')).length;
  return { ad: stitched || nonLive > 0, live, nonLive };
}

async function sample(channel, v) {
  const clientId = v.clientId || WEB_CLIENT_ID;
  const tok = await gql({
    operationName: 'PlaybackAccessToken',
    variables: { isLive: true, login: channel, isVod: false, vodID: '', playerType: v.playerType, platform: v.platform },
    extensions: { persistedQuery: { version: 1, sha256Hash: HASH } },
  }, clientId);
  const t = tok?.data?.streamPlaybackAccessToken;
  if (!t) return { err: 'token:' + JSON.stringify(tok?.errors || tok).slice(0, 120) };
  const u = new URL(`https://usher.ttvnw.net/api/channel/hls/${channel}.m3u8`);
  Object.entries({ sig: t.signature, token: t.value, allow_source: 'true', fast_bread: 'true', p: String(Math.random() * 1e7 | 0), player_backend: 'mediaplayer', playlist_include_framerate: 'true', reassignments_supported: 'true', supported_codecs: 'av1,h264', transcode_mode: 'cbr_v1', cdm: 'wv', player_version: '1.40.0' }).forEach(([k, val]) => u.searchParams.set(k, val));
  const master = await fetch(u);
  if (master.status !== 200) return { err: 'usher:' + master.status };
  const mt = await master.text();
  const media = mt.split('\n').find((l) => l.startsWith('https://'));
  const best = mt.match(/RESOLUTION=(\d+x\d+)/)?.[1];
  const POLLS = Number(process.env.POLLS || 1);
  let agg = { ad: false, live: 0, nonLive: 0 }, firstAdPoll = -1, sampleText = '';
  for (let p = 0; p < POLLS; p++) {
    if (p) await new Promise((r) => setTimeout(r, 2000));
    const text = await (await fetch(media)).text();
    const c = classify(text);
    if (c.ad && firstAdPoll < 0) { firstAdPoll = p; sampleText = text; }
    agg = { ad: agg.ad || c.ad, live: agg.live + c.live, nonLive: agg.nonLive + c.nonLive };
  }
  if (process.env.DUMP && sampleText) console.log('---', channel, v.playerType, '\n' + sampleText.split('\n').slice(0, 30).join('\n'));
  return { ...agg, firstAdPoll, channel, best, adsInToken: /"show_ads":true/.test(t.value), hidden: /"hide_ads":true/.test(t.value) };
}

const channels = process.argv.slice(2).length ? process.argv.slice(2) : await topChannels(Number(process.env.CHANNELS || 4));
console.log('channels:', channels.join(', '), '| samples per variant per channel:', SAMPLES);
const rows = [];
for (const v of VARIANTS) {
  let ads = 0, ok = 0, errs = [], res = new Set(), adCh = new Set();
  const jobs = [];
  for (const ch of channels) for (let i = 0; i < SAMPLES; i++) jobs.push(sample(ch, v).catch((e) => ({ err: String(e).slice(0, 80) })));
  for (const r of await Promise.all(jobs)) {
    if (r.err) { errs.push(r.err); continue; }
    ok++; if (r.ad) { ads++; adCh.add(r.channel + '@' + r.firstAdPoll); } if (r.best) res.add(r.best);
  }
  rows.push({ variant: `${v.playerType}/${v.platform}${v.clientId ? '/' + v.clientId.slice(0, 6) : ''}`, ok, withAds: ads, adRate: ok ? (100 * ads / ok).toFixed(0) + '%' : '-', topRes: [...res][0] || '-', adChannels: [...adCh].join(' '), errors: errs.length ? errs[0] : '' });
}
console.table(rows);
