#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo 'The iPhone storage smoke check requires macOS, Xcode and an iOS Simulator runtime.' >&2
  exit 1
fi
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${ZNOTE_IOS_BUILD_DIR:-$ROOT/.public-release/ios-build}"
APP="$OUT/DerivedData/Build/Products/Debug-iphonesimulator/Z Note.app"
BUNDLE_ID='io.github.zweeee.znote.ios'
RUN="$(node -e "process.stdout.write(require('node:crypto').randomBytes(8).toString('hex'))")"
mkdir -p "$OUT/smoke"
[[ -d "$APP" ]] || { echo 'Build the Debug simulator app first.' >&2; exit 1; }

bounded() {
  node - "$@" <<'NODE'
const cp = require('node:child_process');
const [seconds, command, ...args] = process.argv.slice(2);
const result = cp.spawnSync(command, args, { stdio: 'inherit', timeout: Number(seconds) * 1000, killSignal: 'SIGTERM' });
if (result.error) { console.error(command + ': ' + result.error.message); process.exit(1); }
process.exit(result.status ?? 1);
NODE
}

# Always create a new simulator. Never erase, boot, or install into a person's
# existing simulator. Cleanup addresses only the UUID returned by this create.
RUNTIME="$(xcrun simctl list runtimes --json | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const a=JSON.parse(s).runtimes.filter(x=>x.isAvailable&&/\.iOS-/.test(x.identifier));a.sort((a,b)=>b.version.localeCompare(a.version,undefined,{numeric:true}));if(!a.length)process.exit(1);process.stdout.write(a[0].identifier);});")"
DEVICE_TYPE="$(xcrun simctl list devicetypes --json | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const a=JSON.parse(s).devicetypes.filter(x=>/^iPhone /.test(x.name));if(!a.length)process.exit(1);process.stdout.write((a.find(x=>x.name==='iPhone 16')||a[a.length-1]).identifier);});")"

