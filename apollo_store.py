"""Build and query atomic, disk-backed Apollo replay indexes; no model calls."""
from __future__ import annotations

import argparse
import contextlib
import csv
import fcntl
import hashlib
import json
import math
import os
import re
import sqlite3
import tempfile
import time
import zlib
from collections import Counter
from pathlib import Path

from apollo_decode import EXTRA_TOPICS, TOPICS, field, header_bytes, project

VERSION = 5
BASE = Path(__file__).resolve().parent
NS = 1_000_000_000
KINDS = {topic: kind for kind, topic in TOPICS.items()}
ALL_KINDS = {**KINDS, **{topic: kind for kind, topic in EXTRA_TOPICS.items()}}
INPUT_KIND = {"control": ("planning", "debug.input_debug.trajectory_header"),
              "planning": ("prediction", "debug.planning_data.prediction_header")}
BENCHMARK_EGO_GEOMETRY = {"length": 4.7, "width": 2.06, "rear_axle_offset": 2.697298 / 2, "source": "benchmark_vehicle_spec"}


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def pack(data):
    return zlib.compress(json.dumps(data, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode(), 1)


def payload(row):
    return json.loads(zlib.decompress(row["payload"]))


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def compact_message(row, start_ns):
    return {"topic": TOPICS[row["kind"]], "seq": row["seq"], "record_ns": str(row["ns"]),
            "t_s": (row["ns"] - start_ns) / NS, "header_s": row["stamp"]}


def valid_time(t):
    t = float(t)
    if not math.isfinite(t):
        raise ValueError("时间须为有限数值")
    return t


class ApolloStore:
    def __init__(self, cache_dir=None, research_root=None, builtin_dir=None):
        self.builtin = Path(builtin_dir).resolve(strict=True) if builtin_dir else None
        self.root = Path(research_root or os.getenv("ADS_RESEARCH_ROOT") or BASE.parent).resolve()
        self.cache = Path(cache_dir or os.getenv("ADS_CACHE_DIR") or BASE / ".local/apollo").resolve()
        self.cache.mkdir(parents=True, exist_ok=True)

    def _file(self, scene_id):
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}", scene_id):
            raise ValueError("无效场景编号")
        name = scene_id + ".sqlite"
        if self.builtin and (self.builtin / name).is_file():
            return self.builtin / name
        return self.cache / name

    def _require_writable(self, scene_id):
        file = self._file(scene_id)
        if file.parent != self.cache:
            raise ValueError("已安装的内置案例为只读。")
        return file

    def portable_map(self, scene_id):
        return self._file(scene_id).parent / "maps" / f"{scene_id}.json"

    @contextlib.contextmanager
    def _connection(self, scene_id):
        file = self._file(scene_id)
        if not file.is_file():
            raise KeyError(scene_id)
        with contextlib.closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            yield db

    def catalog(self):
        file = self.root / "experiments/hint_reproduction/canonical_inputs.json"
        if not file.exists():
            return {}
        data = load_json(file)
        if data.get("input_revision") != "hint-canonical-v3":
            raise ValueError("无法识别冻结输入版本")
        return {s["scene_id"]: s for s in data["scenes"]}

    @staticmethod
    def _metadata(db):
        return json.loads(db.execute("select value from metadata where key='scene'").fetchone()[0])

    def metadata(self, scene_id):
        with self._connection(scene_id) as db:
            return self._metadata(db)

    def scene(self, scene_id):
        info = self.metadata(scene_id)
        # Historical model output is fetched only for the scene details view.
        if info["record_revision"] == "hint-canonical-v3":
            from server.history import historical, projected_history
            rows = (projected_history(self.root / "frozen-history.json", scene_id, info["record_sha256"])
                    if self.builtin else historical(self.root, scene_id))
            if rows:
                info["historical"] = rows[0]
        return info

    def list_scenes(self):
        directories = [self.cache, self.builtin] if self.builtin else [self.cache]
        ids = {file.stem for directory in directories for file in directory.glob("*.sqlite")}
        return [self.metadata(scene_id) for scene_id in sorted(ids)]

    def build(self, record, scene_id, progress=None, cancel=None):
        """Progress receives fractions; cancellation raises InterruptedError before publication."""
        file = self._require_writable(scene_id)
        record = Path(record).resolve(strict=True)
        if not record.is_file():
            raise ValueError("输入必须为普通文件")
        entry = self.catalog().get(scene_id)
        if entry and record != (self.root / entry["canonical_record"]).resolve():
            raise ValueError("内置场景编号只接受冻结清单中的 Record")
        with (self.cache / (scene_id + ".lock")).open("a") as lock:
            while True:
                if cancel and cancel():
                    raise InterruptedError("导入已取消")
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    time.sleep(0.1)
            fp = record.stat()
            signature = [str(record), fp.st_size, fp.st_mtime_ns, VERSION]
            if file.exists():
                with self._connection(scene_id) as db:
                    previous = json.loads(db.execute("select value from metadata where key='signature'").fetchone()[0])
                    if previous == signature:
                        if progress:
                            progress(1.0)
                        return self.scene(scene_id)
                if not entry and previous[:3] != signature[:3]:
                    raise ValueError("场景编号已用于其他文件，请使用新编号")
            sha = digest(record)
            if entry and sha != entry["record_sha256"]:
                raise ValueError("Record 校验和与冻结清单不符")
            with tempfile.NamedTemporaryFile(dir=self.cache, suffix=".building") as temp:
                with contextlib.closing(sqlite3.connect(temp.name)) as db:
                    info = self._populate(db, scene_id, record, sha, entry, progress, cancel)
                    if (record.stat().st_size, record.stat().st_mtime_ns) != tuple(signature[1:3]):
                        raise ValueError("构建期间 Record 已改变")
                    db.executemany("insert into metadata values (?,?)", [
                        ("signature", json.dumps(signature)), ("scene", json.dumps(info, ensure_ascii=False))])
                    db.commit()
                if cancel and cancel():
                    raise InterruptedError("导入已取消")
                # Keep the named temporary file alive; link a complete inode, then atomically swap.
                staged = Path(temp.name + ".ready")
                os.link(temp.name, staged)
                try:
                    os.replace(staged, file)
                finally:
                    staged.unlink(missing_ok=True)
            if progress:
                progress(1.0)
            return info

    def _populate(self, db, scene_id, record, sha, entry, progress, cancel):
        from cyber_record.record import Record
        db.executescript("""
        PRAGMA journal_mode=OFF;
        CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, kind TEXT, ns INTEGER, stamp REAL, seq INTEGER,
          header BLOB, receipt BLOB, payload BLOB);
        CREATE TABLE observations(target INTEGER, stamp REAL, ns INTEGER, x REAL, y REAL);
        CREATE TABLE events(ns INTEGER, module TEXT, title TEXT, detail TEXT, source TEXT, target INTEGER);
        CREATE TABLE clearance(target INTEGER, ns INTEGER, actual REAL, planned REAL, predicted REAL);
        """)
        ids = Counter()
        counts = Counter()
        advances = set()
        with Record(str(record), mode="r") as reader:
            start, end = reader.get_start_time(), reader.get_end_time()
            topics = {v.name: int(v.message_number) for v in reader.get_channel_cache()}
            total = sum(topics.get(t, 0) for t in KINDS)
            if not total or end < start:
                raise ValueError("Record 没有可读取的 Apollo 回放话题")
            read_topics = [t for t in ALL_KINDS if topics.get(t, 0) > 0]
            for i, (topic, m, ns) in enumerate(reader.read_messages(read_topics)):
                if i % 250 == 0:
                    if cancel and cancel():
                        raise InterruptedError("导入已取消")
                    if progress:
                        progress(min(.96, i / max(1, total) * .96))
                kind = ALL_KINDS[topic]
                if topic in KINDS:
                    counts[topic] += 1
                seq, stamp = field(m, "header.sequence_num"), field(m, "header.timestamp_sec")
                data = project(kind, m)
                header = header_bytes(m, "header") if kind in ("prediction", "planning") else None
                receipt = header_bytes(m, INPUT_KIND[kind][1]) if kind in INPUT_KIND else None
                db.execute("insert into messages(kind,ns,stamp,seq,header,receipt,payload) values(?,?,?,?,?,?,?)",
                           (kind, ns, stamp, seq, header, receipt, pack(data)))
                if kind == "objects":
                    for obj in data["items"]:
                        oid = obj["id"]
                        if oid is None:
                            continue
                        ids[oid] += 1
                        if None not in (stamp, obj["x"], obj["y"]):
                            db.execute("insert into observations values(?,?,?,?,?)", (oid, stamp, ns, obj["x"], obj["y"]))
                elif kind == "planning":
                    stops = {(r["id"], r["object_name"]) for r in data["decisions"] if r["action"] == "STOP"}
                    for oid, label in advances - stops:
                        db.execute("insert into events values(?,?,?,?,?,?)", (ns,"Planning","本条规划未再发布此前的 STOP",
                                   f"对象 {label}，Planning #{seq}；仅比较相邻规划发布。", "record_decision_change", oid))
                    advances = stops
        if any(counts[t] != n for t, n in topics.items() if t in KINDS):
            raise ValueError("解码数与 Record 通道索引不一致")
        db.executescript("""
        CREATE INDEX message_time ON messages(kind,ns,id);
        CREATE INDEX message_identity ON messages(kind,header) WHERE header IS NOT NULL;
        CREATE INDEX observed_time ON observations(target,stamp);
        CREATE INDEX event_time ON events(ns);
        CREATE INDEX clearance_time ON clearance(target,ns);
        """)
        stl = []
        if entry:
            stl = self._archives(db, scene_id, entry, start)
        events = [{"t_s": (n-start)/NS, "module": m, "title": title, "detail": detail, "source": source, "target_id": target}
                  for n,m,title,detail,source,target in db.execute("select * from events order by ns")]
        missing = [t for t in TOPICS.values() if not counts[t]]
        first_ego = db.execute("select min(ns) from messages where kind='ego'").fetchone()[0]
        return {"id": scene_id, "name": ("Apollo Scene " + scene_id[5:]) if entry else record.name,
                "source": "apollo", "ready": True, "filename": record.name, "size_bytes": record.stat().st_size,
                "record_sha256": sha, "start_ns": str(start), "end_ns": str(end), "duration_s": (end-start)/NS,
                "first_ego_s": (first_ego-start)/NS if first_ego is not None else None,
                "capabilities": {"has_video": False, "has_lidar": False, "has_ads_modules":
                                 any(counts[TOPICS[k]] for k in ("prediction","planning","control"))},
                "topics": topics, "indexed_topics": dict(counts), "targets": sorted(ids),
                "missing_topics": missing, "stl": stl, "events": events, "historical": None,
                "schema_version": VERSION, "record_revision": "hint-canonical-v3" if entry else "user_import",
                "completeness": "缺少 " + "、".join(missing) if missing else "六个回放话题均有消息"}

    def _archives(self, db, scene_id, entry, start):
        prepared = self.root / entry["canonical_prepared_scene"]
        source = prepared.parent / "offline/stl_results.json"
        stl = []
        if source.exists() and digest(source) == entry["canonical_stl_sha256"]:
            for rule in load_json(source)["results"]:
                result = rule.get("result") or {}
                ns = result.get("first_violation_timestamp")
                stl.append({"name": rule["specification_name"], "kind": rule.get("kind"), "status": rule.get("status"),
                            "violated": result.get("is_violated"), "robustness": result.get("robustness"),
                            "t_s": (int(ns)-start)/NS if ns is not None else None})
                if result.get("is_violated") and ns is not None and rule.get("kind") == "safety_rule":
                    db.execute("insert into events values(?,?,?,?,?,NULL)", (int(ns), "STL", rule["specification_name"],
                        "冻结监测结果中的首次违反；数值为该规约的鲁棒度 " + str(result.get("robustness")), "archived_stl"))
        # An archived geometric series is bound to exactly one frozen input/target.
        # Only matching acquisition stamps are admitted to the interactive index.
        clearance = self.root / "reports/hint_failure_study/scene03_followup/clearance.csv"
        if scene_id == "scene03" and clearance.is_file():
            if digest(clearance) != "93ba6cc175468e6525f081690a40e7204be7c6ba06a2241ea1b355247149e6e3":
                raise ValueError("既有逐帧净空序列指纹已改变")
            with clearance.open(newline="", encoding="utf-8") as stream:
                rows = csv.DictReader(stream)
                for row in rows:
                    if not row.get("x428"):
                        continue
                    ns = int(row["record_ns"])
                    obs = db.execute("select x,y from observations where target=428 and stamp=? and ns=?",
                                     (float(row["perception_sim_s"]),ns)).fetchone()
                    if not obs or not all(math.isclose(float(row[k]), obs[i], abs_tol=1e-8) for i,k in enumerate(("x428","y428"))):
                        raise ValueError("冻结净空表与同帧目标位置不一致")
                    values = [float(row[k]) if row[k] else None for k in ("actual_m","planned_m","plan_vs_predicted_m")]
                    db.execute("insert into clearance values(?,?,?,?,?)", (428,ns,*values))
        return stl

    def has_portable_map(self, scene_id: str) -> bool:
        return self.portable_map(scene_id).is_file()

    def _config_file(self, scene_id: str) -> Path:
        return self._file(scene_id).parent / f"{scene_id}.config.json"

    def get_scene_geometry(self, scene_id: str, system_settings: dict | None = None) -> dict | None:
        cfg_file = self._config_file(scene_id)
        if cfg_file.is_file():
            try:
                cfg = load_json(cfg_file)
                geo = cfg.get("ego_geometry")
                if isinstance(geo, dict) and geo.get("length") and geo.get("width"):
                    return {
                        "length": float(geo["length"]),
                        "width": float(geo["width"]),
                        "rear_axle_offset": float(geo.get("rear_axle_offset") or 0.0),
                        "source": "scene_config",
                    }
            except (OSError, ValueError, TypeError):
                pass
        meta = self.metadata(scene_id)
        if meta.get("record_revision") == "hint-canonical-v3":
            return dict(BENCHMARK_EGO_GEOMETRY)
        if system_settings:
            length = system_settings.get("default_ego_length_m")
            width = system_settings.get("default_ego_width_m")
            offset = system_settings.get("default_ego_rear_axle_offset_m")
            if length and width:
                return {
                    "length": float(length),
                    "width": float(width),
                    "rear_axle_offset": float(offset or 0.0),
                    "source": "system_settings",
                }
        return None

    def save_scene_geometry(
        self, scene_id: str, length: float | None, width: float | None, rear_axle_offset: float | None = 0.0
    ) -> dict | None:
        self._require_writable(scene_id)
        self.metadata(scene_id)
        cfg_file = self._config_file(scene_id)
        cfg = load_json(cfg_file) if cfg_file.is_file() else {}
        if length is None or width is None:
            cfg.pop("ego_geometry", None)
            if cfg:
                cfg_file.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
            else:
                cfg_file.unlink(missing_ok=True)
            return None
        if not (0.5 <= float(length) <= 25.0 and 0.5 <= float(width) <= 25.0):
            raise ValueError("车身长宽须在 0.5 至 25.0 米之间。")
        offset_val = float(rear_axle_offset or 0.0)
        if not -3.0 <= offset_val <= 5.0:
            raise ValueError("后轴偏置须在 -3.0 至 5.0 米之间。")
        geo = {
            "length": round(float(length), 4),
            "width": round(float(width), 4),
            "rear_axle_offset": round(offset_val, 4),
            "source": "scene_config",
        }
        cfg["ego_geometry"] = geo
        cfg_file.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        return geo

    def save_scene_map(self, scene_id: str, raw_map: dict, map_name: str = "custom_hd_map") -> dict:
        from apollo_environment import extract_local_map

        self._require_writable(scene_id)
        if not isinstance(raw_map, dict) or not raw_map.get("lane"):
            raise ValueError("高精地图 JSON 须包含有效的 lane 车道数组。")
        env = self.environment(scene_id)
        bounds_obj = env.get("bounds") or {}
        bounds = (
            float(bounds_obj.get("min_x", -200.0)),
            float(bounds_obj.get("min_y", -200.0)),
            float(bounds_obj.get("max_x", 200.0)),
            float(bounds_obj.get("max_y", 200.0)),
        )
        extracted = extract_local_map(raw_map, map_name, bounds)
        if not extracted.get("available"):
            raise ValueError("上传地图在当前日志轨迹附近（±220m）未匹配到有效车道。")
        maps_dir = self.cache / "maps"
        maps_dir.mkdir(parents=True, exist_ok=True)
        (maps_dir / f"{scene_id}.json").write_text(
            json.dumps(extracted, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        env_dir = self.cache / "env_v1"
        if env_dir.is_dir():
            for old in env_dir.glob(f"{scene_id}-*.json"):
                old.unlink(missing_ok=True)
        return extracted

    def frame(self, scene_id, t_s, ego_geometry=None):
        from apollo_views import replay
        with self._connection(scene_id) as db:
            info = self._metadata(db)
            t_s = valid_time(t_s)
            if not 0 <= t_s <= info["duration_s"]:
                raise ValueError("回放时间越界")
            geo = ego_geometry if ego_geometry is not None else self.get_scene_geometry(scene_id)
            return replay(db, info, t_s, ego_geometry=geo)

    def environment(self, scene_id):
        from apollo_environment import build_environment
        return build_environment(self, scene_id)

    def analyze(self, scene_id, start_s, end_s, target_id=None, ego_geometry=None):
        from apollo_views import analyze_window
        with self._connection(scene_id) as db:
            info = self._metadata(db)
            start_s, end_s = valid_time(start_s), valid_time(end_s)
            if not 0 <= start_s <= end_s <= info["duration_s"] + 1e-9:
                raise ValueError("分析窗口越界或顺序无效")
            if target_id is not None and int(target_id) not in info["targets"]:
                raise ValueError("目标不在场景中")
            geo = ego_geometry if ego_geometry is not None else self.get_scene_geometry(scene_id)
            return analyze_window(
                db,
                info,
                start_s,
                end_s,
                int(target_id) if target_id is not None else None,
                ego_geometry=geo,
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--research-root", type=Path)
    commands = parser.add_subparsers(dest="action", required=True)
    build = commands.add_parser("build-all")
    build.add_argument("ids", nargs="*")
    single = commands.add_parser("import")
    single.add_argument("record", type=Path)
    single.add_argument("id")
    args = parser.parse_args()
    store = ApolloStore(args.cache, args.research_root)
    catalog = store.catalog()
    if args.action == "build-all" and not catalog:
        parser.error("缺少冻结输入清单，请设置 ADS_RESEARCH_ROOT")
    records = ([(sid,store.root/catalog[sid]["canonical_record"]) for sid in (args.ids or catalog)]
               if args.action == "build-all" else [(args.id,args.record)])
    for sid, record in records:
        t = time.monotonic()
        info = store.build(record,sid)
        print(f"{sid}  {info['duration_s']:.3f} s  {sum(info['indexed_topics'].values())} messages  {time.monotonic()-t:.2f} s", flush=True)


if __name__ == "__main__":
    main()
