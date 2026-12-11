// End-to-end harness: real twitch.tv player in headless Chromium/Firefox, with the scriptlet
// parsed, wrapped and injected at document_start the way uBO does it (see ubo-load.mjs).
// Fake ad breaks are injected into the HLS playlists at the network layer so ad scenarios can
// be reproduced on demand; --main-type=embed makes Twitch serve real prerolls instead.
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
// --main-type=embed forces the page's own token to a player type that gets real Twitch prerolls.
const MAIN_TYPE = args['main-type'];
const rid = () => Array.from({ length: 32 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.random() * 36 | 0]).join('');

async function pickChannel() {
  if (args.channel) return args.channel;
  const r = await fetch('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'X-Device-Id': rid() }, body: JSON.stringify({ query: 'query { streams(first: 5) { edges { node { broadcaster { login } } } } }' }) });
  return (await r.json()).data.streams.edges[0].node.broadcaster.login;
}

const channel = await pickChannel();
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
const sessions = new Map(); // media playlist url -> { role, playerType, created }
let masterCount = 0;
const fakeAdSegments = new Set();
const servedLive = new Set();
const logs = [];
const stats = { leakedAdSegments: 0, segmentsByRole: {}, mastersByType: {}, mediaRequests: 0 };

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
function rewrite(text, adNow) {
  const lines = text.split('\n');
  const out = [];
  let addedDateRange = false;
  let anyAd = false;
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i];
    if (l.startsWith('#EXTINF')) {
      const seg = (lines[i + 1] || '').trim();
      // fake or REAL Twitch ad. A segment already served as live content is never relabelled (real Twitch doesn't).
      if (seg.startsWith('http')) {
        if ((adNow && !servedLive.has(seg)) || !l.includes(',live')) fakeAdSegments.add(seg);
        else if (!fakeAdSegments.has(seg)) servedLive.add(seg);
      }
      if (fakeAdSegments.has(seg)) { l = l.replace(/,live$/, ',Amazon|12345'); anyAd = true; }
    }
    if (l.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
      const seg = l.slice('#EXT-X-TWITCH-PREFETCH:'.length).trim();
      if (adNow && !servedLive.has(seg)) fakeAdSegments.add(seg); else if (!fakeAdSegments.has(seg)) servedLive.add(seg);
    }
    out.push(l);
  }
  if (anyAd) {
    const idx = out.findIndex((l) => l.startsWith('#EXT-X-PROGRAM-DATE-TIME'));
    if (idx >= 0) out.splice(idx, 0, `#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="${new Date().toISOString()}",DURATION=30.0,X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",X-TV-TWITCH-AD-URL="https://example.com"`);
  }
  return out.join('\n');
}

await context.route(/usher\.ttvnw\.net\/api\/(v2\/)?channel\/hls\//, async (route) => {
  const resp = await route.fetch();
  const body = await resp.text();
  const url = new URL(route.request().url());
  let playerType = '?';
  try { playerType = JSON.parse(url.searchParams.get('token')).player_type; } catch {}
  const role = masterCount++ === 0 ? 'main' : 'backup';
  stats.mastersByType[`${role}:${playerType}`] = (stats.mastersByType[`${role}:${playerType}`] || 0) + 1;
  for (const l of body.split('\n')) if (l.startsWith('https://')) sessions.set(l.trim(), { role, playerType, created: Date.now() });
  await route.fulfill({ response: resp, body });
});

await context.route(/\.m3u8(\?|$)/, async (route) => {
  const u = route.request().url();
  if (u.includes('usher.ttvnw.net')) return route.fallback();
  const sess = sessions.get(u);
  const resp = await route.fetch();
  let body = await resp.text();
  stats.mediaRequests++;
  if (sess) {
    if (sess.role === 'main' && body.includes('stitched')) realAdsInMain++;
    body = rewrite(body, inFakeAd(sess));
  }
  await route.fulfill({ response: resp, body });
});

