"""Source capabilities from the installed assets, shared by scene management and replay."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path


def _file(root: Path, value: str) -> Path:
    if ".." in Path(value).parts or not value:
        raise ValueError("场景资源路径无效。")
    return root / value.lstrip("/")


@lru_cache(maxsize=32)
def _info(path: Path, size: int, mtime_ns: int):
    return json.loads(path.read_text(encoding="utf-8"))


def _load(path: Path):
    s = path.stat()
    return _info(path, s.st_size, s.st_mtime_ns)


def scenes(public: Path) -> list[dict]:
    entries = _load(public / "scenes.json")["scenes"]
    result = []
    for row in entries:
        assets = {
            key: _file(public, row[key])
            for key in (
                "videoFile",
                "lidarIndexFile",
                "perceptionFile",
                "telemetryFile",
                "metadataFile",
            )
        }
        present = {k: p.is_file() for k, p in assets.items()}
        metadata = _load(assets["metadataFile"]) if present["metadataFile"] else {}
        telemetry = _load(assets["telemetryFile"]) if present["telemetryFile"] else []
        lidar_available = False
        if present["lidarIndexFile"]:
            index = assets["lidarIndexFile"]
            frames = _load(index).get("frames") or []
            lidar_available = bool(frames) and all(
                _file(index.parent, f["file"]).is_file() for f in frames
            )
        present["lidarIndexFile"] = lidar_available
        times = [t["time"] for t in telemetry if isinstance(t.get("time"), (int, float))]
        result.append(
            dict(
                id=row["id"],
                name=row["label"],
                source="nuscenes",
                duration_s=max(times) - min(times) if times else None,
                capabilities=dict(
                    has_video=present["videoFile"], has_lidar=lidar_available, has_ads_modules=False
                ),
                integrity="complete"
                if all(present.values())
                else "partial"
                if any(present.values())
                else "unavailable",
                assets=present,
                field_provenance=metadata.get("fieldProvenance", {}),
                telemetry_frames=len(telemetry),
            )
        )
    return result
