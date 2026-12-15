# twitch-adblock

A single-file uBlock Origin scriptlet that blocks Twitch video ads (prerolls and midrolls).

## Install (uBlock Origin)

1. uBO dashboard → **Settings** → tick **"I am an advanced user"** → click the ⚙️ next to it.
   Set `userResourcesLocation` to:
   ```
   https://raw.githubusercontent.com/tejieh/TwitchAdBlocker/main/twitch-adblock.js
   ```
   (Replace any old TwitchAdSolutions `vaft` / `video-swap-new` URLs — don't run two Twitch scripts at once.)
2. **My filters** → add (and remove any old `twitch.tv##+js(twitch-videoad)` line):
   ```
   twitch.tv##+js(twitch-adblock)
   ```
3. Make sure `www.twitch.tv` is **not** in **Trusted sites** (uBO doesn't run on trusted sites).
4. **Filter lists** → **Purge all caches** → **Update now**, then reload Twitch.

While an ad is being blocked you'll see a small "Ad blocked" label in the corner of the player.

## How it works

Twitch stitches ads into the HLS video playlist. When the script sees ad segments in your
playlist, it serves the player the same stream from a separate **backup session** instead
(anonymous token, fresh device id, `popout` → `site` → `autoplay` 360p fallback).

What makes it different from the usual scripts:

- **Backup sessions are kept, not thrown away.** A brand-new Twitch session often starts
  with its own ~15–30 s preroll. Other scripts discard a backup as soon as it shows an ad and
  create a new one on the next poll, so they get a fresh preroll forever. That's the endless
  *"Blocking midroll ads (stripping)"* frozen screen. Here the session is kept, its preroll
  runs out, and real video comes back.
- **One backup is pre-warmed** a few seconds after a stream opens, so its preroll is already
  over by the time a midroll hits.
- **Unclassified prefetch hints are withheld.** Twitch can advertise the first two ad
  segments before it labels them as ads. Waiting for the labels can add a few seconds of
  live latency, but prevents the player from downloading those segments early.
- **Seamless switching.** Segment numbers are re-aligned (by timestamp) when switching
  between the main and backup sessions, so the player doesn't stall going back to the main
  stream. A small watchdog pause/plays (or as a last resort reloads) the player if it ever gets stuck.
- **Bounded retries.** Concurrent playlist polls share backup setup. If all backups fail,
  the script strips the ads locally and backs off before retrying.

If *every* session Twitch gives you has an ad at the same moment (rare, worst case), the
video waits (frozen, no ad) until a backup's preroll finishes, typically 15–30 s, then
continues.

## Testing

```
npm install        # installs Playwright + Chromium/Firefox
node --test test/worker.test.mjs  # offline worker regression tests
npm test           # runs the worker tests and live Twitch suite
npm run test:vaft  # same suite against TwitchAdSolutions vaft, for comparison
```

`test/ubo-load.mjs` parses the file exactly like uBO 1.77 does (a blank line would silently
truncate a user resource, for example) and produces the code uBO injects.
`test/e2e.mjs` loads a real live channel in headless Chromium/Firefox with the scriptlet injected
the way uBO does it. It injects fake ad breaks into the HLS playlists at the network layer,
and/or requests real Twitch prerolls (`--main-type=embed`). It checks for ad downloads and
measures how long the video is frozen. A run fails if playback never starts, stops advancing
for the final five samples, stalls for more than 35 samples (about 35 seconds), leaks an ad,
or misses the requested simulation or channel switch. Real-preroll runs report `SKIP` when
Twitch serves no real ad. Logs are under `test/results/`.

| scenario | what it simulates |
|---|---|
| `midroll` | normal midroll on the main stream |
| `backup-preroll` | midroll, and every backup session also starts with a preroll |
| `commercial` | worst case: midroll hits every existing session, new ones get a preroll |
| `preroll` | preroll when opening the stream |
| `real-preroll` | real Twitch prerolls (no simulation) |
| `channel-switch` | midroll, then switching channel mid-session |
| `ff-*` | the same in Firefox |

Options: `--browser=firefox`, `--channel=name`, `--seconds=N`, `--headed`, `--script=path|none`.
As a negative control, `node test/e2e.mjs --script=none --scenario=preroll --seconds=10`
should report leaked segments and exit nonzero.
`test/probe.mjs` reports which token types currently get ads.

Credit: approach builds on [TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions) (MIT).

> Note for editing `twitch-adblock.js`: uBO user resources can't contain blank lines, and uBO
> strips anything that looks like a `/* */` comment. `npm test` checks this first.