// Count which segments the player actually downloads.
context.on('request', (req) => {
  const u = req.url();
  if (!/\/v1\/segment\//.test(u) && !/\.ts(\?|$)/.test(u)) return;
  if (fakeAdSegments.has(u)) { stats.leakedAdSegments++; logs.push(`${now().toFixed(1)}s LEAK ${u.slice(0, 90)}`); }
});

let realAdsInMain = 0;
if (MAIN_TYPE) {
  await context.route('https://gql.twitch.tv/gql', async (route) => {
    const body = route.request().postData() || '';
    if (route.request().method() === 'POST' && body.includes('PlaybackAccessToken') && !body.includes('"' + MAIN_TYPE + '"') && masterCount === 0) {
      return route.continue({ postData: body.replace(/"playerType":"[^"]+"/g, `"playerType":"${MAIN_TYPE}"`) });
    }
    return route.fallback();
  });
}

// ---- run ------------------------------------------------------------------------
const page = await context.newPage();
page.on('console', (m) => { const t = m.text(); if (/twitch-adblock|LEAK|Blocking|backup/i.test(t)) logs.push(`${now().toFixed(1)}s ${t}`); });
page.on('worker', (w) => w.on('console', (m) => logs.push(`${now().toFixed(1)}s [worker] ${m.text()}`)));
// Twitch shows a content-classification / mature gate sometimes; set the cookie that skips it.
await context.addCookies([{ name: 'mature', value: 'true', domain: '.twitch.tv', path: '/' }]);
await page.goto(`https://www.twitch.tv/${channel}`, { waitUntil: 'domcontentloaded' });

const samples = [];
const deadline = Date.now() + (SECONDS + 40) * 1000;
let last = null;
let switched = false;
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
    s && samples.push({ at: now(), ...s, advancing: last ? s.t > last.t + 0.2 : true });
    last = s;
    if (args['switch-at'] && !switched && now() > Number(args['switch-at'])) {
      switched = true;
      const next = args['switch-to'] || (await (await fetch('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'X-Device-Id': rid() }, body: JSON.stringify({ query: 'query { streams(first: 5) { edges { node { broadcaster { login } } } } }' }) })).json()).data.streams.edges.map((e) => e.node.broadcaster.login).find((c) => c !== channel);
      logs.push(`${now().toFixed(1)}s SWITCH to ${next}`);
      // client-side navigation, like clicking a channel in the sidebar
      await page.evaluate((c) => { history.pushState({}, '', '/' + c); dispatchEvent(new PopStateEvent('popstate')); }, next);
    }
    if (now() > SECONDS) break;
  }
}
if (!playStart) console.log('!! playback never started');
await page.screenshot({ path: `test/out-${SCENARIO}-${SCRIPT === 'none' ? 'none' : SCRIPT.split('/').pop()}.png` });

const stalled = samples.filter((s) => !s.advancing);
const stallSecs = stalled.length;
const stallRanges = [];
for (const s of stalled) {
  const r = stallRanges[stallRanges.length - 1];
  if (r && Math.round(s.at) - r[1] <= 1.5) r[1] = Math.round(s.at); else stallRanges.push([Math.round(s.at), Math.round(s.at)]);
}
console.log('--- worker/page log (filtered) ---');
console.log(logs.slice(-60).join('\n'));
console.log('--- results ---');
console.log(JSON.stringify({ browser: BROWSER, channel, scenario: SCENARIO, script: SCRIPT, playbackStarted: !!playStart, sampled: samples.length, stallSecs, stallRanges, leakedAdSegments: stats.leakedAdSegments, mainPlaylistsWithRealAds: realAdsInMain, fakeAdSegmentsServed: fakeAdSegments.size, mastersByType: stats.mastersByType, bannerSeen: [...new Set(samples.map((s) => s.banner).filter(Boolean))] }, null, 2));
await context.unrouteAll({ behavior: 'ignoreErrors' });
await browser.close();
