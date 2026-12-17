/// twitch-adblock.js
// Twitch ad blocker scriptlet for uBlock Origin.
// Swaps ad-stitched HLS playlists for an ad-free backup session of the same stream.
// Backup sessions are kept alive across polls so their own preroll finishes, instead of being
// recreated every poll (which is what causes the endless "(stripping)" freeze in other scripts).
// Approach inspired by TwitchAdSolutions (MIT) - https://github.com/pixeltris/TwitchAdSolutions
(function () {
    'use strict';
    if (!/(^|\.)twitch\.tv$/.test(location.hostname) || window.__twitchAdblockLoaded) { return; }
    window.__twitchAdblockLoaded = true;
    // Makes older TwitchAdSolutions scriptlets (vaft / video-swap-new) step aside if they are also loaded.
    window.twitchAdSolutionsVersion = 1e9;
    // ---------------------------------------------------------------- worker side
    // Stringified and run inside Twitch's video worker, before Twitch's own worker code.
    function workerMain() {
        const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        const TOKEN_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
        // Tried in order. Anonymous + fresh device id so the backup isn't tied to the viewer's ad schedule.
        const BACKUP_TYPES = [['popout', 'web'], ['site', 'web'], ['autoplay', 'android']];
        const WARM_DELAY = 8000;      // pre-create one backup this long after a stream opens, so its preroll is over before any midroll
        const FRESH_MS = 40000;       // while nothing is playable, add another fresh session at most this often
        const RETRY_MS = 5000;        // back off if every backup failed
        const TIMEOUT_MS = 4000;      // don't let an unresponsive backup block playlist polling indefinitely
        const MAX_BACKUPS = 4;
        const BLANK_MP4 = 'data:video/mp4;base64,AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA';
        const realFetch = self.fetch;
        const streams = new Map();     // channel -> stream state
        const mediaUrls = new Map();   // main media playlist url -> { stream, variant }
        const mediaPaths = new Map();  // player may append low-latency query parameters
        const blanked = new Map();     // ad segment url -> time seen
        const log = (...a) => console.log('[twitch-adblock]', ...a);
        const randomId = () => Array.from({ length: 32 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.random() * 36 | 0]).join('');
        const isAdLine = (l) => l.startsWith('#EXTINF') && !l.includes(',live');
        // Clean streams also carry twitch-trigger tags; only remove those during a break.
        const hasAds = (t) => /stitched|CLASS="twitch-ad"/i.test(t) || t.split('\n').some(isAdLine);
        // 2 = no ads, 1 = has ads but the newest segment is live (still playable), 0 = newest segment is an ad
        const playability = (t) => {
            if (!hasAds(t)) { return 2; }
            const last = t.split('\n').filter((l) => l.startsWith('#EXTINF')).pop();
            return last && last.includes(',live') ? 1 : 0;
        };
        function parseVariants(master, base) {
            const lines = master.replace(/\r/g, '').split('\n');
            const out = [];
            for (let i = 0; i < lines.length - 1; i++) {
                if (!lines[i].startsWith('#EXT-X-STREAM-INF') || !lines[i + 1] || lines[i + 1].startsWith('#')) { continue; }
                const attr = (k) => (lines[i].match(new RegExp('[:,]' + k + '=("[^"]*"|[^,]*)')) || [])[1]?.replace(/"/g, '');
                const [w, h] = (attr('RESOLUTION') || '0x0').split('x').map(Number);
                out.push({ url: new URL(lines[i + 1], base).href, height: h, pixels: w * h, fps: Number(attr('FRAME-RATE')) || 0, codec: (attr('CODECS') || '').slice(0, 3) });
            }
            return out;
        }
        function pickVariant(variants, target) {
            let best = null, bestScore = Infinity;
            for (const v of variants) {
                const score = Math.abs(v.pixels - target.pixels) + Math.abs(v.fps - target.fps) * 1000 + (v.codec === target.codec ? 0 : 1e8);
                if (score < bestScore) { best = v; bestScore = score; }
            }
            return best;
        }
        async function createBackup(stream, [playerType, platform]) {
            const deviceId = randomId();
            const signal = AbortSignal.timeout(TIMEOUT_MS);
            const res = await realFetch('https://gql.twitch.tv/gql', {
                method: 'POST', signal,
                headers: { 'Client-ID': CLIENT_ID, 'X-Device-Id': deviceId },
                body: JSON.stringify({
                    operationName: 'PlaybackAccessToken',
                    variables: { isLive: true, login: stream.channel, isVod: false, vodID: '', playerType, platform },
                    extensions: { persistedQuery: { version: 1, sha256Hash: TOKEN_HASH } },
                }),
            });
            const token = (await res.json())?.data?.streamPlaybackAccessToken;
            if (!token) { throw new Error('no token'); }
            const url = new URL(stream.usherUrl);
            url.searchParams.set('sig', token.signature);
            url.searchParams.set('token', token.value);
            url.searchParams.set('p', String(Math.random() * 1e7 | 0));
            url.searchParams.delete('parent_domains');
            const master = await realFetch(url.href, { signal });
            if (master.status !== 200) { throw new Error('usher ' + master.status); }
            const variants = parseVariants(await master.text(), master.url || url.href);
            if (!variants.length) { throw new Error('no variants'); }
            let expires = Infinity;
            try { expires = (JSON.parse(token.value).expires ?? Infinity) * 1000 - 60000; } catch (e) {}
            return { playerType, variants, created: Date.now(), expires, dead: false };
        }
        // Backup sessions are kept rather than thrown away when they show an ad, so a backup's own
        // preroll can run out. While none is ad-free, a fresh one is added at most every FRESH_MS.
        const typeRank = (b) => BACKUP_TYPES.findIndex(([t]) => t === b.playerType);
        function addBackups(stream, types) {
            if (stream.creating) { return stream.creating; }
            stream.lastCreate = Date.now();
            stream.creating = Promise.allSettled(types.map((t) => createBackup(stream, t))).then((made) => {
                for (const r of made) { if (r.status === 'fulfilled') { stream.backups.push(r.value); } }
                stream.backups.sort((a, b) => typeRank(a) - typeRank(b) || a.created - b.created);
                while (stream.backups.length > MAX_BACKUPS) {
                    stream.backups.splice(stream.backups.findIndex((b) => b !== stream.active), 1);
                }
            }).finally(() => { stream.creating = null; });
            return stream.creating;
        }
        async function warmUp(stream) {
            if (stream.backups.length || stream.inAd) { return; }
            await addBackups(stream, [BACKUP_TYPES[0]]);
            const b = stream.backups[0];
            if (b) { realFetch(b.variants[0].url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => {}); }
        }
        async function readVariant(url, signal) {
            const res = await realFetch(url, { signal });
            if (res.status !== 200) { return null; }
            const raw = await res.text();
            if (!raw.startsWith('#EXTM3U') || !/^#EXTINF:/m.test(raw) || !/^[^#\s]/m.test(raw)) { return null; }
            // The player resolves both segment lines and URI attributes against the main playlist.
            const base = res.url || url;
            const text = raw.replace(/^[^#\s].*$/gm, (uri) => new URL(uri, base).href)
                .replace(/([:,]URI=")([^"]+)"/g, (_, prefix, uri) => prefix + new URL(uri, base).href + '"');
            const score = playability(text);
            return { text, score };
        }
        // Probe one lower video rendition per session only when normal playback would freeze.
        async function lowerQuality(stream, target) {
            if (!target.height) { return null; }
            const signal = AbortSignal.timeout(TIMEOUT_MS);
            const candidates = [stream.main, ...stream.backups].map((session) => {
                const normal = session === stream.main ? target : pickVariant(session.variants, target);
                const lower = session.variants.filter((v) => v.height > 0 && v.height < target.height &&
                    v.url !== normal.url && (!target.codec || !v.codec || v.codec === target.codec));
                return pickVariant(lower, { ...target, pixels: 640 * 360 });
            }).filter(Boolean);
            const probe = async (variant) => {
                const result = await readVariant(variant.url, signal);
                if (!result?.score) { throw new Error('no live video'); }
                return { ...result, b: variant, height: variant.height, playerType: variant.height + 'p' };
            };
            // Stay on the same rendition across polls to avoid unnecessary session switches.
            const previous = stream.lastServed?.source;
            if (candidates.includes(previous)) {
                const current = await probe(previous).catch(() => null);
                if (current) { return current; }
            }
            return Promise.any(candidates.filter((v) => v !== previous).map(probe)).catch(() => null);
        }
        // Returns { text, score, playerType } from the best backup, or null.
        async function getBackupPlaylist(stream, target) {
            const now = Date.now();
            stream.backups = stream.backups.filter((b) => !b.dead && now < b.expires);
            if (!stream.backups.length) {
                if (!stream.creating && now - stream.lastCreate < RETRY_MS) { return null; }
                await addBackups(stream, BACKUP_TYPES);
                if (!stream.backups.length) { return null; }
            }
            // Stick with the backup we are already playing so the player isn't bounced between sessions.
            const order = stream.backups.slice().sort((a, b) => (b === stream.active) - (a === stream.active));
            const signal = AbortSignal.timeout(TIMEOUT_MS);
            let partial = null;
            for (const b of order) {
                try {
                    const url = pickVariant(b.variants, target).url;
                    const result = await readVariant(url, signal);
                    if (!result) { b.dead = true; continue; }
                    const { text, score } = result;
                    if (score === 2) { stream.active = b; return { text, score, playerType: b.playerType, b }; }
                    if (!partial || score > partial.score) { partial = { text, score, playerType: b.playerType, b }; }
                } catch (e) {
                    b.dead = true;
                    if (signal.aborted) { break; }
                }
            }
            // No ad-free backup: start one fresh session (its own preroll runs out while we wait), unless one
            // started during this ad break is still working through its preroll.
            if (!partial?.score && (stream.lastCreate < stream.adStart || Date.now() - stream.lastCreate > FRESH_MS)) {
                const missing = BACKUP_TYPES.filter(([t]) => !stream.backups.some((b) => b.playerType === t));
                addBackups(stream, [missing[0] || BACKUP_TYPES[0]]); // in background, used from the next poll
            }
            if (partial) { stream.active = partial.b; }
            return partial;
        }
        // Replace ad segments with a blank segment (keeps segment numbering intact) and drop ad metadata.
        function stripAds(text, base) {
            const lines = text.replace(/\r/g, '').split('\n');
            const now = Date.now();
            let ad = false;
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (line.startsWith('#EXTINF:')) { ad = isAdLine(line); }
                if (ad && line && !line.startsWith('#')) {
                    blanked.set(new URL(line, base).href, now);
                    ad = false;
                }
                if (line.startsWith('#EXT-X-PART:')) { lines[i] = ''; }
                if (line.startsWith('#EXT-X-DATERANGE') && /stitched|twitch-ad|twitch-trigger/i.test(line)) { lines[i] = ''; }
            }
            for (const [u, t] of blanked) { if (now - t > 120000) { blanked.delete(u); } }
            return lines.join('\n');
        }
        // Each session numbers its segments independently, and the player stalls if numbers jump backwards
        // when we switch sessions. So when the source changes, shift its numbering to continue from what the
        // player has already seen, aligned by segment timestamps.
        function renumber(stream, source, text) {
            const lines = text.split('\n');
            const seqLine = lines.findIndex((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
            const extinf = lines.filter((l) => l.startsWith('#EXTINF:'));
            if (seqLine < 0 || !extinf.length) { return text; }
            const seq = parseInt(lines[seqLine].slice(22), 10);
            if (!Number.isSafeInteger(seq)) { return text; }
            const newest = seq + extinf.length - 1;
            const pdt = Date.parse((lines.filter((l) => l.startsWith('#EXT-X-PROGRAM-DATE-TIME:')).pop() || '').slice(25));
            const last = stream.lastServed;
            if (!last) {
                source.offset = 100000; // headroom so shifted numbers never go negative
            } else if (last.source !== source) {
                const step = isNaN(pdt) || isNaN(last.pdt) ? 1 : Math.round((pdt - last.pdt) / 1000 / (parseFloat(extinf.pop().slice(8)) || 2));
                source.offset = Math.max(last.newest + step, last.newest) - newest;
            }
            stream.lastServed = { source, newest: newest + source.offset, pdt };
            lines[seqLine] = '#EXT-X-MEDIA-SEQUENCE:' + (seq + source.offset);
            return lines.join('\n');
        }
        async function onMediaPlaylist(ref, url, text) {
            const stream = ref.stream;
            const channel = stream.channel;
            const mainScore = playability(text);
            if (mainScore === 2) {
                if (stream.inAd) {
                    stream.inAd = false;
                    stream.active = null;
                    stream.state = 'none';
                    log('ad finished, back to main stream');
                    postMessage({ key: 'tab:state', channel, state: 'none' });
                    postMessage({ key: 'tab:watch', channel });
                }
                return renumber(stream, stream.main, text);
            }
            if (!stream.inAd) {
                stream.inAd = true;
                stream.adStart = Date.now();
                log('ad detected on', stream.channel);
            }
            let backup = await getBackupPlaylist(stream, ref.variant);
            // The main feed can resume before the backup's preroll clears.
            if (backup && backup.score < mainScore) { backup = null; }
            if (!mainScore && !backup?.score) {
                backup = await lowerQuality(stream, ref.variant) || backup;
            }
            if (backup) { text = backup.text; }
            const state = ['stripping', 'partial', 'swapped'][backup ? backup.score : mainScore];
            if (state !== stream.state) {
                log('ad break:', state, backup ? '(' + backup.playerType + ')' : '');
                if (state !== 'stripping') { postMessage({ key: 'tab:watch', channel }); }
            }
            stream.state = state;
            postMessage({ key: 'tab:state', channel, state, height: backup?.height });
            return renumber(stream, backup ? backup.b : stream.main, state === 'swapped' ? text : stripAds(text, url));
        }
        function onMasterPlaylist(url, text) {
            const channel = new URL(url).pathname.match(/([^/]+)\.m3u8$/)?.[1]?.toLowerCase();
            if (!channel) { return; }
            postMessage({ key: 'tab:channel', channel });
            let stream = streams.get(channel);
            if (!stream) {
                stream = { channel, backups: [], lastCreate: 0, inAd: false, active: null, state: 'none', main: {} };
                streams.set(channel, stream);
                setTimeout(() => warmUp(stream).catch(() => {}), WARM_DELAY);
            }
            stream.usherUrl = url;
            stream.main.variants = parseVariants(text, url);
            for (const variant of stream.main.variants) {
                const ref = { stream, variant };
                mediaUrls.set(variant.url, ref);
                mediaPaths.set(variant.url.split('?')[0], ref);
            }
        }
        log('worker hooked');
        self.fetch = async function (input, init) {
            const url = typeof input === 'string' ? input.trim() : input instanceof URL ? input.href : input?.url;
            if (url) {
                if (blanked.has(url)) { return realFetch(BLANK_MP4); }
                if (url.includes('/channel/hls/') && url.includes('usher.ttvnw.net') && !url.includes('picture-by-picture')) {
                    const res = await realFetch(input, init);
                    if (res.status !== 200) { return res; }
                    const text = await res.text();
                    try { onMasterPlaylist(url, text); } catch (e) { log('master parse failed', e); }
                    return new Response(text, { status: 200, headers: res.headers });
                }
                const ref = mediaUrls.get(url) || mediaPaths.get(url.split('?')[0]);
                if (ref) {
                    const res = await realFetch(input, init);
                    if (res.status !== 200) { return res; }
                    let text = await res.text();
                    try { text = await onMediaPlaylist(ref, url, text); } catch (e) {
                        log('playlist processing failed', e);
                        if (hasAds(text)) { text = stripAds(text, url); }
                    }
                    // Twitch advertises the next two segments before EXTINF identifies them as live or ads.
                    // Even an otherwise clean playlist can point straight into the next break.
                    text = text.replace(/^#EXT-X-(?:TWITCH-PREFETCH|PRELOAD-HINT):.*$/gm, '');
                    return new Response(text, { status: 200, headers: res.headers });
                }
            }
            return realFetch.apply(this, arguments);
        };
    }
    // ---------------------------------------------------------------- page side
    const OriginalWorker = window.Worker;
    let currentChannel = null;
    window.Worker = class extends OriginalWorker {
        constructor(scriptUrl, options) {
            let isTwitch = false;
            try { isTwitch = /(^|\.)twitch\.tv$/.test(new URL(new URL(scriptUrl, location.href).origin).hostname); } catch (e) {}
            if (!isTwitch) { super(scriptUrl, options); return; }
            let twitchSrc = null;
            try {
                const xhr = new XMLHttpRequest();
                xhr.open('GET', scriptUrl, false); // blob: URL, local and instant
                xhr.send();
                twitchSrc = xhr.responseText;
            } catch (e) {}
            const src = '(' + workerMain.toString() + ')();\n' + (twitchSrc || 'importScripts(' + JSON.stringify(String(scriptUrl)) + ');');
            super(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), options);
            this.addEventListener('message', (e) => {
                const data = e.data;
                if (!data?.channel) { return; }
                // Twitch reuses the player on navigation. The old channel may never send an ad-finished event.
                if (data.key === 'tab:channel' && data.channel !== currentChannel) {
                    currentChannel = data.channel;
                    clearInterval(watchTimer);
                    if (currentState !== 'none') { showState('none'); }
                }
                if (data.channel !== currentChannel) { return; }
                if (data.key === 'tab:state') { showState(data.state, data.height); }
                if (data.key === 'tab:watch') { watchPlayback(); }
            });
        }
    };
    // Find a React component on Twitch's page (same approach as TwitchAdSolutions).
    function findReact(test) {
        const root = document.querySelector('#root');
        if (!root) { return null; }
        const key = Object.keys(root).find((k) => k.startsWith('__reactContainer'));
        const stack = [key ? root[key] : root._reactRootContainer?._internalRoot?.current].filter(Boolean);
        while (stack.length) {
            const fiber = stack.pop();
            if (fiber.stateNode && test(fiber.stateNode)) { return fiber.stateNode; }
            if (fiber.sibling) { stack.push(fiber.sibling); }
            if (fiber.child) { stack.push(fiber.child); }
        }
        return null;
    }
    // Switching between sessions can leave the player stuck (each session numbers its segments
    // differently). After each switch, make sure the video keeps moving: pause/play first, reload if needed.
    let watchTimer = 0;
    let currentState = 'none';
    function watchPlayback() {
        clearInterval(watchTimer);
        const until = Date.now() + 30000;
        // Coming out of 'stripping' the player is known to be sitting on blank segments: act fast.
        let patience = currentState === 'stripping' ? 1 : 3;
        let last = -1, stuck = 0, kicked = false;
        watchTimer = setInterval(() => {
            const video = document.querySelector('video');
            const p = findReact((n) => n.setPlayerActive && n.props?.mediaPlayerInstance)?.props.mediaPlayerInstance;
            const player = p?.playerInstance || p;
            if (!video || !player || player.isPaused() || Date.now() > until) { clearInterval(watchTimer); return; }
            stuck = currentState === 'stripping' || video.currentTime > last + 0.1 ? 0 : stuck + 1;
            last = video.currentTime;
            if (stuck < patience) { return; }
            stuck = 0;
            try {
                if (!kicked) {
                    kicked = true;
                    patience = 3; // give pause/play a moment before falling back to a reload
                    console.log('[twitch-adblock] player stuck, pause/play');
                    player.pause();
                    player.play();
                } else {
                    clearInterval(watchTimer);
                    console.log('[twitch-adblock] player still stuck, reloading player');
                    findReact((n) => n.setSrc && n.setInitialPlaybackSettings).setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true });
                }
            } catch (e) { clearInterval(watchTimer); }
        }, 1000);
    }
    // Small label on the player while an ad is being replaced.
    let label = null;
    function showState(state, height) {
        currentState = state;
        const player = document.querySelector('.video-player') || document.querySelector('[data-a-target="video-player"]');
        if (!player) { return; }
        if (!label || !player.contains(label)) {
            label = document.createElement('div');
            label.id = 'tab-banner';
            label.style.cssText = 'position:absolute;top:8px;left:8px;z-index:10;padding:3px 8px;border-radius:4px;font:12px sans-serif;color:#fff;background:rgba(0,0,0,.6);pointer-events:none;display:none';
            player.appendChild(label);
        }
        const text = { swapped: 'Ad blocked', partial: 'Ad blocked', stripping: 'Ad blocked – waiting for ad-free stream…' }[state];
        label.textContent = height ? text + ' · ' + height + 'p' : text || '';
        label.style.display = text ? 'block' : 'none';
    }
})();
