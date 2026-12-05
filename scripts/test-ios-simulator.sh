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
SIMULATOR_UUID="$(xcrun simctl create "Z Note isolated storage $RUN" "$DEVICE_TYPE" "$RUNTIME")"
[[ "$SIMULATOR_UUID" =~ ^[0-9A-Fa-f-]{36}$ ]] || { echo 'Simulator creation did not return a UUID.' >&2; exit 1; }
cleanup() {
  bounded 30 xcrun simctl shutdown "$SIMULATOR_UUID" >/dev/null 2>&1 || true
  bounded 30 xcrun simctl delete "$SIMULATOR_UUID" >/dev/null 2>&1 || true
}
trap cleanup EXIT
bounded 60 xcrun simctl boot "$SIMULATOR_UUID"
bounded 300 xcrun simctl bootstatus "$SIMULATOR_UUID" -b
bounded 120 xcrun simctl install "$SIMULATOR_UUID" "$APP"

for PHASE in write restore verify; do
  if [[ "$PHASE" == verify ]]; then
    # Reinstall over the same application ID without deleting data, as updates do.
    # This checks same-build reinstall persistence, not a prior-version migration.
    bounded 120 xcrun simctl install "$SIMULATOR_UUID" "$APP"
  fi
  bounded 30 xcrun simctl launch "$SIMULATOR_UUID" "$BUNDLE_ID" \
    "--znote-storage-smoke=$PHASE" "--znote-storage-run=$RUN" | tee "$OUT/smoke/$PHASE-launch.log"
  CONTAINER="$(bounded 30 xcrun simctl get_app_container "$SIMULATOR_UUID" "$BUNDLE_ID" data)"
  REPORT="$CONTAINER/Library/Application Support/ZNote-Simulator-Smoke/$RUN-$PHASE.json"
  for ((attempt=0; attempt<60; attempt++)); do
    [[ -f "$REPORT" ]] && break
    sleep 1
  done
  if [[ ! -f "$REPORT" ]]; then
    bounded 30 xcrun simctl io "$SIMULATOR_UUID" screenshot "$OUT/smoke/$PHASE-timeout.png" || true
    echo "The real WKWebView $PHASE probe did not finish. Storage/startup is not verified." >&2
    exit 1
  fi
  node - "$REPORT" "$OUT/smoke/$PHASE.json" "$PHASE" "$RUN" <<'NODE'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const [input, output, phase, run] = process.argv.slice(2);
const bytes = fs.readFileSync(input);
fs.writeFileSync(output, bytes);
const report = JSON.parse(bytes);
assert.equal(report.phase, phase);
assert.equal(report.run, run);
assert.equal(report.ok, true, report.error || 'The native storage probe failed.');
assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
console.log(JSON.stringify(report));
NODE
  bounded 30 xcrun simctl terminate "$SIMULATOR_UUID" "$BUNDLE_ID"
done
echo 'Real WKWebView notes, photo bytes/revisions, settings and backup restore survived terminate/relaunch and same-build reinstall.'
