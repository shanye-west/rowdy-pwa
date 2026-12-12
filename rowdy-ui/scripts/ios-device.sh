#!/usr/bin/env bash
# Build the iPhone app exactly like a TestFlight build (Release config,
# distribution-signed, production APNs) and install it on a paired iPhone over
# Wi-Fi or cable, with no App Store Connect upload.
#
#   npm run ios:device                 # first paired physical iPhone
#   IOS_DEVICE="Shane’s iPhone" npm run ios:device
#
# Ad hoc signing: the phone must be registered to the team (Xcode registers it
# the first time it's used with automatic signing). It replaces the TestFlight
# install (same bundle id, data kept); the next TestFlight build swaps back.
# The build number isn't bumped: these never go to Apple.
set -euo pipefail

cd "$(dirname "$0")/.."
TEAM_ID=8954SCC88K
OUT="${TMPDIR:-/tmp}/rowdy-ios-device"
ARCHIVE="$OUT/Rowdy.xcarchive"
EXPORT="$OUT/export"

echo "▸ Building web bundle + syncing into the iOS project (Node 22)…"
npx --yes --package=node@22 -c 'npm run build:native && ./node_modules/.bin/cap sync ios' >/dev/null

echo "▸ Finding iPhone…"
DEVICES_JSON="$OUT/devices.json"
mkdir -p "$OUT"
xcrun devicectl list devices --json-output "$DEVICES_JSON" >/dev/null
DEVICE_ID=$(IOS_DEVICE="${IOS_DEVICE:-}" python3 -c '
import json, os, sys
want = os.environ["IOS_DEVICE"]
for d in json.load(open(sys.argv[1]))["result"]["devices"]:
    hw, props = d.get("hardwareProperties", {}), d.get("deviceProperties", {})
    if hw.get("reality") != "physical" or hw.get("deviceType") != "iPhone":
        continue
    if want and want not in (props.get("name"), hw.get("udid"), d.get("identifier")):
        continue
    print(d["identifier"]); break
' "$DEVICES_JSON")
if [ -z "$DEVICE_ID" ]; then
  echo "✗ No paired iPhone found. Unlock it, check it's on the same Wi-Fi, and see Xcode → Devices and Simulators." >&2
  exit 1
fi

echo "▸ Archiving (Release)…"
rm -rf "$ARCHIVE" "$EXPORT"
xcodebuild archive -project ios/App/App.xcodeproj -scheme App -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$ARCHIVE" \
  -allowProvisioningUpdates -quiet 2>&1 | grep -E "error|BUILD FAILED" || true
[ -d "$ARCHIVE" ] || { echo "✗ Archive failed. Re-run the xcodebuild archive step without -quiet to see why." >&2; exit 1; }

echo "▸ Exporting ad hoc (distribution-signed, production push)…"
cat > "$OUT/ExportOptions.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>release-testing</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>compileBitcode</key><false/>
  <key>thinning</key><string>&lt;none&gt;</string>
</dict></plist>
EOF
xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$OUT/ExportOptions.plist" \
  -exportPath "$EXPORT" -allowProvisioningUpdates 2>&1 | grep -E "error|EXPORT" || true
IPA=$(ls "$EXPORT"/*.ipa 2>/dev/null | head -1)
[ -n "$IPA" ] || { echo "✗ Export failed (see output above)." >&2; exit 1; }

echo "▸ Installing on the iPhone…"
xcrun devicectl device install app --device "$DEVICE_ID" "$IPA" >/dev/null
xcrun devicectl device process launch --device "$DEVICE_ID" --terminate-existing com.rowdycup.app >/dev/null 2>&1 \
  || echo "  (installed; unlock the phone and open Rowdy Cup)"
echo "✓ Installed $(basename "$IPA") on the iPhone."
