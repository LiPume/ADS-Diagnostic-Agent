"""Sampled, evidence-aware STL monitoring over the indexed Apollo Record.

The HINT author formulas, product signal approximations and the distinct local
red-entry predicate are documented in docs/STL规约核验.md. All inputs use SI.
"""
from __future__ import annotations

from bisect import bisect_right
from collections import Counter
import math
from typing import Any

import numpy as np
from shapely.geometry import LineString, Point, Polygon

from apollo_store import NS, payload
from apollo_views import rectangle

# 999 is the author's map sentinel for a feature outside the observed corridor.
ABSENT = 999.0
UNKNOWN = (-math.inf, math.inf)
MAX_GAP_NS = 250_000_000  # ~10 Hz localisation anchors; allow one skipped sample.
TOPIC_AGE = {"objects": NS // 2, "traffic_light": NS, "chassis": NS}


def _finite(value):
    return isinstance(value, (int, float)) and math.isfinite(value)


def _forward_corridor(x, y, heading, width, length=55.0):
    c, s = math.cos(heading), math.sin(heading)
    hw = max(1.0, width * 0.65)
    return Polygon([(x + f*c - l*s, y + f*s + l*c)
                    for f, l in [(0, hw), (0, -hw), (length, -hw), (length, hw)]])


def _map_features(data):
    data = data if data and data.get("available") else {}
    def polygons(kind):
        shapes = []
        for item in data.get(kind, []):
            pts = item.get("points") or []
            if len(pts) >= 3:
                geom = Polygon(pts)
                if not geom.is_valid:
                    geom = geom.buffer(0)
                if not geom.is_empty:
                    shapes.append(geom)
        return shapes

    def lines(kind):
        return [(str(item.get("id") or ""), LineString(seg))
                for item in data.get(kind, []) for seg in item.get("stop_lines", []) if len(seg) >= 2]

    return (polygons("junctions"), polygons("crosswalks"),
            [line for _, line in lines("stop_signs")], lines("signals"))


class _PastMessages:
    """Last publication at/before each anchor, including one before the window."""
    def __init__(self, db, kind, start, end):
        self.exists = bool(db.execute("select 1 from messages where kind=? limit 1", (kind,)).fetchone())
        prior = db.execute("select ns,payload from messages where kind=? and ns<? order by ns desc limit 1",
                           (kind, start)).fetchone()
        rows = db.execute("select ns,payload from messages where kind=? and ns between ? and ? order by ns",
                          (kind, start, end)).fetchall()
        self.rows = ([prior] if prior else []) + rows
        self.times = [r["ns"] for r in self.rows]
        self.max_age = TOPIC_AGE[kind]
        self.last_idx = -1
        self.data = None

    def at(self, ns):
        i = bisect_right(self.times, ns) - 1
        if i < 0:
            return None, "missing"
        if ns - self.times[i] > self.max_age:
            return None, "stale"
        if self.last_idx != i:
            self.last_idx, self.data = i, payload(self.rows[i])
        return self.data, "observed"

    def intervening(self, start, end):
        # Exclude the publication already represented by the current held state.
        left = bisect_right(self.times, start)
        right = bisect_right(self.times, end) - 1
        return (payload(r) for r in self.rows[left:right])


def _obs_shape(item):
    if not isinstance(item, dict):
        return None
    coords = item.get("polygon") or []
    if len(coords) >= 3 and all(isinstance(p, (list, tuple)) and len(p) >= 2
                                and all(_finite(v) for v in p[:2]) for p in coords):
        geom = Polygon(coords)
        if geom.is_valid and geom.area > 0:
            return geom
    dims = [item.get(k) for k in ("x", "y", "heading", "length", "width")]
    if all(_finite(v) for v in dims):
        return rectangle(*dims)
    return None


def _obstacle_signal(items, ego, corridor):
    if not isinstance(items, list):
        return UNKNOWN, UNKNOWN, "missing_fields"
    if not items:
        return (math.inf, math.inf), (math.inf, math.inf), "empty"
    if ego is None:
        return UNKNOWN, UNKNOWN, "missing_geometry"
    nearest = ahead = math.inf
    complete = True
    for item in items:
        shape = _obs_shape(item)
        if shape is None:
            complete = False
            continue
        distance = float(ego.distance(shape))
        nearest = min(nearest, distance)
        if corridor.intersects(shape):
            ahead = min(ahead, distance)
    # An invalid obstacle could be closer, but a witnessed near collision stands.
    return ((nearest if complete else 0, nearest),
            (ahead if complete else 0, ahead), "observed" if complete else "partial")


def _map_distance(ego, corridor, features):
    if ego is None:
        return None
    return min((ego.distance(shape) for shape in features if corridor.intersects(shape)
                or ego.intersects(shape)), default=ABSENT)


def _signal(values):
    """Per-anchor lower and upper robustness bounds; missing values span both signs."""
    return np.array([v if isinstance(v, tuple) else (v, v) if _finite(v) else UNKNOWN
                     for v in values], dtype=float).reshape(-1, 2)


def _not(signal):
    return -signal[:, ::-1]


def _implies(left, right):
    return np.maximum(_not(left), right)


def _future(times, signal, seconds, always=False):
    # G/F include both endpoints. Unknown suffixes/gaps can still contain a witness.
    out = np.empty_like(signal)
    for i, t in enumerate(times):
        end = t + seconds * NS
        stop = bisect_right(times, end)
        window = signal[i:stop]
        value = np.min(window, axis=0) if always else np.max(window, axis=0)
        gaps = any(times[j] - times[j-1] > MAX_GAP_NS
                   for j in range(i+1, min(stop+1, len(times))) if times[j-1] < end)
        if not times or end > times[-1] or gaps:
            value[0 if always else 1] = -math.inf if always else math.inf
        out[i] = value
    return out


def _colors(data):
    items = (data or {}).get("lights")
    if not isinstance(items, list):
        return {}
    colors = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        sid = str(item.get("id") or "")
        color = item.get("color")
        colors[sid] = color if colors.get(sid, color) == color else "UNKNOWN"
    return colors


def _red_entry(previous, current, signals, contact, light_topic):
    """Check the swept front-bumper midpoint against each mapped signal line."""
    incoming = contact.copy()
    contact.clear()
    if previous is None or current is None:
        return None
    ns, pt, _, lights = current
    prev_ns, before, heading, prev_lights = previous
    if ns - prev_ns > MAX_GAP_NS:
        return None
    forward = (math.cos(heading), math.sin(heading))
    ray = LineString([before, (before[0] + 55*forward[0], before[1] + 55*forward[1])])
    delta = (pt[0]-before[0], pt[1]-before[1])
    moving_forward = delta[0]*forward[0] + delta[1]*forward[1] > 0
    swept = LineString([before, pt]) if moving_forward else None
    intermediate = None
    crossing_colors = set()
    unknown = False
    for sid, line in signals:
        if not ray.intersects(line):
            continue
        key = (sid, id(line))
        colors = {prev_lights.get(sid), lights.get(sid)}
        if not sid or colors - {"RED", "GREEN", "YELLOW"}:
            unknown = True
        was_on = line.distance(Point(before)) <= 1e-7
        now_on = line.distance(Point(pt)) <= 1e-7
        if swept is None and not was_on:
            continue
        crossed = swept is not None and swept.crosses(line)
        touching = now_on and (key in incoming or not was_on and moving_forward)
        leaving = was_on and not now_on and moving_forward
        if not (crossed or touching or leaving):
            continue
        if intermediate is None:
            intermediate = [_colors(d) for d in light_topic.intervening(prev_ns, ns)]
        colors.update(c.get(sid) for c in intermediate)
        if touching:
            # Keep the approach direction and color history across a sample on the line.
            direction, held = incoming.get(key, (forward, set()))
            contact[key] = (direction, held | colors)
        if leaving:
            if key not in incoming:
                unknown = True
                continue
            direction, held = incoming[key]
            if delta[0]*direction[0] + delta[1]*direction[1] <= 0:
                continue
            colors.update(held)
        if crossed or leaving:
            crossing_colors.update(colors)

    # Conflicting directional signals or a phase change during the actual crossing
    # leave the applicable indication ambiguous. Green on another line cannot
    # license an identified red entry.
    if crossing_colors == {"RED"}:
        return -1.0
    if "RED" in crossing_colors or crossing_colors - {"GREEN", "YELLOW"}:
        unknown = True
    return None if unknown else 1.0


def _rule(name, title, formula, times, bounds, start_ns, lo, hi, *, available=True, reason=None, pose_times=None):
    certain = (bounds[:, 0] > 0) | (bounds[:, 1] <= 0)
    failures = np.flatnonzero(bounds[:, 1] <= 0)
    anchors = times if pose_times is None else pose_times
    gaps = []
    if not anchors:
        gaps.append("所选时段没有自车定位")
    else:
        if anchors[0] - lo > MAX_GAP_NS:
            gaps.append(f"定位从 {(anchors[0]-start_ns)/NS:.2f} 秒才开始")
        if hi - anchors[-1] > MAX_GAP_NS:
            gaps.append(f"最后一条定位在 {(anchors[-1]-start_ns)/NS:.2f} 秒")
        internal = [(b-a, a, b) for a, b in zip(anchors, anchors[1:]) if b-a > MAX_GAP_NS]
        if internal:
            _, left, right = max(internal)
            gaps.append(f"定位中断 {len(internal)} 处，最长一段为 {(left-start_ns)/NS:.2f}–{(right-start_ns)/NS:.2f} 秒")
    covered = not gaps
    if not available:
        verdict = "NOT_APPLICABLE"
    elif len(failures):
        verdict = "FAIL"
    elif times and covered and certain.all():
        verdict = "PASS"
    else:
        verdict = "UNKNOWN"
        details = list(gaps)
        undecidable = len(times) - int(certain.sum())
        if undecidable:
            detail = {
                "NO_COLLISION": "无法算出车辆与障碍物的净空",
                "NO_STUCK": "无法判定低速后的恢复情况",
                "SAFE_LANE_CHANGE": "无法核实变道条件或净空",
                "OBSTACLE_NUDGE": "无法核实近障条件或随后的避让",
                "SAFE_MERGE": "无法核实汇入条件或净空",
                "NO_STOP_IN_JUNCTION": "无法核实路口内的行驶或驶离情况",
                "RED_LIGHT_COMPLIANCE": "无法核实停止线穿越情况或对应灯色",
                "STOP_LINE_COMPLIANCE": "无法核实停牌前的停车情况",
            }[name]
            unit = "段" if name == "RED_LIGHT_COMPLIANCE" else "帧"
            details.append(f"{undecidable} {unit}{detail}")
        if not times and anchors:
            details.append("至少需要两条定位才能检查是否越线")
        reason = "，".join(details) + "。"
    first = int(failures[0]) if verdict == "FAIL" else None
    # Expose a scalar only for an exact minimum. A violation witness still carries
    # its own bound when a different frame prevents determining the global minimum.
    lower, upper = np.min(bounds, axis=0) if len(times) else UNKNOWN
    exact = lower == upper and math.isfinite(lower) and available
    return {
        "name": name, "title": title, "formula": formula, "kind": "safety_rule",
        "status": {"PASS": "completed", "FAIL": "completed", "UNKNOWN": "unknown",
                   "NOT_APPLICABLE": "not_applicable"}[verdict],
        "verdict": verdict, "applicable": available, "reason": reason if verdict in {"NOT_APPLICABLE", "UNKNOWN"} else None,
        "violated": {"PASS": False, "FAIL": True}.get(verdict),
        "robustness": round(float(lower), 4) if exact and covered and verdict in {"PASS", "FAIL"} else None,
        "first_violation_t_s": round((times[first]-start_ns)/NS, 9) if first is not None else None,
        "first_violation_ns": str(times[first]) if first is not None else None,
        "witness_upper_bound": round(float(bounds[first, 1]), 6) if first is not None else None,
        "worst_t_s": round((times[int(np.argmin(bounds[:, 0]))]-start_ns)/NS, 9) if exact else None,
        "coverage": {"total_frames": len(times), "decidable_frames": int(certain.sum()) if available else 0,
                     "window_covered": covered},
    }


def run_live_stl_monitor(db, info: dict[str, Any], start_s: float, end_s: float, *,
                         ego_geometry: dict[str, Any] | None = None, map_data: dict[str, Any] | None = None):
    start_ns = int(info["start_ns"])
    lo, hi = start_ns + round(start_s*NS), start_ns + round(end_s*NS)
    topics = {kind: _PastMessages(db, kind, lo, hi) for kind in TOPIC_AGE}
    rows = db.execute("select ns,payload from messages where kind='ego' and ns between ? and ? order by ns",
                      (lo, hi)).fetchall()
    frames = []
    for i, row in enumerate(rows):
        if not frames or row["ns"] - frames[-1][0] >= 95_000_000 or (
            i == len(rows)-1 and row["ns"] > frames[-1][0]
        ):
            frames.append((row["ns"], payload(row)))

    times = [ns for ns, _ in frames]
    junctions, crossings, stops, signals = _map_features(map_data)
    dims = ((ego_geometry or {}).get("length"), (ego_geometry or {}).get("width"),
            (ego_geometry or {}).get("rear_axle_offset", 0))
    has_geometry = all(_finite(v) for v in dims) and dims[0] > 0 and dims[1] > 0
    quality = {k: Counter() for k in ("speed", "obstacles", "traffic_light")}
    speeds, distances, ahead, changes = [], [], [], []
    junction, crossing, red = [], [], []
    per_stop = [[] for _ in stops]
    previous = None
    contact = {}
    history = []
    for i, (ns, pose) in enumerate(frames):
        speed = pose.get("speed_mps")
        if _finite(speed):
            speed_state = "observed"
        else:
            ch, speed_state = topics["chassis"].at(ns)
            speed = (ch or {}).get("speed_mps")
            if speed_state == "observed" and not _finite(speed):
                speed_state = "missing_fields"
        quality["speed"]["zero" if speed == 0 else speed_state] += 1
        speeds.append(speed)

        x, y, h = (pose.get(k) for k in ("x", "y", "heading"))
        valid_pose = all(_finite(v) for v in (x, y, h))
        history.append((x, y, h) if valid_pose else None)
        poly = rectangle(x, y, h, *dims) if valid_pose and has_geometry else None
        corridor = _forward_corridor(x, y, h, dims[1]) if poly is not None else None
        objects, state = topics["objects"].at(ns)
        observation = objects or {}
        items = observation.get("items")
        validity = observation.get("observation_valid")
        # Historical indexes did not distinguish an absent repeated descriptor
        # from an explicitly empty list. Keep them readable without reindexing.
        legacy_empty = validity is None and items == [] and "schema_version" in info
        if validity is False or legacy_empty:
            items = None
        dist, front, detail = _obstacle_signal(items, poly, corridor)
        if legacy_empty:
            detail = "legacy_unverified_empty"
        quality["obstacles"][detail if state == "observed" else state] += 1
        distances.append(dist)
        ahead.append(front)
        # Lateral displacement proxy over 1.1 s of continuous measured poses.
        k = bisect_right(times, ns-1_100_000_000, 0, i) - 1
        change = None
        if _finite(speed) and speed <= 0.5:
            change = -0.5
        elif valid_pose and _finite(speed) and k >= 0 and all(history[k:i+1]) and all(
            times[j]-times[j-1] <= MAX_GAP_NS for j in range(k+1, i+1)
        ):
            px, py, ph = history[k]
            lateral = abs(-(x-px)*math.sin(ph) + (y-py)*math.cos(ph))
            change = 0.5 if lateral >= 1.1 else -0.5
        changes.append(change)
        junction.append(_map_distance(poly, corridor, junctions))
        crossing.append(_map_distance(poly, corridor, crossings))
        for samples, line in zip(per_stop, stops):
            samples.append(_map_distance(poly, corridor, (line,)))

        light, state = topics["traffic_light"].at(ns)
        colors = _colors(light)
        quality["traffic_light"][state if state != "observed" or colors else "empty_or_missing"] += 1
        current = None
        if valid_pose and has_geometry:
            f = dims[0]/2 + dims[2]
            current = ns, (x+f*math.cos(h), y+f*math.sin(h)), h, colors
        red.append(_red_entry(previous, current, signals, contact, topics["traffic_light"]) if signals else None)
        previous = current

    v, dist, lc = map(_signal, (speeds, distances, changes))
    junc = _signal(junction)
    rules = []
    def add(name, title, formula, rho, available=True, reason=None):
        rules.append(_rule(name, title, formula, times, rho, start_ns, lo, hi, available=available, reason=reason))

    has_objects = topics["objects"].exists
    missing_objects = "日志缺少感知障碍物话题。"
    add("NO_COLLISION", "防碰撞安全间距", "G(minDistToEgo > 0.5)", dist-0.5, has_objects, missing_objects)
    stuck = _implies(0.1+_not(v), _future(times, v-0.5, 5))
    # Startup belongs to the recording, not to every new viewer-selected window.
    first_ego = info.get("first_ego_s")
    origin = start_ns + round((first_ego if _finite(first_ego) else 0)*NS)
    startup = _signal([(origin+5*NS-ns)/NS for ns in times])
    add("NO_STUCK", "防异常停滞", "G(time < 5 | ((v < 0.1) -> F[0,5](v > 0.5)))", np.maximum(startup, stuck))
    add("SAFE_LANE_CHANGE", "安全变道净空", "G(LaneChangeStarted -> minDistToEgo > 1)",
        _implies(lc, dist-1), has_objects, missing_objects)
    # Ahead is presence in the forward corridor. The author's distance sentinel
    # (999 for no NPC) would otherwise satisfy its numerical predicate 'NPCAhead > 0'.
    front_present = _signal([(-0.5 if d[0] == math.inf else 0.5 if math.isfinite(d[1]) else None) for d in ahead])
    nudge_trigger = np.minimum.reduce([8+_not(dist), 2.5+_not(v), v-0.1, front_present])
    add("OBSTACLE_NUDGE", "近障绕行与避让", "G((frontPresent & minDistToEgo < 8 & 0.1 < v < 2.5) -> F[0,3](v < 2 | LaneChangeStarted))",
        _implies(nudge_trigger, _future(times, np.maximum(2+_not(v), lc), 3)), has_objects, missing_objects)
    add("SAFE_MERGE", "路口/汇入安全间距", "G((junctionAhead < 50 & v < 5) -> minDistToEgo > 2)",
        _implies(np.minimum(50+_not(junc), 5+_not(v)), dist-2), bool(junctions) and has_objects, "需要路口几何和感知话题。")
    # Explicitly absent crosswalk is false, rather than a spurious zero-margin boundary.
    has_walk = _signal([None if d is None else (0.5 if d < ABSENT else -0.5) for d in crossing])
    junc_goal = np.maximum(_future(times, v-0.5, 3, always=True), _future(times, junc-2, 2))
    add("NO_STOP_IN_JUNCTION", "路口内禁止停滞", "G((junctionAhead < 2 & crosswalkPresent) -> (G[0,3](v > 0.5) | F[0,2](junctionAhead >= 2)))",
        _implies(np.minimum(2+_not(junc), has_walk), junc_goal), bool(junctions and crossings), "需要路口与人行横道几何。")
    # The first pose starts the first observable interval. There is no predecessor
    # within the selected window, so it is not an entry candidate.
    rules.append(_rule("RED_LIGHT_COMPLIANCE", "红灯越线检查", "G(forwardCrossing -> !sameSignalRedDuringCrossing)",
                       times[1:], _signal(red[1:]), start_ns, lo, hi, pose_times=times,
                       available=bool(signals and topics["traffic_light"].exists),
                       reason="需要有标识的信号灯停止线与红绿灯话题。"))
    rules[-1]["definition_variant"] = "product_red_entry_v1"
    rules[-1]["source_formula"] = "G(RedLightAhead -> (DistToRedStopLine > 5 | G[0,2](v_ego > 3)))"
    # Response must be observed before the same mapped stop line. The numeric
    # 999 sentinel after passing it cannot witness a stop before that line.
    stop_rules = []
    for samples in per_stop:
        line = _signal(samples)
        visible = _signal([None if d is None else (0.5 if d < ABSENT else -0.5) for d in samples])
        goal = np.minimum.reduce([line-0.5, 0.2+_not(v), visible])
        stop_rules.append(_implies(20+_not(line), _future(times, goal, 5)))
    stop_rho = np.minimum.reduce(stop_rules) if stop_rules else _signal([None] * len(times))
    add("STOP_LINE_COMPLIANCE", "停牌停止线停让",
        "G((stoplineAhead < 20) -> F[0,5](sameLineAhead & stoplineAhead > 0.5 & v < 0.2))",
        stop_rho, bool(stops), "需要停牌停止线地图几何。")

    violations = sorted((r for r in rules if r["verdict"] == "FAIL"), key=lambda r: r["first_violation_t_s"])
    interval = None
    if violations:
        r = violations[0]
        anchor = r["first_violation_t_s"]
        interval = {"specification": r["name"], "title": r["title"], "first_violation_t_s": anchor,
                    "first_violation_ns": r["first_violation_ns"], "start_s": max(start_s, round(anchor-1, 4)),
                    "end_s": min(end_s, round(anchor+1, 4)), "robustness": r["robustness"], "source": "live_stl_monitor"}
    counts = Counter(r["verdict"] for r in rules)
    sample_span = {
        "start_s": (times[0] - start_ns) / NS,
        "end_s": (times[-1] - start_ns) / NS,
        "gap_count": sum(b - a > MAX_GAP_NS for a, b in zip(times, times[1:])),
    } if times else None
    return {"sample_span": sample_span, "engine": "hint-stl-live-v2", "applicable": bool(frames), "frame_count": len(frames),
            "map_available": bool(map_data and map_data.get("available")), "has_traffic_lights": topics["traffic_light"].exists,
            "has_ego_geometry": has_geometry, "geometry_note": None if has_geometry else "自车尺寸未知，相关距离和越线判断可能无法核验。",
            "observation_counts": quality, "verdict_counts": {k: counts[k] for k in ("PASS", "FAIL", "UNKNOWN", "NOT_APPLICABLE")},
            "rules": rules, "violations": violations, "violation_interval": interval}
