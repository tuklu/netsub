#!/usr/bin/env bash
# Builds the release, then:
#   dist/netsub-<version>.zip  for the Chrome Web Store
#   dist/netsub-<version>.crx  signed with a local key, for GitHub releases
# The CRX key fixes the extension ID. Keep it out of the repo and back it up.
set -euo pipefail

cd "$(dirname "$0")/.."

version=$(bun -e 'console.log(require("./extension/manifest.json").version)')
zip_path="dist/netsub-${version}.zip"
crx_path="dist/netsub-${version}.crx"
crx_key="${NETSUB_CRX_KEY:-$HOME/.config/netsub/crx-key.pem}"
chrome_bin="${CHROME_BIN:-chromium}"

rm -rf extension/build "$zip_path" "$crx_path"
bun run build

if grep -q 'IS_DEV_BUILD = !0\|IS_DEV_BUILD = true' extension/build/*.js; then
  echo "release build still has the dev flag set" >&2
  exit 1
fi

mkdir -p dist
(cd extension && zip -qr -X "../${zip_path}" . -x '.*')
echo "${zip_path}"

if [[ ! -f "$crx_key" ]]; then
  mkdir -p "$(dirname "$crx_key")"
  (umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$crx_key" 2>/dev/null)
  echo "created CRX signing key at ${crx_key}; back it up, losing it changes the extension ID" >&2
fi

# Chrome writes <dir>.crx next to the packed directory.
"$chrome_bin" --headless=new --no-first-run --pack-extension="$PWD/extension" --pack-extension-key="$crx_key" >/dev/null 2>&1
mv extension.crx "$crx_path"
chmod 644 "$crx_path"
echo "${crx_path}"
