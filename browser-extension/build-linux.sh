#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
WORKSPACE="$(cd -- "$REPO_DIR/../.." && pwd)"
EXT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/ultron-tabs" && pwd)"
HOME_DIR="$(cd -- "$REPO_DIR/.." && pwd)/ultron-home"
TOKEN_FILE="$HOME_DIR/browser-bridge-token"
OUT_DIR="$WORKSPACE/outputs/browser-extension"

browser="${1:-}"
if [[ "$browser" != "chrome" && "$browser" != "firefox" ]]; then
  echo "Usage: $0 chrome|firefox" >&2
  exit 2
fi
if [[ ! -s "$TOKEN_FILE" ]]; then
  echo "Start Ultron once to initialize the private bridge token." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"
build="$OUT_DIR/ultron-tabs-$browser"
rm -rf "$build"
mkdir -m 700 "$build"
cp "$EXT_DIR/background.js" "$build/background.js"
cp "$EXT_DIR/manifest.$browser.json" "$build/manifest.json"
token="$(<"$TOKEN_FILE")"
printf 'const ULTRON_BRIDGE_TOKEN = "%s";\n' "$token" > "$build/config.js"
python3 - "$build/manifest.json" "$build/background.js" "$build/config.js" <<'PY'
import json, pathlib, sys
manifest_path, background_path, config_path = map(pathlib.Path, sys.argv[1:])
manifest = json.loads(manifest_path.read_text())
if "service_worker" in manifest["background"]:
    worker = background_path.with_name("service-worker.js")
    worker.write_text(f'importScripts("{config_path.name}", "{background_path.name}");\n')
    manifest["background"]["service_worker"] = worker.name
else:
    manifest["background"]["scripts"] = [config_path.name, background_path.name]
manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
PY
zip_path="$OUT_DIR/ultron-tabs-$browser.zip"
rm -f "$zip_path"
(cd "$build" && zip -q -9 -r "$zip_path" .)
chmod 600 "$zip_path"
echo "Built $zip_path"
