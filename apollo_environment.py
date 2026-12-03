"""Extract verified HD map geometry, 60fps-ready motion tracks, and non-leaking scene profiles."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path

from shapely.geometry import LineString, MultiLineString, Polygon, box

from apollo_store import NS, payload

MAP_LABELS = {
    "lanechange": "双车道直道",
    "merging": "合流匝道",
    "crossing_yield": "让行交叉口",
    "traffic_light": "信号灯交叉口",
    "carla_town01": "城区路网",
    "crossing_stop": "停牌交叉口",
    "carla_town04": "多车道干线",
}

# Scene titles and summaries are strictly derived from observable road topology,
# recorded vehicle motion, obstacle counts, and published planning decision kinds.
# Hidden fault-injection configurations and ground-truth labels are never read here.
SCENE_PROFILES: dict[str, tuple[str, str]] = {
    "scene01": ("Scene 01 · 双车道超车变道", "双车道直道长距离跟驰与变道通行，记录包含对前车的停车、让行、绕行与超车决策。"),
    "scene02": ("Scene 02 · 双车道跟停驻车", "双车道直道接近前方车辆并减速驻停，适合复核长时段驻车规划与控制状态。"),
    "scene03": ("Scene 03 · 双车道绕障与邻道会车", "双车道直道存在本道与邻道静止车辆及邻道动态来车，涉及连续左右绕行与预测跟踪。"),
    "scene04": ("Scene 04 · 匝道汇入双车交互", "合流匝道汇入口低速通行场景，自车与主线两辆目标车存在近距速度与分类交互。"),
    "scene05": ("Scene 05 · 让行路口双车通行", "无信号让行控制交叉口，自车通过路口期间与横向两辆目标车动态会车。"),
    "scene06": ("Scene 06 · 信号灯路口接近通行", "信号灯控制交叉口接近与制动过程，含红绿灯感知通道与路口前车观测。"),
    "scene07": ("Scene 07 · 城区密集车流起步", "城区多路口复杂路网，周边存在百余个感知目标，记录包含跟车与局部微调绕行。"),
    "scene08": ("Scene 08 · 停牌路口接近通行", "停牌控制交叉口接近与通过过程，记录中无带编号动态障碍物，可检验纯路径与控制执行。"),
    "scene09": ("Scene 09 · 高速环路双车巡航", "多车道环路长距离巡航场景，观测到两辆邻近车辆，可用于核查轨迹连续性与控制输入。"),
    "scene10": ("Scene 10 · 多车道高速跟车调节", "多车道干线高速跟驰前车过程，包含明显的规划目标速度变化与纵向控制跟踪。"),
    "scene11": ("Scene 11 · 多车道环路单车跟行", "多车道环路持续行驶近 47 秒，自车与前方单车保持同向运动与距离演化。"),
    "scene12": ("Scene 12 · 多车道低速右侧绕行", "多车道干线低速接近前方车辆，记录包含右侧绕行与停车动作切换。"),
}


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _curve_points(curve: dict | None) -> list[tuple[float, float]]:
    if not curve:
        return []
    pts: list[tuple[float, float]] = []
    for seg in curve.get("segment") or []:
        line = seg.get("line_segment") or seg.get("lineSegment") or {}
        for p in line.get("point") or []:
            x, y = p.get("x"), p.get("y")
            if isinstance(x, (int, float)) and isinstance(y, (int, float)):
                pt = (float(x), float(y))
                if not pts or math.hypot(pt[0] - pts[-1][0], pt[1] - pts[-1][1]) > 1e-4:
                    pts.append(pt)
    return pts


def _clip_polyline(pts: list[tuple[float, float]], region: Polygon) -> list[list[list[float]]]:
    if len(pts) < 2:
        return []
    geom = LineString(pts)
    if not geom.intersects(region):
        return []
    clipped = geom.intersection(region)
    lines = (
        [clipped]
        if isinstance(clipped, LineString)
        else list(clipped.geoms)
        if isinstance(clipped, MultiLineString)
        else []
    )
    out: list[list[list[float]]] = []
    for line in lines:
        coords = list(line.coords)
        if len(coords) < 2:
            continue
        stride = max(1, math.ceil(len(coords) / 96))
        sampled = coords[::stride]
        if sampled[-1] != coords[-1]:
            sampled.append(coords[-1])
        out.append([[round(x, 3), round(y, 3)] for x, y in sampled])
    return out


def _boundary_kind(boundary: dict | None) -> str:
    if not boundary:
        return "UNKNOWN"
    if boundary.get("virtual"):
        return "VIRTUAL"
    types = boundary.get("boundary_type") or boundary.get("boundaryType") or []
    if types and isinstance(types[0], dict):
        names = types[0].get("types") or []
        if names:
            return str(names[0])
    return "UNKNOWN"


def extract_local_map(raw_map: dict, map_name: str, bounds: tuple[float, float, float, float]) -> dict:
    min_x, min_y, max_x, max_y = bounds
    margin = 220.0
    region = box(min_x - margin, min_y - margin, max_x + margin, max_y + margin)

    lanes = []
    for lane in raw_map.get("lane") or []:
        lid = (lane.get("id") or {}).get("id") or ""
        center_pts = _curve_points(lane.get("central_curve") or lane.get("centralCurve"))
        center_Polylines = _clip_polyline(center_pts, region)
        if not center_Polylines:
            continue
        left_b = lane.get("left_boundary") or lane.get("leftBoundary")
        right_b = lane.get("right_boundary") or lane.get("rightBoundary")
        left_lines = _clip_polyline(_curve_points((left_b or {}).get("curve")), region)
        right_lines = _clip_polyline(_curve_points((right_b or {}).get("curve")), region)
        lanes.append(
            {
                "id": lid,
                "turn": lane.get("turn") or "NO_TURN",
                "center": center_Polylines,
                "left": left_lines,
                "left_type": _boundary_kind(left_b),
                "right": right_lines,
                "right_type": _boundary_kind(right_b),
            }
        )

    roads = []
    for road in raw_map.get("road") or []:
        rid = (road.get("id") or {}).get("id") or ""
        for sec in road.get("section") or []:
            outer = ((sec.get("boundary") or {}).get("outer_polygon") or {})
            edges = []
            for edge in outer.get("edge") or []:
                clipped = _clip_polyline(_curve_points(edge.get("curve")), region)
                edges.extend(clipped)
            if edges:
                roads.append({"id": rid, "edges": edges, "edge_types": [e.get("type") for e in (outer.get("edge") or [])]})

    def _polygons(items: list[dict]) -> list[dict]:
        out = []
        for item in items:
            iid = (item.get("id") or {}).get("id") or ""
            pts = [
                (float(p["x"]), float(p["y"]))
                for p in ((item.get("polygon") or {}).get("point") or [])
                if "x" in p and "y" in p
            ]
            if len(pts) < 3:
                continue
            poly = Polygon(pts)
            if not poly.is_valid:
                poly = poly.buffer(0)
            if poly.is_empty or not poly.intersects(region):
                continue
            inter = poly.intersection(region)
            polys = [inter] if isinstance(inter, Polygon) else list(getattr(inter, "geoms", []))
            for g in polys:
                if isinstance(g, Polygon) and not g.is_empty:
                    coords = [[round(x, 3), round(y, 3)] for x, y in list(g.exterior.coords)[:-1]]
                    if len(coords) >= 3:
                        out.append({"id": iid, "points": coords})
        return out

    def _stop_features(items: list[dict], kind: str) -> list[dict]:
        out = []
        for item in items:
            iid = (item.get("id") or {}).get("id") or ""
            lines = []
            for curve in item.get("stop_line") or item.get("stopLine") or []:
                lines.extend(_clip_polyline(_curve_points(curve), region))
            locs = [
                [round(float(sub["location"]["x"]), 3), round(float(sub["location"]["y"]), 3), round(float(sub["location"].get("z", 5.0)), 3)]
                for sub in (item.get("subsignal") or [])
                if isinstance(sub.get("location"), dict) and "x" in sub["location"] and "y" in sub["location"]
            ]
            if lines:
                out.append({"id": iid, "kind": kind, "stop_lines": lines, "locations": locs})
        return out

    return {
        "available": bool(lanes),
        "name": map_name,
        "label": MAP_LABELS.get(map_name, map_name),
        "lanes": lanes,
        "roads": roads,
        "junctions": _polygons(raw_map.get("junction") or []),
        "crosswalks": _polygons(raw_map.get("crosswalk") or []),
        "signals": _stop_features(raw_map.get("signal") or [], "signal"),
        "stop_signs": _stop_features(raw_map.get("stop_sign") or raw_map.get("stopSign") or [], "stop_sign"),
        "yields": _stop_features(raw_map.get("yield") or [], "yield"),
    }


def scene_catalog_profile(
    meta: dict,
    catalog_entry: dict | None = None,
    fallback_id: str = "",
    portable_map_exists: bool = False,
) -> dict:
    sid = str(meta.get("id") or fallback_id)
    is_import = meta.get("record_revision") == "user_import" or sid.startswith("import-")
    category = "user_import" if is_import else "sim_fault"
    map_name = (catalog_entry or {}).get("canonical_map_name")
    if not map_name and portable_map_exists:
        map_name = "custom_hd_map"
    targets = meta.get("targets") or []
    duration = meta.get("duration_s") or 0.0
    first_ego = meta.get("first_ego_s")
    if sid in SCENE_PROFILES and not is_import:
        display_name, description = SCENE_PROFILES[sid]
    elif is_import:
        stem = Path(meta.get("filename") or sid).stem
        display_name = stem
        description = f"用户导入日志 · {duration:.1f}s · {len(targets)} 个目标"
    else:
        display_name = meta.get("name") or sid
        description = f"Apollo 日志 · {duration:.1f}s · {len(targets)} 个目标"
    preview_t = min(duration, max(first_ego or 0.0, duration * 0.45))
    return {
        "display_name": display_name,
        "description": description,
        "category": category,
        "map_name": map_name,
        "map_label": (
            MAP_LABELS.get(map_name, "自定义高精地图") if map_name else "局部三维网格"
        ),
        "has_map": bool(map_name),
        "target_count": len(targets),
        "preview_t_s": round(preview_t, 3),
    }


def build_environment(store, scene_id: str) -> dict:
    cache_dir = store.cache / "env_v1"
    index_dir = store._file(scene_id).parent
    installed = index_dir != store.cache
    if installed:
        # A replacement library may change its map independently of the Record signature.
        cache_dir = cache_dir / hashlib.sha256(str(index_dir).encode()).hexdigest()[:16]
    cache_dir.mkdir(parents=True, exist_ok=True)
    with store._connection(scene_id) as db:
        info = store._metadata(db)
        sig_row = db.execute("select value from metadata where key='signature'").fetchone()
        sig_hash = hashlib.sha256((sig_row[0] if sig_row else scene_id).encode()).hexdigest()[:16]
        cache_file = cache_dir / f"{scene_id}-{sig_hash}.json"
        if installed:
            prepared = index_dir / "env_v1" / cache_file.name
            if prepared.is_file():
                return json.loads(prepared.read_text(encoding="utf-8"))
        if cache_file.is_file():
            return json.loads(cache_file.read_text(encoding="utf-8"))

        start = int(info["start_ns"])
        # 1. Extract ~12.5Hz ego track merged with nearest chassis state for smooth 60fps interpolation
        ego_rows = db.execute("select ns, payload from messages where kind='ego' order by ns").fetchall()
        chassis_rows = db.execute("select ns, payload from messages where kind='chassis' order by ns").fetchall()
        chassis_idx = 0
        ego_track = []
        last_ns = -NS
        xs, ys = [], []
        for row in ego_rows:
            ns = int(row["ns"])
            if ns - last_ns < 75_000_000 and row is not ego_rows[-1]:
                continue
            data = payload(row)
            x, y, heading = data.get("x"), data.get("y"), data.get("heading")
            if x is None or y is None or heading is None:
                continue
            last_ns = ns
            while chassis_idx + 1 < len(chassis_rows) and int(chassis_rows[chassis_idx + 1]["ns"]) <= ns:
                chassis_idx += 1
            ch = None
            if chassis_rows:
                c_row = chassis_rows[chassis_idx]
                if abs(int(c_row["ns"]) - ns) <= NS:
                    ch = payload(c_row)
            xs.append(float(x))
            ys.append(float(y))
            ego_track.append(
                {
                    "t_s": round((ns - start) / NS, 4),
                    "x": round(float(x), 3),
                    "y": round(float(y), 3),
                    "heading": round(float(heading), 5),
                    "speed_mps": round(float(data["speed_mps"]), 3) if data.get("speed_mps") is not None else None,
                    "accel_mps2": round(float(data["accel_mps2"]), 3) if data.get("accel_mps2") is not None else None,
                    "throttle": round(float(ch["throttle"]), 2) if ch and ch.get("throttle") is not None else None,
                    "brake": round(float(ch["brake"]), 2) if ch and ch.get("brake") is not None else None,
                    "steering": round(float(ch["steering"]), 2) if ch and ch.get("steering") is not None else None,
                }
            )

        # 2. Extract ~10Hz obstacle tracks with real dimensions & types
        obj_rows = db.execute("select ns, payload from messages where kind='objects' order by ns").fetchall()
        obstacles: dict[str, dict] = {}
        last_obj_ns = -NS
        for row in obj_rows:
            ns = int(row["ns"])
            if ns - last_obj_ns < 95_000_000 and row is not obj_rows[-1]:
                continue
            last_obj_ns = ns
            t_s = round((ns - start) / NS, 4)
            for item in payload(row).get("items") or []:
                oid = item.get("id")
                x, y = item.get("x"), item.get("y")
                if oid is None or x is None or y is None:
                    continue
                key = str(oid)
                entry = obstacles.get(key)
                if entry is None:
                    entry = {
                        "id": int(oid),
                        "type": item.get("type") or "VEHICLE",
                        "length": round(float(item["length"]), 3) if item.get("length") else None,
                        "width": round(float(item["width"]), 3) if item.get("width") else None,
                        "track": [],
                    }
                    obstacles[key] = entry
                else:
                    if entry["length"] is None and item.get("length"):
                        entry["length"] = round(float(item["length"]), 3)
                    if entry["width"] is None and item.get("width"):
                        entry["width"] = round(float(item["width"]), 3)
                xs.append(float(x))
                ys.append(float(y))
                entry["track"].append(
                    {
                        "t_s": t_s,
                        "x": round(float(x), 3),
                        "y": round(float(y), 3),
                        "heading": round(float(item["heading"]), 5) if item.get("heading") is not None else 0.0,
                        "speed_mps": round(float(item["speed_mps"]), 3) if item.get("speed_mps") is not None else None,
                    }
                )

        # 3. Load real verified HD map if available
        map_data: dict = {
            "available": False,
            "name": None,
            "label": "局部三维尺度网格",
            "reason": "当前日志未绑定外部高精地图资产，使用局部三维尺度网格与真实定位轨迹重建。",
            "lanes": [],
            "roads": [],
            "junctions": [],
            "crosswalks": [],
            "signals": [],
            "stop_signs": [],
            "yields": [],
        }
        portable_map = store.portable_map(scene_id)
        if portable_map.is_file():
            map_data = json.loads(portable_map.read_text(encoding="utf-8"))
        else:
            cat = store.catalog().get(scene_id)
            if cat and cat.get("canonical_map_path") and xs and ys:
                map_file = (store.root / cat["canonical_map_path"]).resolve()
                if map_file.is_file() and _digest(map_file) == cat.get("canonical_map_sha256"):
                    raw_map = json.loads(map_file.read_text(encoding="utf-8"))
                    bounds = (min(xs), min(ys), max(xs), max(ys))
                    map_data = extract_local_map(raw_map, cat["canonical_map_name"], bounds)
                    if not installed:
                        portable_map.parent.mkdir(parents=True, exist_ok=True)
                        portable_map.write_text(json.dumps(map_data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

        profile = scene_catalog_profile(
            info,
            store.catalog().get(scene_id),
            scene_id,
            portable_map_exists=portable_map.is_file(),
        )
        result = {
            "scene_id": scene_id,
            "profile": profile,
            "bounds": {
                "min_x": round(min(xs), 2) if xs else -50.0,
                "max_x": round(max(xs), 2) if xs else 50.0,
                "min_y": round(min(ys), 2) if ys else -50.0,
                "max_y": round(max(ys), 2) if ys else 50.0,
            },
            "map": map_data,
            "motion": {
                "ego": ego_track,
                "obstacles": obstacles,
            },
        }
        cache_file.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        return result
