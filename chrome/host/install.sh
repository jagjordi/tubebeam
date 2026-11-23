#!/usr/bin/env bash
# Registers the TubeBeam native messaging helper with every Chromium-based browser found on this
# machine, so the extension can talk to it. Safe to re-run.
#
#   host/install.sh                 # ID computed from ../manifest.json
#   host/install.sh <extension-id>  # if you load the extension from a copy without the "key" field
#   TUBEBEAM_BROWSER_DIRS="/path/to/profile-root" host/install.sh   # extra browser config roots
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
HOST_SCRIPT="$HERE/tubebeam_host.py"
NAME=dev.tubebeam.host

if ! command -v python3 >/dev/null; then
  echo "python3 is required (the helper is a Python script)." >&2; exit 1
fi

EXT_ID=${1:-}
if [[ -z $EXT_ID ]]; then
  EXT_ID=$(python3 - "$HERE/../manifest.json" <<'PY'
import base64, hashlib, json, sys
key = json.load(open(sys.argv[1]))["key"]
digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
print("".join(chr(ord("a") + int(c, 16)) for c in digest))
PY
  )
fi
if [[ ! $EXT_ID =~ ^[a-p]{32}$ ]]; then
  echo "'$EXT_ID' does not look like an extension ID (32 letters a-p)." >&2; exit 1
fi

chmod +x "$HOST_SCRIPT"

MANIFEST=$(cat <<JSON
{
  "name": "$NAME",
  "description": "TubeBeam: send YouTube links to SmartTube on Android TV over adb",
  "path": "$HOST_SCRIPT",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
JSON
)

CANDIDATES=(
  "$HOME/.config/google-chrome" "$HOME/.config/google-chrome-beta" "$HOME/.config/google-chrome-unstable"
  "$HOME/.config/chromium" "$HOME/.config/BraveSoftware/Brave-Browser" "$HOME/.config/microsoft-edge"
  "$HOME/.config/vivaldi" "$HOME/.config/thorium"
  "$HOME/.var/app/com.google.Chrome/config/google-chrome" "$HOME/.var/app/org.chromium.Chromium/config/chromium"
  "$HOME/.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser"
  "$HOME/Library/Application Support/Google/Chrome" "$HOME/Library/Application Support/Chromium"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser" "$HOME/Library/Application Support/Microsoft Edge"
  "$HOME/Library/Application Support/Vivaldi"
)
if [[ -n ${TUBEBEAM_BROWSER_DIRS:-} ]]; then
  IFS=: read -r -a extra <<<"$TUBEBEAM_BROWSER_DIRS"
  CANDIDATES+=("${extra[@]}")
fi

installed=0
for root in "${CANDIDATES[@]}"; do
  [[ -d $root ]] || continue
  mkdir -p "$root/NativeMessagingHosts"
  printf '%s\n' "$MANIFEST" >"$root/NativeMessagingHosts/$NAME.json"
  echo "registered: $root/NativeMessagingHosts/$NAME.json"
  installed=$((installed + 1))
done

if (( installed == 0 )); then
  echo "No Chromium-based browser profile directory found. Start the browser once, or pass its config root in TUBEBEAM_BROWSER_DIRS." >&2
  exit 1
fi

echo "extension id: $EXT_ID"
if adb_path=$(TUBEBEAM_ADB= python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import tubebeam_host as h; print(h.ADB or "")' "$HERE"); [[ -n $adb_path ]]; then
  echo "adb: $adb_path"
else
  echo "warning: adb was not found. Install Android platform-tools (e.g. 'sudo pacman -S android-tools', 'apt install adb', 'brew install android-platform-tools')." >&2
fi
echo "Now load the 'chrome' folder as an unpacked extension (chrome://extensions, Developer mode) and open its options."
