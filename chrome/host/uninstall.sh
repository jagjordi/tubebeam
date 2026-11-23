#!/usr/bin/env bash
# Removes the TubeBeam native messaging registration written by install.sh.
set -euo pipefail
NAME=dev.tubebeam.host
removed=0
while IFS= read -r -d '' f; do
  rm -f -- "$f"; echo "removed: $f"; removed=$((removed + 1))
done < <(find "$HOME/.config" "$HOME/.var/app" "$HOME/Library/Application Support" -maxdepth 6 -path '*NativeMessagingHosts/'"$NAME"'.json' -print0 2>/dev/null)
(( removed > 0 )) || echo "nothing to remove"
