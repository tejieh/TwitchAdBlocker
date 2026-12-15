// End-to-end harness: real twitch.tv player in headless Chromium/Firefox, with the scriptlet
// parsed, wrapped and injected at document_start the way uBO does it (see ubo-load.mjs).
// Fake ad breaks are injected into the HLS playlists at the network layer so ad scenarios can
// be reproduced on demand; --main-type=embed can trigger real prerolls instead.
//
// Usage:
//   node test/e2e.mjs [--script=twitch-adblock.js|none|<path>] [--name=twitch-adblock] [--channel=name]
//                     [--scenario=midroll|backup-preroll|commercial|preroll|none] [--seconds=120]
//                     [--main-type=embed] [--browser=chromium|firefox] [--headed]
//
// Scenarios: see inFakeAd() below. Use --scenario=none for a plain playback check.
//
// A segment is an ad if Twitch labelled it as one or it was served inside a fake ad window.
// The player downloading any ad segment == an ad leaked onto the screen.
import { chromium, firefox } from 'playwright';
import { loadLikeUBO } from './ubo-load.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const SCRIPT = args.script ?? 'twitch-adblock.js';
const SCENARIO = args.scenario ?? 'midroll';
const SECONDS = Number(args.seconds ?? 120);
const MAIN_TYPE = args['main-type'];
const RUN = args['run-name'] ?? SCENARIO;
const rid = () => Array.from({ length: 32 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.random() * 36 | 0]).join('');

async function pickChannel(exclude) {
  const r = await fetch('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'X-Device-Id': rid() }, body: JSON.stringify({ query: 'query { streams(first: 5) { edges { node { broadcaster { login } } } } }' }) });
  return (await r.json()).data.streams.edges.map(e => e.node.broadcaster.login).find(c => c !== exclude);
}

const channel = (args.channel || await pickChannel()).toLowerCase();
console.log(`browser=${args.browser ?? 'chromium'} channel=${channel} script=${SCRIPT} scenario=${SCENARIO} seconds=${SECONDS}`);

const BROWSER = args.browser ?? 'chromium';
const browser = BROWSER === 'firefox'
  ? await firefox.launch({ headless: !args.headed, firefoxUserPrefs: { 'media.autoplay.default': 0, 'media.volume_scale': '0.0' } })
  : await chromium.launch({ headless: !args.headed, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, userAgent: undefined });
// Inject exactly what uBO would inject for `twitch.tv##+js(<name>)` (parsed + wrapped like uBO does).
const SCRIPTLET_NAME = args.name ?? ((SCRIPT.includes("vaft") || SCRIPT.includes("videoswap")) ? 'twitch-videoad' : 'twitch-adblock');
if (SCRIPT !== 'none') await context.addInitScript({ content: loadLikeUBO(SCRIPT, SCRIPTLET_NAME) });

// ---- network-level ad simulation -------------------------------------------------
let playStart = 0; // ms timestamp when video first played
const now = () => (playStart ? (Date.now() - playStart) / 1000 : -1);
const sessions = new Map(); // media playlist URL -> { channel, role, created }
const mainChannels = new Set();
const playingChannels = new Set();
let switchedTo;
const adSegments = new Set();
const simulatedAds = new Set();
const servedLive = new Set();
const downloads = [];
const logs = [];
const stats = { leakedAdSegments: 0, mastersByType: {}, mainPlaylistsWithRealAds: 0, simulatedMainPlaylists: 0 };

// Ad windows. Times are seconds after playback started; session ages are seconds since the
// session's master playlist was created.
//   midroll        : main has a midroll 40..80, backups are clean (the common case).
//   backup-preroll : main midroll 40..100 and EVERY backup session has a 20s preroll from creation.
//   commercial     : worst case. Main midroll 40..100; backups that already exist at t=40 get the same
//                    midroll; backups created later get a 20s preroll.
//   preroll        : main session has a 30s preroll from creation.
function inFakeAd(sess) {
  const t = now();
  const age = (Date.now() - sess.created) / 1000;
  const createdAt = playStart ? (sess.created - playStart) / 1000 : -1;
  if (SCENARIO === 'midroll') return sess.role === 'main' && t >= 40 && t < 80;
  if (SCENARIO === 'backup-preroll') return sess.role === 'main' ? t >= 40 && t < 100 : age < 20;
  if (SCENARIO === 'commercial') {
    if (sess.role === 'main') return t >= 40 && t < 100;
    if (createdAt < 40) return t >= 40 && t < 100 || age < 20;
    return age < 20;
  }
  if (SCENARIO === 'preroll') return sess.role === 'main' && age < 30;
  return false;
}

// Like real Twitch: segments in an ad window are labelled as ads, and stay labelled as ads in later
// playlists until they slide out of the window.
function rewrite(text, sess, base) {
  const adNow = inFakeAd(sess);
  const lines = text.replace(/\r/g, '').split('\n');
  let inf = -1;
  let anyAd = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXTINF:')) { inf = i; continue; }
    const hint = line.match(/^#EXT-X-TWITCH-PREFETCH:(.+)/)?.[1] ?? line.match(/^#EXT-X-PRELOAD-HINT:.*URI="([^"]+)"/)?.[1];
    if (!hint && (inf < 0 || !line || line.startsWith('#'))) continue;
    const seg = new URL(hint || line, base).href;
    // Keep the first classification through subsequent polls, including prefetch -> EXTINF.
    if (!hint && !lines[inf].includes(',live')) adSegments.add(seg);
    if (adNow && !servedLive.has(seg) && !adSegments.has(seg)) {
      simulatedAds.add(seg);
      adSegments.add(seg);
    }
    if (!adSegments.has(seg)) servedLive.add(seg);
    if (hint) continue;
    if (simulatedAds.has(seg)) {
      lines[inf] = lines[inf].replace(/,live.*$/, ',Amazon|12345');
      anyAd = true;
    }
    inf = -1;
  }
  if (!anyAd) return text;
  if (sess.role === 'main') stats.simulatedMainPlaylists++;
  const idx = lines.findIndex(l => l.startsWith('#EXT-X-PROGRAM-DATE-TIME'));
  if (idx >= 0) lines.splice(idx, 0, `#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="${new Date().toISOString()}",DURATION=30.0,X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",X-TV-TWITCH-AD-URL="https://example.com"`);
  return lines.join('\n');
}

await context.route(/usher\.ttvnw\.net\/api\/(v2\/)?channel\/hls\//, async (route) => {
  const resp = await route.fetch();
  const body = await resp.text();
  const url = new URL(route.request().url());
  const login = url.pathname.split('/').pop().replace(/\.m3u8$/, '').toLowerCase();
  if (!resp.ok() || (login !== channel && login !== switchedTo)) return route.fulfill({ response: resp, body });
  let playerType = '?';
  try { playerType = JSON.parse(url.searchParams.get('token')).player_type; } catch {}
  const role = mainChannels.has(login) ? 'backup' : 'main';
  mainChannels.add(login);
  stats.mastersByType[`${role}:${playerType}`] = (stats.mastersByType[`${role}:${playerType}`] || 0) + 1;
  const session = { channel: login, role, created: Date.now() };
  for (const line of body.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const media = new URL(line.trim(), resp.url()).href;
    sessions.set(media, session);
    sessions.set(media.split('?')[0], session);
  }
  await route.fulfill({ response: resp, body });
});

