#!/usr/bin/env bash
# Manual signing, then authenticated upload to App Store Connect.
# Run only from the protected workflow on an explicitly reviewed source commit.
set -euo pipefail
set +x
umask 077

[[ "$(uname -s)" == Darwin && "${GITHUB_ACTIONS:-}" == true ]] || { echo 'Use an isolated GitHub macOS runner.' >&2; exit 1; }
[[ "${APPLE_ENABLE_UPLOAD:-}" == 1 ]] || { echo 'Upload is not enabled.' >&2; exit 1; }
[[ "${REVIEWED_SHA:-}" =~ ^[0-9a-f]{40}$ && "$REVIEWED_SHA" == "${APPROVED_SHA:-}" ]] || { echo 'Source approval is missing.' >&2; exit 1; }
[[ "$(git rev-parse HEAD)" == "$REVIEWED_SHA" ]] || { echo 'Wrong source commit.' >&2; exit 1; }
[[ "${APPLE_BUILD_NUMBER:-}" =~ ^[1-9][0-9]{0,8}$ ]] || { echo 'Invalid build number.' >&2; exit 1; }
[[ "${ASC_KEY_ID:-}" =~ ^[A-Z0-9]{10}$ ]] || { echo 'Invalid API key ID.' >&2; exit 1; }
[[ "${ASC_ISSUER_ID:-}" =~ ^[0-9a-fA-F-]{36}$ ]] || { echo 'Invalid API issuer ID.' >&2; exit 1; }
: "${RUNNER_TEMP:?}" "${GITHUB_WORKSPACE:?}" "${ZNOTE_IOS_BUILD_DIR:?}"
: "${APPLE_CERTIFICATE_BASE64:?}" "${APPLE_CERTIFICATE_PASSWORD:?}" "${APPLE_PROFILE_BASE64:?}" "${ASC_PRIVATE_KEY_BASE64:?}"
TEAM_ID=29HDLN3G48
BUNDLE_ID=io.github.zweeee.znote.ios
ROOT="$(git rev-parse --show-toplevel)"
[[ "$ROOT" == "$GITHUB_WORKSPACE" ]] || { echo 'Unexpected checkout root.' >&2; exit 1; }
[[ -d "$ROOT/ios/ZNote/www" ]] || { echo 'Run the verified unsigned device build first.' >&2; exit 1; }
[[ "$ZNOTE_IOS_BUILD_DIR" == "$RUNNER_TEMP/znote-ios-build" ]] || { echo 'Unexpected build output path.' >&2; exit 1; }

PRIVATE_DIR="$(mktemp -d "$RUNNER_TEMP/znote-apple-signing.XXXXXX")"
KEYCHAIN="$PRIVATE_DIR/signing.keychain-db"
PROFILE_LEGACY=''
PROFILE_CURRENT=''
cleanup() {
  security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  [[ -z "$PROFILE_LEGACY" ]] || rm -f -- "$PROFILE_LEGACY"
  [[ -z "$PROFILE_CURRENT" ]] || rm -f -- "$PROFILE_CURRENT"
  # mktemp produces this directory in RUNNER_TEMP; never remove user directories.
  [[ "$PRIVATE_DIR" == "$RUNNER_TEMP/znote-apple-signing."* ]] && rm -rf -- "$PRIVATE_DIR"
}
trap cleanup EXIT

python3 -I - "$PRIVATE_DIR" <<'PY'
import base64, os, pathlib, sys
target = pathlib.Path(sys.argv[1])
for name, variable in [('certificate.p12', 'APPLE_CERTIFICATE_BASE64'),
                       ('profile.mobileprovision', 'APPLE_PROFILE_BASE64'),
                       ('api-key.p8', 'ASC_PRIVATE_KEY_BASE64')]:
    data = base64.b64decode(os.environ[variable], validate=True)
    assert data and len(data) <= 2 * 1024 * 1024, 'Invalid credential file size.'
    file = target / name
    file.write_bytes(data)
    file.chmod(0o600)
assert b'-----BEGIN PRIVATE KEY-----' in (target / 'api-key.p8').read_bytes()
PY
unset APPLE_CERTIFICATE_BASE64 APPLE_PROFILE_BASE64 ASC_PRIVATE_KEY_BASE64

security cms -D -i "$PRIVATE_DIR/profile.mobileprovision" > "$PRIVATE_DIR/profile.plist"
python3 -I - "$PRIVATE_DIR" "$TEAM_ID" "$BUNDLE_ID" <<'PY'
import datetime, hashlib, pathlib, plistlib, re, sys
directory, team, bundle = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
with (directory / 'profile.plist').open('rb') as file:
    profile = plistlib.load(file)
entitlements = profile['Entitlements']
assert team in profile['TeamIdentifier'], 'Profile belongs to another Apple team.'
assert entitlements['application-identifier'] == team + '.' + bundle
assert entitlements.get('com.apple.developer.team-identifier') == team
assert entitlements.get('get-task-allow') is False, 'Development profile is not allowed.'
assert entitlements.get('beta-reports-active') is True, 'Expected App Store profile.'
assert not profile.get('ProvisionedDevices') and not profile.get('ProvisionsAllDevices')
assert profile['ExpirationDate'] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
uuid = profile['UUID']
assert re.fullmatch(r'[0-9A-Fa-f-]{36}', uuid)
certificates = profile['DeveloperCertificates']
assert len(certificates) == 1, 'Expected one distribution certificate.'
(directory / 'profile-certificate.cer').write_bytes(certificates[0])
(directory / 'identity.env').write_text(
    'PROFILE_UUID=' + uuid + '\nCERTIFICATE_SHA1=' + hashlib.sha1(certificates[0]).hexdigest().upper() + '\n')
