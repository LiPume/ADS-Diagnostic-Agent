#!/usr/bin/env python3
"""Build an independent case library from the actual local product and frozen research inputs."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
from contextlib import closing

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from apollo_environment import SCENE_PROFILES
from apollo_store import VERSION
from server.history import historical
from assets_host import sha256, verify, save


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def inside(root, rel):
    rel = Path(rel)
    if rel.is_absolute() or ".." in rel.parts:
        raise ValueError(f"Invalid asset path {rel}")
    path = (root / rel).resolve(strict=True)
    if not path.is_relative_to(root) or not path.is_file():
        raise ValueError(f"Expected file under {root}: {rel}")
    return path


class Builder:
    def __init__(self, stage, research, cache, public, mount):
        self.stage, self.research, self.cache, self.public = stage, research, cache, public
        self.mount = mount
        self.files, self.scenes, self.history, self.sources = {}, [], {}, {}
        self.sid = ""

    def register(self, rel, expected=None):
        path = self.stage / rel
        if rel not in self.files:
            self.files[rel] = {"bytes": path.stat().st_size, "sha256": sha256(path), "scenes": []}
        row = self.files[rel]
        if expected and row["sha256"] != expected:
            raise ValueError(f"Frozen SHA-256 mismatch: {rel}")
        if self.sid and self.sid not in row["scenes"]:
            row["scenes"].append(self.sid)

    def copy(self, src, rel, expected=None):
        dest = self.stage / rel
        if not dest.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)
        elif self.sources.get(rel) != str(src):
            raise ValueError(f"Conflicting source for {rel}")
        self.sources[rel] = str(src)
        self.register(rel, expected)

    def apollo(self, row):
        sid = self.sid = row["scene_id"]
        record = row["canonical_record"]
        frozen = row["record_sha256"]
        for rel, digest in ((record, frozen), (row["canonical_map_path"], row["canonical_map_sha256"])):
            self.copy(inside(self.research, rel), "research/" + rel, digest)
        prepared = Path(row["canonical_prepared_scene"])
        stl = str(prepared.parent / "offline/stl_results.json")
        self.copy(inside(self.research, stl), "research/" + stl, row["canonical_stl_sha256"])
        if row.get("canonical_signal_history_sha256"):
            rel = str(prepared / "traffic_light_history.json")
            self.copy(inside(self.research, rel), "research/" + rel, row["canonical_signal_history_sha256"])
        if sid == "scene03":
            rel = "reports/hint_failure_study/scene03_followup/clearance.csv"
            self.copy(inside(self.research, rel), "research/" + rel, "93ba6cc175468e6525f081690a40e7204be7c6ba06a2241ea1b355247149e6e3")
        projected = historical(self.research, sid)
        if not projected:
            raise ValueError(f"{sid}: missing verified historical result")
        self.history[sid] = {"record_sha256": frozen, "runs": projected}
        index = f"apollo/{sid}.sqlite"
        src = inside(self.cache, sid + ".sqlite")
        dest = self.stage / index
        dest.parent.mkdir(exist_ok=True)
        with closing(sqlite3.connect(src.as_uri() + "?mode=ro", uri=True)) as source, closing(sqlite3.connect(dest)) as db:
            source.backup(db)
            meta = json.loads(db.execute("SELECT value FROM metadata WHERE key='scene'").fetchone()[0])
            if meta["id"] != sid or meta["record_sha256"] != frozen or meta["schema_version"] != VERSION:
                raise ValueError(f"Index mismatch: {sid}")
            original = db.execute("SELECT value FROM metadata WHERE key='signature'").fetchone()[0]
            before = json.loads(original)
            record_stat = inside(self.research, record).stat()
            if before[1:] != [record_stat.st_size, record_stat.st_mtime_ns, VERSION]:
                raise ValueError(f"{sid}: stale index signature")
            # Rebase only the source pathname. Stored messages, timestamps and archive rows remain intact.
            after = json.dumps([str(self.mount / "research" / record), *before[1:]])
            db.execute("UPDATE metadata SET value=? WHERE key='signature'", (after,))
            db.commit()
            if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                raise ValueError(f"SQLite integrity failed: {sid}")
            message_count = db.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        self.sources[index] = str(src)
        self.register(index)
        rel = f"maps/{sid}.json"
        self.copy(inside(self.cache, rel), "apollo/" + rel)
        config = self.cache / f"{sid}.config.json"
        if config.is_file():
            self.copy(config, "apollo/" + config.name)
        def envpath(sig):
            tag = hashlib.sha256(sig.encode()).hexdigest()[:16]
            return f"env_v1/{sid}-{tag}.json"
        env = inside(self.cache, envpath(original))
        visual = read(env)
        if visual["scene_id"] != sid or not visual["map"]["available"] or not visual.get("motion"):
            raise ValueError(f"Incomplete cached scene environment: {sid}")
        self.copy(env, "apollo/" + envpath(after))
        self.scenes.append({"id": sid, "name": SCENE_PROFILES.get(sid, (meta["name"],))[0],
                            "kind": "apollo", "messages": message_count, "duration_s": meta["duration_s"],
                            "map": row["canonical_map_name"], "stl_rules": len(meta["stl"])})

    def nu(self, row):
        sid = self.sid = row["id"]
        for key in ("videoFile", "metadataFile", "perceptionFile", "telemetryFile", "lidarIndexFile"):
            rel = row[key].lstrip("/")
            self.copy(inside(self.public, rel), "public/" + rel)
        index = Path(row["lidarIndexFile"].lstrip("/"))
        frames = read(self.stage / "public" / index)["frames"]
        if not frames:
            raise ValueError(f"{sid}: empty lidar")
        for frame in frames:
            rel = str(index.parent / frame["file"])
            path = inside(self.public, rel)
            if path.stat().st_size != frame["pointCount"] * 16:
                raise ValueError(f"Point count mismatch: {rel}")
            self.copy(path, "public/" + rel)
        meta = read(self.stage / "public" / row["metadataFile"].lstrip("/"))
        self.scenes.append({"id": sid, "name": row["label"], "kind": "nuscenes", "dataset_scene": meta["sceneName"],
                            "lidar_frames": len(frames), "telemetry_frames": meta["sampleCount"]})

    def generated(self, relative, value):
        save(self.stage / relative, value)
        self.register(relative)

    def build(self, ids):
        canon = read(self.research / "experiments/hint_reproduction/canonical_inputs.json")
        catalog = read(self.public / "scenes.json")
        known = [s["scene_id"] for s in canon["scenes"]] + [s["id"] for s in catalog["scenes"]]
        wanted = set(ids or known)
        if wanted - set(known) or len(set(known)) != len(known):
            raise ValueError(f"Unknown or duplicate scene IDs: {wanted-set(known)}")
        frozen = [s for s in canon["scenes"] if s["scene_id"] in wanted]
        streets = [s for s in catalog["scenes"] if s["id"] in wanted]
        for row in frozen:
            self.apollo(row)
        for row in streets:
            self.nu(row)
        self.sid = ""
        self.generated("public/scenes.json", {**catalog, "scenes": streets,
                      "defaultSceneId": next((s["id"] for s in streets if s["id"] == catalog.get("defaultSceneId")),
                                             streets[0]["id"] if streets else None)})
        self.generated("research/experiments/hint_reproduction/canonical_inputs.json", {**canon, "scenes": frozen})
        self.generated("research/frozen-history.json", self.history)
        # The runtime resolves the read-only Apollo mount even for a roads-only library.
        (self.stage / "apollo").mkdir(exist_ok=True)
        self.generated_manifest()

    def generated_manifest(self):
        for scene in self.scenes:
            matches = [f for f in self.files.values() if scene["id"] in f["scenes"]]
            scene.update(files=len(matches), referenced_bytes=sum(f["bytes"] for f in matches))
        save(self.stage / "manifest.json", {"format": 1, "scenes": self.scenes, "files": self.files})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new private directory; never inside public source control")
    parser.add_argument("--research", type=Path, default=Path(os.getenv("ADS_RESEARCH_ROOT", ROOT.parent)))
    parser.add_argument("--apollo", type=Path, default=Path(os.getenv("ADS_CACHE_DIR", ROOT.parent / "product-v1/.local/apollo")))
    parser.add_argument("--public", type=Path, default=Path(os.getenv("NUSCENES_PUBLIC", ROOT.parent / "product-v1/.local/frontend/public")))
    parser.add_argument("--only", nargs="+", metavar="ID", help="exact IDs in this desired library")
    args = parser.parse_args()
    dest = args.output.resolve()
    if dest.exists():
        parser.error(f"Output already exists: {dest}")
    if not (dest.is_relative_to(ROOT / ".local") or dest.is_relative_to(ROOT / "private-delivery")
            or not dest.is_relative_to(ROOT)):
        parser.error("Place private case data outside the tracked tree")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="asset-build-", dir=dest.parent) as temp:
        bundle = Path(temp) / "bundle"
        bundle.mkdir(mode=0o700)
        builder = Builder(bundle, args.research.resolve(), args.apollo.resolve(), args.public.resolve(),
                          Path("/srv/driveguard/libraries/current"))
        builder.build(args.only)
        verify(bundle)
        inventory = dest.parent / (dest.name + ".sources.json")
        save(inventory, builder.sources)
        inventory.chmod(0o600)
        bundle.rename(dest)
        print(f"{len(builder.scenes)} scenes, {len(builder.files)} verified files, "
              f"{sum(r['bytes'] for r in builder.files.values())} bytes: {dest}")


if __name__ == "__main__":
    main()
