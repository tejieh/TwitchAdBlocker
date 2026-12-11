#!/bin/sh
# Runs the full e2e suite in parallel and prints one summary line per run.
# Usage: sh test/run-all.sh [script]   (default: twitch-adblock.js)
cd "$(dirname "$0")/.." || exit 1
S=${1:-twitch-adblock.js}
R=test/results/$(basename "$S" .js); mkdir -p "$R"
node test/ubo-load.mjs "$S" $( [ "$(basename "$S")" = twitch-adblock.js ] && echo twitch-adblock || echo twitch-videoad ) || exit 1
run() { name=$1; shift; node test/e2e.mjs --script="$S" "$@" > "$R/$name.log" 2>&1; }
run midroll        --scenario=midroll &
run backup-preroll --scenario=backup-preroll &
run commercial     --scenario=commercial &
run preroll        --scenario=preroll &
run real-preroll   --scenario=none --main-type=embed --seconds=60 &
run channel-switch --scenario=midroll --switch-at=60 --seconds=110 &
run ff-midroll      --browser=firefox --scenario=midroll &
run ff-real-preroll --browser=firefox --scenario=none --main-type=embed --seconds=60 &
wait
for f in midroll backup-preroll commercial preroll real-preroll channel-switch ff-midroll ff-real-preroll; do
  node -e '
    const t = require("fs").readFileSync(process.argv[1], "utf8");
    const j = JSON.parse(t.slice(t.lastIndexOf("--- results ---") + 16));
    const ok = j.playbackStarted && j.leakedAdSegments === 0;
    console.log((ok ? "PASS" : "FAIL").padEnd(5), process.argv[2].padEnd(15), "leaked=" + j.leakedAdSegments, "frozen=" + j.stallSecs + "s" + JSON.stringify(j.stallRanges), "realAdPlaylists=" + (j.mainPlaylistsWithRealAds ?? 0), "backups=" + JSON.stringify(j.mastersByType));
  ' "$R/$f.log" "$f" 2>/dev/null || echo "ERROR $f (see $R/$f.log)"
done
