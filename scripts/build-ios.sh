#!/usr/bin/env bash
set -euo pipefail

# Run on a Mac with Xcode installed; default builds an unsigned simulator app.
# No enrollment, certificate changes, App Store upload or release happens here.
if [[ "$(uname -s)" != Darwin ]]; then
  echo 'An iOS build requires macOS and Xcode. Use the manual GitHub macOS workflow or a Mac.' >&2
  exit 1
fi
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="${1:-simulator}"
OUT="${ZNOTE_IOS_BUILD_DIR:-$ROOT/.public-release/ios-build}"
case "$MODE" in simulator|device|archive) ;; *) echo 'Usage: build-ios.sh [simulator|device|archive]' >&2; exit 2 ;; esac
command -v xcodebuild >/dev/null
command -v node >/dev/null
XCODE_VERSION="$(xcodebuild -version)"
if ! [[ "$XCODE_VERSION" =~ ^Xcode[[:space:]]+([0-9]+) ]] || (( BASH_REMATCH[1] < 26 )); then
  echo 'Z Note requires Xcode 26 or newer. Select a supported Xcode with DEVELOPER_DIR or xcode-select, then retry.' >&2
  exit 1
fi
IOS_SDK_VERSION="$(xcrun --sdk iphoneos --show-sdk-version)"
if ! [[ "$IOS_SDK_VERSION" =~ ^([0-9]+)([.]|$) ]] || (( BASH_REMATCH[1] < 26 )); then
  echo 'Z Note requires the iOS 26 SDK or newer. Check the selected Xcode installation, then retry.' >&2
  exit 1
fi
node "$ROOT/scripts/stage-ios-assets.cjs" --output "$ROOT/ios/ZNote/www"
mkdir -p "$OUT"

# Render the existing Z Note icon at Apple's required opaque 1024 px size.
# This is a packaging resize, not a different icon or user-supplied picture.
xcrun swift - "$ROOT/app/img/icon.png" "$ROOT/ios/ZNote/Assets.xcassets/AppIcon.appiconset/AppIcon.png" <<'SWIFT'
import AppKit
let input = CommandLine.arguments[1], output = CommandLine.arguments[2]
guard let image = NSImage(contentsOfFile: input),
      let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024,
                                   bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false,
                                   isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
      let context = NSGraphicsContext(bitmapImageRep: bitmap) else { fatalError("Cannot prepare the app icon.") }
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = context
NSColor.white.setFill()
NSRect(x: 0, y: 0, width: 1024, height: 1024).fill()
context.imageInterpolation = .high
image.draw(in: NSRect(x: 0, y: 0, width: 1024, height: 1024), from: .zero, operation: .sourceOver, fraction: 1)
context.flushGraphics()
NSGraphicsContext.restoreGraphicsState()
guard let png = bitmap.representation(using: .png, properties: [:]) else { fatalError("Cannot encode the app icon.") }
try png.write(to: URL(fileURLWithPath: output), options: .atomic)
SWIFT

verify_built_assets() {
  local app="$1"
  # Verify the built app, not only the staging folder. Include the latest backup
  # fixes byte-for-byte and reject missing/corrupt/unexpected bundled web files.
  cmp "$ROOT/app/js/settings.js" "$app/www/app/js/settings.js"
  node - "$app/www" <<'NODE'
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const base = process.argv[2], manifest = JSON.parse(fs.readFileSync(path.join(base, 'asset-manifest.json')));
const expected = new Set([...Object.keys(manifest.files), 'asset-manifest.json']);
function inspect(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name), name = path.relative(base, file).split(path.sep).join('/');
    if (entry.isSymbolicLink()) throw new Error('Unexpected bundled link: ' + name);
    if (entry.isDirectory()) inspect(file);
    else if (!expected.delete(name)) throw new Error('Unexpected bundled asset: ' + name);
    else if (name !== 'asset-manifest.json' && crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== manifest.files[name]) throw new Error('Bundled asset changed: ' + name);
  }
}
inspect(base);
if (expected.size) throw new Error('Missing bundled assets: ' + [...expected].join(', '));
console.log('Verified built iPhone web assets for ' + manifest.version);
NODE
}

ARGS=(-project "$ROOT/ios/ZNote.xcodeproj" -scheme ZNote -derivedDataPath "$OUT/DerivedData")
LOG="$OUT/build-$MODE.log"
if [[ "$MODE" == simulator ]]; then
  xcodebuild "${ARGS[@]}" -configuration Debug -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build 2>&1 | tee "$LOG"
  APP="$OUT/DerivedData/Build/Products/Debug-iphonesimulator/Z Note.app"
  verify_built_assets "$APP" 2>&1 | tee -a "$LOG"
  echo "Simulator build: $APP"
  echo 'This simulator app cannot be installed on an iPhone.'
elif [[ "$MODE" == device ]]; then
  xcodebuild "${ARGS[@]}" -configuration Release -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build 2>&1 | tee "$LOG"
  verify_built_assets "$OUT/DerivedData/Build/Products/Release-iphoneos/Z Note.app" 2>&1 | tee -a "$LOG"
  echo 'Unsigned device build only. A distribution signature is required before installation.'
else
  : "${DEVELOPMENT_TEAM:?Set DEVELOPMENT_TEAM to your Apple Developer team ID after enrollment and signing setup.}"
  xcodebuild "${ARGS[@]}" -configuration Release -destination 'generic/platform=iOS' \
    -archivePath "$OUT/ZNote.xcarchive" "DEVELOPMENT_TEAM=$DEVELOPMENT_TEAM" archive 2>&1 | tee "$LOG"
  verify_built_assets "$OUT/ZNote.xcarchive/Products/Applications/Z Note.app" 2>&1 | tee -a "$LOG"
  echo "Archive: $OUT/ZNote.xcarchive"
  echo 'Review signing and export/upload through your Apple Developer account separately.'
fi
