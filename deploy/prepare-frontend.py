"""Adapt asset roots in a fresh production build of the original frontend."""
import re
import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve()
public = root / "public"
if not (root / "src/product/ProductRoot.tsx").is_file() or root.name != "frontend":
    raise SystemExit("Expected a generated frontend")
if any(not path.is_file() for path in public.iterdir()):
    raise SystemExit("Use a fresh build tree without case directories")

art = ("driveguard-mark.png", "closing-brand-art.png", "closing-road-no-tree.webp",
       "terrain-fallback.webp", "favicon.svg")
for path in [root / "index.html", *(root / "src").rglob("*")]:
    if path.suffix not in {".html", ".tsx", ".ts", ".css"}:
        continue
    source = path.read_text()
    for name in art:
        source = source.replace("/" + name, "/driveguard/intro/" + name)
    if path == root / "src/App.tsx":
        # Only the two original showcase videos are public. Replay still uses the protected case root.
        showcase = 'src="/sample.mp4"'
        if source.count(showcase) != 2:
            raise SystemExit("Review the original showcase video mounts")
        source = source.replace(showcase, 'src="/driveguard/intro/road.mp4"')
    source = re.sub(r'''(["'])/(sample\.mp4|telemetry\.json|perception\.json|dataset-meta\.json|scenes\.json)\1''',
                    r'\1/driveguard/\2\1', source)
    path.write_text(source)
