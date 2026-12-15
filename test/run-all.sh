#!/bin/sh
# Runs the full e2e suite in parallel and prints one summary line per run.
# Usage: sh test/run-all.sh [script]   (default: twitch-adblock.js)
cd "$(dirname "$0")/.." || exit 1
S=${1:-twitch-adblock.js}
R=test/results/$(basename "$S" .js); mkdir -p "$R" || exit 1
resource=twitch-adblock
if [ "$(basename "$S")" != twitch-adblock.js ]; then resource=twitch-videoad; fi
node test/ubo-load.mjs "$S" "$resource" || exit 1
runs=
run() {
  name=$1; shift
  node test/e2e.mjs --script="$S" --name="$resource" --run-name="$name" "$@" > "$R/$name.log" 2>&1 &
  runs="$runs $name:$!"
}
run midroll        --scenario=midroll
run backup-preroll --scenario=backup-preroll
run commercial     --scenario=commercial
run preroll        --scenario=preroll
run real-preroll   --scenario=none --main-type=embed --seconds=60
run channel-switch --scenario=midroll --switch-at=60 --seconds=110
run ff-midroll      --browser=firefox --scenario=midroll
run ff-real-preroll --browser=firefox --scenario=none --main-type=embed --seconds=60
failed=0
for job in $runs; do
  name=${job%:*}
  wait "${job#*:}" || failed=1
  if ! grep -E '^(PASS|FAIL|SKIP) ' "$R/$name.log"; then
    echo "ERROR $name (see $R/$name.log)"
    failed=1
  fi
done
exit "$failed"