await context.route(/\.m3u8(\?|$)/, async (route) => {
  const u = route.request().url();
  if (u.includes('usher.ttvnw.net')) return route.fallback();
  const sess = sessions.get(u) || sessions.get(u.split('?')[0]);
  const resp = await route.fetch();
  let body = await resp.text();
  if (sess && resp.ok() && body.includes('#EXTINF:')) {
    if (sess.role === 'main') {
      playingChannels.add(sess.channel);
      if (/stitched|CLASS="twitch-ad"/i.test(body) || body.split('\n').some(l => l.startsWith('#EXTINF:') && !l.includes(',live'))) stats.mainPlaylistsWithRealAds++;
    }
    body = rewrite(body, sess, resp.url());
  }
  await route.fulfill({ response: resp, body });
});

// A real ad may be prefetched before its EXTINF label arrives. Classify downloads at the end.
context.on('request', (req) => {
  const url = req.url();
  if (adSegments.has(url) || servedLive.has(url)) downloads.push({ url, at: now() });
});

if (MAIN_TYPE) {
  await context.route('https://gql.twitch.tv/gql', async (route) => {
    const body = route.request().postData() || '';
    if (route.request().method() === 'POST' && body.includes('PlaybackAccessToken') && !body.includes('"' + MAIN_TYPE + '"') && !mainChannels.size) {
      return route.continue({ postData: body.replace(/"playerType":"[^"]+"/g, `"playerType":"${MAIN_TYPE}"`) });
    }
    return route.fallback();
  });
}

// ---- run ------------------------------------------------------------------------
const page = await context.newPage();
page.on('console', (m) => { const t = m.text(); if (/twitch-adblock|Blocking|backup/i.test(t)) logs.push(`${now().toFixed(1)}s ${t}`); });
// Twitch shows a content-classification / mature gate sometimes; set the cookie that skips it.
await context.addCookies([{ name: 'mature', value: 'true', domain: '.twitch.tv', path: '/' }]);
await page.goto(`https://www.twitch.tv/${channel}`, { waitUntil: 'domcontentloaded' });

const samples = [];
const deadline = Date.now() + (SECONDS + 40) * 1000;
let last = null;
while (Date.now() < deadline) {
  await page.waitForTimeout(1000);
  const s = await page.evaluate(() => {
    const v = document.querySelector('video');
    // Click through "Start watching" / mature gates if present.
    for (const b of document.querySelectorAll('button')) {
      if (/start watching|i understand|accept/i.test(b.textContent || '')) b.click();
    }
    const banner = document.querySelector('#tab-banner');
    return v ? { t: v.currentTime, paused: v.paused, rs: v.readyState, banner: banner && banner.style.display !== 'none' ? banner.textContent : '' } : null;
  }).catch(() => null);
  if (s && !playStart && s.t > 0 && !s.paused) { playStart = Date.now(); console.log('playback started'); }
  if (playStart) {
    samples.push({ at: now(), ...s, advancing: !!s && !s.paused && (!samples.length || (last && s.t > last.t + 0.2)) });
    last = s;
    if (args['switch-at'] && !switchedTo && now() > Number(args['switch-at'])) {
      switchedTo = (args['switch-to'] || await pickChannel(channel)).toLowerCase();
      logs.push(`${now().toFixed(1)}s SWITCH to ${switchedTo}`);
      // client-side navigation, like clicking a channel in the sidebar
      await page.evaluate((c) => { history.pushState({}, '', '/' + c); dispatchEvent(new PopStateEvent('popstate')); }, switchedTo);
    }
    if (now() > SECONDS) break;
  }
}
if (!playStart) console.log('!! playback never started');
await page.screenshot({ path: `test/out-${BROWSER}-${RUN}-${SCRIPT.split('/').pop()}.png` });
await context.unrouteAll({ behavior: 'ignoreErrors' });
await browser.close();

const stalled = samples.filter((s) => !s.advancing);
const stallSecs = stalled.length;
const stallRanges = [];
for (const s of stalled) {
  const r = stallRanges[stallRanges.length - 1];
  if (r && Math.round(s.at) - r[1] <= 1.5) r[1] = Math.round(s.at); else stallRanges.push([Math.round(s.at), Math.round(s.at)]);
}
const failures = [];
for (const { url, at } of downloads) {
  if (adSegments.has(url)) { stats.leakedAdSegments++; logs.push(`${at.toFixed(1)}s LEAK`); }
}
if (!playStart || !playingChannels.has(channel)) failures.push('no main playback');
if (MAIN_TYPE && !stats.mastersByType[`main:${MAIN_TYPE}`]) failures.push('wrong main player type');
if (samples.at(-1)?.at < SECONDS || !samples.slice(-5).some(s => s.advancing)) failures.push('playback did not finish moving');
if (stallSecs > 35) failures.push('excessive stalls');
if (stats.leakedAdSegments) failures.push('ad downloaded');
if (SCENARIO !== 'none' && !stats.simulatedMainPlaylists) failures.push('no simulated break');
if (args['switch-at'] && (switchedTo === channel || !playingChannels.has(switchedTo))) failures.push('no second channel');
const noRealAds = SCENARIO === 'none' && MAIN_TYPE && !stats.mainPlaylistsWithRealAds;
const result = failures.length ? 'FAIL' : noRealAds ? 'SKIP' : 'PASS';
if (failures.length) process.exitCode = 1;
console.log('--- worker/page log (filtered) ---');
console.log(logs.slice(-60).join('\n'));
console.log(result.padEnd(5), RUN.padEnd(15), `leaked=${stats.leakedAdSegments} frozen=${stallSecs}s realAdPlaylists=${stats.mainPlaylistsWithRealAds} simulatedPlaylists=${stats.simulatedMainPlaylists}`, failures.join(', ') || (noRealAds ? 'no real preroll served' : ''));
console.log('--- results ---');
console.log(JSON.stringify({ result, failures, browser: BROWSER, channel, switchedTo, scenario: SCENARIO, script: SCRIPT, playbackStarted: !!playStart, sampled: samples.length, stallSecs, stallRanges, ...stats, fakeAdSegmentsServed: simulatedAds.size, bannerSeen: [...new Set(samples.map((s) => s.banner).filter(Boolean))] }, null, 2));