run_device() (
FAMILY="$1"
LOG="$OUT/smoke"
PHASES=(write restore verify)
if [[ "$FAMILY" != storage ]]; then
  LOG="$LOG/$FAMILY"
  mkdir -p "$LOG"
  PHASES=(01-notes 02-board 03-tasks 04-budget)
fi
SIMULATOR_UUID="$(xcrun simctl create "Z Note isolated $FAMILY $RUN" "$2" "$RUNTIME")"
[[ "$SIMULATOR_UUID" =~ ^[0-9A-Fa-f-]{36}$ ]] || { echo 'Simulator creation did not return a UUID.' >&2; exit 1; }
cleanup() {
  bounded 30 xcrun simctl shutdown "$SIMULATOR_UUID" >/dev/null 2>&1 || true
  bounded 30 xcrun simctl delete "$SIMULATOR_UUID" >/dev/null 2>&1 || true
}
trap cleanup EXIT
bounded 60 xcrun simctl boot "$SIMULATOR_UUID"
bounded 300 xcrun simctl bootstatus "$SIMULATOR_UUID" -b
bounded 120 xcrun simctl install "$SIMULATOR_UUID" "$APP"

if [[ "$FAMILY" != storage ]]; then
  # Status overrides are cosmetic and unavailable on some Xcode runtimes.
  bounded 30 xcrun simctl status_bar "$SIMULATOR_UUID" override --time 9:41 \
    --batteryState charged --batteryLevel 100 --wifiBars 3 || true
fi

for PHASE in "${PHASES[@]}"; do
  if [[ "$PHASE" == verify ]]; then
    # Reinstall over the same application ID without deleting data, as updates do.
    # This checks same-build reinstall persistence, not a prior-version migration.
    bounded 120 xcrun simctl install "$SIMULATOR_UUID" "$APP"
  fi
  bounded 30 xcrun simctl launch "$SIMULATOR_UUID" "$BUNDLE_ID" \
    "--znote-storage-smoke=$PHASE" "--znote-storage-run=$RUN" | tee "$LOG/$PHASE-launch.log"
  CONTAINER="$(bounded 30 xcrun simctl get_app_container "$SIMULATOR_UUID" "$BUNDLE_ID" data)"
  REPORT="$CONTAINER/Library/Application Support/ZNote-Simulator-Smoke/$RUN-$PHASE.json"
  for ((attempt=0; attempt<60; attempt++)); do
    [[ -f "$REPORT" ]] && break
    sleep 1
  done
  if [[ ! -f "$REPORT" ]]; then
    if [[ "$FAMILY" == storage ]]; then
      bounded 30 xcrun simctl io "$SIMULATOR_UUID" screenshot "$LOG/$PHASE-timeout.png" || true
    fi
    echo "The real WKWebView $PHASE probe did not finish. Storage/startup is not verified." >&2
    exit 1
  fi
  node - "$REPORT" "$LOG/$PHASE.json" "$PHASE" "$RUN" "$FAMILY" <<'NODE'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const [input, output, phase, run, family] = process.argv.slice(2);
const bytes = fs.readFileSync(input);
fs.writeFileSync(output, bytes);
const report = JSON.parse(bytes);
assert.equal(report.phase, phase);
assert.equal(report.run, run);
assert.equal(report.ok, true, report.error || 'The native storage probe failed.');
assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
if (family !== 'storage') {
  assert.ok(report.checks.includes('synthetic-only') && report.checks.includes('page-visible'));
  assert.ok(report.height > report.width && (family === 'ipad' ? report.width >= 900 : report.width < 600));
}
console.log(JSON.stringify(report));
NODE
  if [[ "$FAMILY" != storage ]]; then
    bounded 30 xcrun simctl io "$SIMULATOR_UUID" screenshot --type=png --mask=ignored "$LOG/$RUN-$PHASE.png"
  fi
  bounded 30 xcrun simctl terminate "$SIMULATOR_UUID" "$BUNDLE_ID"
done
if [[ "$FAMILY" != storage ]]; then
  bounded 120 xcrun swift "$ROOT/scripts/prepare-simulator-screenshots.swift" "$LOG" "$OUT/screenshots/$FAMILY" "$RUN" "${PHASES[@]}"
fi
)

if [[ "${ZNOTE_IOS_MEDIUM_CAPTURE_ONLY:-0}" == 1 ]]; then
  [[ "$DEVICE_TYPE" == "com.apple.CoreSimulator.SimDeviceType.iPhone-16" ]] || { echo 'An iPhone 16 runtime is required.' >&2; exit 1; }
  echo 'Capturing four synthetic pages on an isolated iPhone 16.'
  run_device iphone "$DEVICE_TYPE"
  exit 0
fi

run_device storage "$DEVICE_TYPE"
echo 'Real WKWebView notes, photo bytes/revisions, settings and backup restore survived terminate/relaunch and same-build reinstall.'

if [[ "${ZNOTE_IOS_STORE_SCREENSHOTS:-0}" == 1 ]]; then
  # Each family gets its own empty device. Never use a booted/default simulator.
  for FAMILY in iphone ipad; do
    TYPE="$(xcrun simctl list devicetypes --json | node -e '
      const types = JSON.parse(require("node:fs").readFileSync(0, "utf8")).devicetypes;
      const choices = process.argv[1] === "iphone"
        ? [/^iPhone 16 Pro Max$/, /^iPhone 17 Pro Max$/, /^iPhone 1[45] Pro Max$/]
        : [/^iPad Pro 13-inch \(M[45]\)$/, /^iPad Air 13-inch \(M[234]\)$/];
      const type = choices.map(re => types.find(t => re.test(t.name))).find(Boolean);
      if (!type) throw Error("No supported " + process.argv[1] + " simulator for screenshots.");
      console.error("Capturing on " + type.name);
      process.stdout.write(type.identifier);
    ' "$FAMILY")"
    run_device "$FAMILY" "$TYPE"
  done
fi
