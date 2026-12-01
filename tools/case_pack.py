"""Prepare a local demo archive from the 22 installed cases and verified historical projections."""
from __future__ import annotations

import hashlib
import json
import os
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from apollo_store import ApolloStore
from server.history import historical


def build():
    store = ApolloStore()
    public = ROOT / ".local/frontend/public"
    scenes = json.loads((public / "scenes.json").read_text())["scenes"]
    files = {}
    archive_rows = {}
    for num in range(1, 13):
        scene_id = f"scene{num:02}"
        meta = store.scene(scene_id)
        rows = historical(store.root, scene_id)
        if not rows:
            raise ValueError(f"缺少冻结历史 {scene_id}")
        archive_rows[scene_id] = {"record_sha256": meta["record_sha256"], "runs": rows}
        files[f".local/apollo/{scene_id}.sqlite"] = store.cache / (scene_id + ".sqlite")
    for scene in scenes:
        for key in ("metadataFile", "telemetryFile", "perceptionFile", "videoFile", "lidarIndexFile"):
            rel = Path(scene[key].lstrip("/"))
            files[str(Path(".local/frontend/public") / rel)] = public / rel
        rel = Path(scene["lidarIndexFile"].lstrip("/"))
        for frame in json.loads((public / rel).read_text())["frames"]:
            name = rel.parent / frame["file"]
            files[str(Path(".local/frontend/public") / name)] = public / name
    if len(scenes) != 10:
        raise ValueError("nuScenes 场景数与固定版本不一致")
    dest = ROOT / "private-delivery/案例缓存-V1.0.zip"
    dest.parent.mkdir(exist_ok=True)
    temp = dest.with_suffix(".part")
    try:
        with zipfile.ZipFile(temp, "w", compression=zipfile.ZIP_STORED) as bundle:
            for name, src in sorted(files.items()):
                if ".." in Path(name).parts or not src.is_file():
                    raise ValueError(name)
                bundle.write(src, name)
            bundle.writestr(".local/frozen-history.json", json.dumps(archive_rows, ensure_ascii=False, indent=2))
        with zipfile.ZipFile(temp) as check:
            bad = check.testzip()
            if bad:
                raise ValueError(f"CRC 校验失败 {bad}")
        os.replace(temp, dest)
    finally:
        temp.unlink(missing_ok=True)
    with dest.open("rb") as data:
        print(dest.name, dest.stat().st_size, hashlib.file_digest(data, "sha256").hexdigest())


if __name__ == "__main__":
    build()
