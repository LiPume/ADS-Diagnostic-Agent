"""Install locally licensed nuScenes replay assets according to the pinned manifest."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile

BASE = Path(__file__).resolve().parents[1]
PUBLIC = BASE / ".local/frontend/public"


def confined(root: Path, relative: str) -> Path:
    path = (root / relative.lstrip("/")).resolve()
    if not path.is_relative_to(root) or ".." in Path(relative).parts:
        raise ValueError(f"资源越出数据目录 {relative}")
    return path


def install(source: Path, public: Path = PUBLIC) -> dict[str, int]:
    source = source.resolve(strict=True)
    public = public.resolve()
    upstream = Path(os.getenv("AUTODRIVE_ROOT", BASE / "upstream"))
    manifest = json.loads((upstream / "frontend/public/scenes.json").read_text())
    files = set()
    frame_count = 0
    for scene in manifest["scenes"]:
        for key in ("metadataFile", "telemetryFile", "perceptionFile", "videoFile", "lidarIndexFile"):
            files.add(scene[key].lstrip("/"))
        index = scene["lidarIndexFile"].lstrip("/")
        frames = json.loads(confined(source, index).read_text())["frames"]
        if not frames:
            raise ValueError(f"{scene['id']} 点云索引为空")
        frame_count += len(frames)
        for frame in frames:
            frame_path = str(Path(index).parent / frame["file"])
            if confined(source, frame_path).stat().st_size != frame["pointCount"] * 16:
                raise ValueError(f"点云大小与 xyzI float32 索引不符 {frame_path}")
            files.add(frame_path)

    for relative in sorted(files):
        src = confined(source, relative)
        if not src.is_file() or src.stat().st_size == 0:
            raise ValueError(f"缺少场景资源 {relative}")
    for relative in sorted(files):
        src, dest = confined(source, relative), confined(public, relative)
        if dest.is_file() and (dest.stat().st_size, dest.stat().st_mtime_ns) == (src.stat().st_size, src.stat().st_mtime_ns):
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as staged:
            tmp = Path(staged.name)
        try:
            shutil.copy2(src, tmp)
            tmp.replace(dest)
        finally:
            tmp.unlink(missing_ok=True)
    return {"scenes": len(manifest["scenes"]), "lidar_timepoints": frame_count, "files": len(files)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="已合法取得的 Autodrive frontend/public 目录")
    print(json.dumps(install(parser.parse_args().source)))
