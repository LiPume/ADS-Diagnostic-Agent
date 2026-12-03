"""Prepare a deployment-only frontend tree. Omit third-party imagery pending clearance."""
import re
import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve()
public = root / "public"
# Called only on a freshly materialized, dedicated build tree.
if not (root / "src/product/ProductRoot.tsx").is_file() or root.name != "frontend":
    raise SystemExit("Expected a generated frontend")
assets = sorted(p.name for p in public.iterdir())
if any(not (public / name).is_file() for name in assets):
    raise SystemExit("Build tree contains installed case media; use a fresh isolated build directory")
image_names = [name for name in assets if Path(name).suffix in (".png", ".webp", ".svg")]
blank = "data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27/%3E"
sources = [root / "index.html", *(root / "src").rglob("*")]
for file in sources:
    if file.suffix not in {".html", ".tsx", ".ts", ".css"}:
        continue
    source = file.read_text()
    for name in image_names:
        source = source.replace("/" + name, blank)
    # Upstream and product sample assets are fetched through the same protected mount.
    source = re.sub(r'(["\'])/(sample\.mp4|telemetry\.json|perception\.json|dataset-meta\.json|scenes\.json)\1',
                    r'\1/driveguard/\2\1', source)
    file.write_text(source)
for name in image_names:
    (public / name).unlink()
