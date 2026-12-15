#!/bin/bash
# Ubuntu ships Noto CJK as collections. Canvas needs the separate SC faces.
set -euo pipefail
[[ $EUID == 0 ]]
export DEBIAN_FRONTEND=noninteractive
if ! test -r /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc || ! command -v fc-cache >/dev/null; then
    apt-get -o Acquire::Retries=3 install -y --no-install-recommends fontconfig fonts-noto-cjk
fi
out=/usr/share/fonts/opentype/starspace-studio
install -d -m 0755 "$out"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
if ! /usr/bin/python3 -c 'import fontTools.ttLib' 2>/dev/null; then
    # Only the archive reader is needed. Use the distro's signed package index.
    apt-get -o Acquire::Retries=3 download python3-fonttools
    dpkg-deb -x python3-fonttools_*.deb "$tmp"
    export PYTHONPATH="$tmp/usr/lib/python3/dist-packages"
fi
/usr/bin/python3 - "$out" <<'PY'
from fontTools.ttLib import TTCollection
from pathlib import Path
import sys

for style in ("Sans", "Serif"):
    target = "Noto " + style + " CJK SC"
    collection = TTCollection("/usr/share/fonts/opentype/noto/Noto" + style + "CJK-Regular.ttc", lazy=True)
    face = next(f for f in collection.fonts if f["name"].getDebugName(1) == target)
    face.recalcTimestamp = False
    face.save(Path(sys.argv[1]) / ("Noto" + style + "CJKsc-Regular.otf"))
    collection.close()
PY
chmod 0644 "$out"/Noto*CJKsc-Regular.otf
for file in "$out"/Noto*CJKsc-Regular.otf; do
    fc-query --format '%{lang}' "$file" | grep -w 'zh-cn' >/dev/null
done
fc-cache -f "$out"