PY
# identity.env contains only validated UUID and certificate fingerprint, no names.
source "$PRIVATE_DIR/identity.env"
openssl x509 -inform DER -in "$PRIVATE_DIR/profile-certificate.cer" -checkend 0 -noout >/dev/null
KEYCHAIN_PASSWORD="$(openssl rand -hex 32)"
security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
security set-keychain-settings -lut 7200 "$KEYCHAIN"
security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
security import "$PRIVATE_DIR/certificate.p12" -k "$KEYCHAIN" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN" >/dev/null
unset APPLE_CERTIFICATE_PASSWORD KEYCHAIN_PASSWORD
security find-identity -v -p codesigning "$KEYCHAIN" > "$PRIVATE_DIR/identities.txt"
python3 -I - "$PRIVATE_DIR/identities.txt" "$CERTIFICATE_SHA1" <<'PY'
import pathlib, sys
assert sys.argv[2] in pathlib.Path(sys.argv[1]).read_text(), 'Profile certificate has no valid matching private key.'
PY
security list-keychains -d user -s "$KEYCHAIN"
LEGACY_DEST="$HOME/Library/MobileDevice/Provisioning Profiles/$PROFILE_UUID.mobileprovision"
CURRENT_DEST="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles/$PROFILE_UUID.mobileprovision"
for destination in "$LEGACY_DEST" "$CURRENT_DEST"; do
  [[ ! -e "$destination" ]] || { echo 'Refusing to replace an existing provisioning profile.' >&2; exit 1; }
done
mkdir -p -- "$(dirname -- "$LEGACY_DEST")" "$(dirname -- "$CURRENT_DEST")"
cp "$PRIVATE_DIR/profile.mobileprovision" "$LEGACY_DEST"
PROFILE_LEGACY="$LEGACY_DEST"
cp "$PRIVATE_DIR/profile.mobileprovision" "$CURRENT_DEST"
PROFILE_CURRENT="$CURRENT_DEST"

ARCHIVE="$ZNOTE_IOS_BUILD_DIR/ZNote-TestFlight.xcarchive"
[[ ! -e "$ARCHIVE" ]] || { echo 'Refusing an existing archive.' >&2; exit 1; }
xcodebuild -project "$ROOT/ios/ZNote.xcodeproj" -scheme ZNote -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath "$ZNOTE_IOS_BUILD_DIR/DerivedData" \
  -archivePath "$ARCHIVE" "DEVELOPMENT_TEAM=$TEAM_ID" CODE_SIGN_STYLE=Manual \
  "CODE_SIGN_IDENTITY=$CERTIFICATE_SHA1" "PROVISIONING_PROFILE_SPECIFIER=$PROFILE_UUID" \
  "CURRENT_PROJECT_VERSION=$APPLE_BUILD_NUMBER" "OTHER_CODE_SIGN_FLAGS=--keychain $KEYCHAIN" archive

APP="$ARCHIVE/Products/Applications/Z Note.app"
codesign --verify --deep --strict "$APP"
codesign -d --entitlements :- "$APP" > "$PRIVATE_DIR/app-entitlements.plist" 2>/dev/null
python3 -I - "$APP" "$PRIVATE_DIR/app-entitlements.plist" "$TEAM_ID" "$BUNDLE_ID" "$APPLE_BUILD_NUMBER" <<'PY'
import pathlib, plistlib, sys
app, file, team, bundle, number = pathlib.Path(sys.argv[1]), *sys.argv[2:]
with (app / 'Info.plist').open('rb') as source: info = plistlib.load(source)
with open(file, 'rb') as source: entitlements = plistlib.load(source)
assert info['CFBundleIdentifier'] == bundle and str(info['CFBundleVersion']) == number
assert entitlements['application-identifier'] == team + '.' + bundle
assert entitlements.get('get-task-allow') is False
assert entitlements['com.apple.developer.team-identifier'] == team
PY
# Staged assets were generated from the reviewed SHA. Fail if archive differs.
diff -qr "$ROOT/ios/ZNote/www" "$APP/www"
find "$APP" -type l -print | python3 -I -c 'import sys; assert not sys.stdin.read().strip(), "Unexpected link in app bundle."'

python3 -I - "$PRIVATE_DIR/export.plist" "$TEAM_ID" "$BUNDLE_ID" "$PROFILE_UUID" "$CERTIFICATE_SHA1" <<'PY'
import plistlib, sys
file, team, bundle, profile, certificate = sys.argv[1:]
with open(file, 'wb') as target:
    plistlib.dump({'method': 'app-store-connect', 'destination': 'upload',
                  'teamID': team, 'signingStyle': 'manual', 'signingCertificate': certificate,
                  'provisioningProfiles': {bundle: profile}, 'uploadSymbols': True,
                  'manageAppVersionAndBuildNumber': False}, target)
PY
# No -allowProvisioningUpdates: the Developer-role API key uploads only.
# Manual certificate and profile supply signing; nothing provisions or revokes.
xcodebuild -exportArchive -archivePath "$ARCHIVE" \
  -exportOptionsPlist "$PRIVATE_DIR/export.plist" -exportPath "$ZNOTE_IOS_BUILD_DIR/TestFlight-export" \
  -authenticationKeyPath "$PRIVATE_DIR/api-key.p8" \
  -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID"
echo "Upload command completed for reviewed commit $REVIEWED_SHA, build $APPLE_BUILD_NUMBER."
echo 'Confirm processing and export compliance in App Store Connect app 6843207446 before enabling testers.'
