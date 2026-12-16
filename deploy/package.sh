#!/bin/bash
# Assemble the exact checked-out revision, without the runner's configuration or checkout metadata.
set -euo pipefail
export LC_ALL=C
sha=$(git rev-parse --verify HEAD)
[[ $(uname -sm) == "Linux x86_64" && "$sha" =~ ^[0-9a-f]{40}$ ]]
out=${1:?supply destination .tgz}
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
git archive --format=tar "$sha" LICENSE cli shared web admin-web server/src server/package.json \
  server/package-lock.json deploy/admin.cjs scripts/stress-studio.cjs | tar -xf - -C "$tmp"
mkdir -p "$tmp/server/src/services/ali1688-pages"
git archive "$sha" tools/1688-mcp/ali1688/{draft_list,draft_read,offer_fields,offer_form,offer_receipt}.js |
  tar -xf - --strip-components=3 -C "$tmp/server/src/services/ali1688-pages"
printf '%s\n' "$sha" > "$tmp/REVISION"
npm ci --prefix "$tmp/server" --registry=https://registry.npmjs.org/ --include=optional \
  --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --fetch-retries=3
test ! -e "$tmp/server/src/config.json"
test -z "$(find "$tmp" -type l -print -quit)"
(
  cd "$tmp"
  node -e 'require("./server/node_modules/@napi-rs/canvas"); require("./server/src/app")'
  tar --format=gnu --owner=0 --group=0 --sort=name --mtime=@0 -cf - \
    LICENSE REVISION cli shared web admin-web server scripts deploy
) | gzip -n > "$out"
sha256sum "$out"
