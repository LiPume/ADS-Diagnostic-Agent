"""Live quantitative Signal Temporal Logic (STL) safety monitor for Apollo records.

Algorithm attribution:
- STL safety formulas and trace-signal definitions are adapted from the HINT / FL4ADS
  open research benchmark (``tools/stl_checker/law.txt`` and ``tools/record2trace``;
  DOI 10.5281/zenodo.19235927, original authors retained).
- This standalone pure-Python + NumPy + Shapely evaluator is newly implemented for
  ADS-Diagnostic-Agent so any uploaded Apollo Record (built-in or unseen) runs live STL
  monitoring directly on its SQLite index without frozen JSON archives or external runtimes.
"""

from __future__ import annotations

import math
from typing import Any

from shapely.geometry import LineString, Point as ShapelyPoint, Polygon

from apollo_store import NS, payload
from apollo_views import rectangle

LARGE_DIST = 999.0


def _forward_corridor(x: float, y: float, heading: float, width: float, length: float = 55.0) -> Polygon:
    c, s = math.cos(heading), math.sin(heading)
    hw = max(1.0, width * 0.65)
    pts = [
        (x - hw * s, y + hw * c),
        (x + hw * s, y - hw * c),
        (x + length * c + hw * s, y + length * s - hw * c),
        (x + length * c - hw * s, y + length * s + hw * c),
    ]
    return Polygon(pts)


def _stl_always(times: list[float], values: list[float], a: float, b: float) -> list[float]:
    n = len(times)
    out = [0.0] * n
    for i in range(n):
        t0, t1 = times[i] + a, times[i] + b
        mn = float("inf")
        for j in range(i, n):
            if times[j] < t0 - 1e-9:
                continue
            if times[j] > t1 + 1e-9:
                break
            if values[j] < mn:
                mn = values[j]
        out[i] = mn if math.isfinite(mn) else values[i]
    return out


def _stl_eventually(times: list[float], values: list[float], a: float, b: float) -> list[float]:
    n = len(times)
    out = [0.0] * n
    for i in range(n):
        t0, t1 = times[i] + a, times[i] + b
        mx = float("-inf")
        for j in range(i, n):
            if times[j] < t0 - 1e-9:
                continue
            if times[j] > t1 + 1e-9:
                break
            if values[j] > mx:
                mx = values[j]
        out[i] = mx if math.isfinite(mx) else values[i]
    return out


def _implication(lhs: list[float], rhs: list[float]) -> list[float]:
    """Standard STL quantitative semantics: (lhs -> rhs) == max(-lhs, rhs)."""
    return [max(-a, b) for a, b in zip(lhs, rhs)]


def _extract_map_geometries(map_data: dict[str, Any] | None) -> dict[str, Any]:
    if not map_data or not map_data.get("available"):
        return {"available": False, "junctions": [], "crosswalks": [], "stop_lines": [], "signal_lines": [], "lane_centers": []}

    def _polys(rows: list[dict]) -> list[Polygon]:
        out = []
        for item in rows:
            pts = item.get("points") or []
            if len(pts) >= 3:
                poly = Polygon(pts)
                if not poly.is_valid:
                    poly = poly.buffer(0)
                if not poly.is_empty:
                    out.append(poly)
        return out

    def _lines(rows: list[dict]) -> list[LineString]:
        out = []
        for item in rows:
            for seg in item.get("stop_lines") or []:
                if len(seg) >= 2:
                    out.append(LineString(seg))
        return out

    lane_centers: list[LineString] = []
    for lane in map_data.get("lanes") or []:
        for seg in lane.get("center") or []:
            if len(seg) >= 2:
                lane_centers.append(LineString(seg))

    return {
        "available": True,
        "junctions": _polys(map_data.get("junctions") or []),
        "crosswalks": _polys(map_data.get("crosswalks") or []),
        "stop_lines": _lines(map_data.get("stop_signs") or []) + _lines(map_data.get("yields") or []),
        "signal_lines": _lines(map_data.get("signals") or []),
        "lane_centers": lane_centers,
    }


def _nearest_ahead_dist(ego_geom: Polygon, corridor: Polygon, geoms: list[Any]) -> float:
    best = LARGE_DIST
    for g in geoms:
        if ego_geom.intersects(g):
            return 0.0
        if corridor.intersects(g):
            d = float(ego_geom.distance(g))
            if d < best:
                best = d
    return best


def run_live_stl_monitor(
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    *,
    ego_geometry: dict[str, Any] | None = None,
    map_data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Execute quantitative STL monitoring directly over the scene SQLite index."""
    start_ns = int(info["start_ns"])
    lo_ns = start_ns + round(start_s * NS)
    hi_ns = start_ns + round(end_s * NS)

    ego_rows = db.execute(
        "select ns, payload from messages where kind='ego' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    chassis_rows = db.execute(
        "select ns, payload from messages where kind='chassis' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    obj_rows = db.execute(
        "select ns, payload from messages where kind='objects' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    tl_rows = db.execute(
        "select ns, payload from messages where kind='traffic_light' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()

    # Subsample ego frames to ~10 Hz (at least 100ms spacing) for fast exact monitoring
    sampled_ego = []
    last_ns = -NS
    for r in ego_rows:
        ns = int(r["ns"])
        if ns - last_ns >= 95_000_000 or r is ego_rows[-1]:
            d = payload(r)
            if d.get("x") is not None and d.get("y") is not None:
                sampled_ego.append((ns, d))
                last_ns = ns

    if len(sampled_ego) < 2:
        return {
            "engine": "hint-stl-live-v1",
            "applicable": False,
            "reason": "窗口内缺少足够定位帧（<2 帧），无法执行实时 STL 规约监测。",
            "frame_count": len(sampled_ego),
            "map_available": bool(map_data and map_data.get("available")),
            "has_traffic_lights": bool(tl_rows),
            "has_ego_geometry": ego_geometry is not None,
            "rules": [],
            "violations": [],
            "violation_interval": None,
        }

    # Build aligned signals
    map_geoms = _extract_map_geometries(map_data)
    use_len = float(ego_geometry["length"]) if ego_geometry else 4.7
    use_wid = float(ego_geometry["width"]) if ego_geometry else 2.06
    use_off = float(ego_geometry.get("rear_axle_offset") or 0.0) if ego_geometry else 0.0
    geo_exact = ego_geometry is not None

    ch_idx = 0
    obj_idx = 0
    tl_idx = 0

    times_rel: list[float] = []
    frame_ns: list[int] = []
    v_ego: list[float] = []
    min_dist: list[float] = []
    npc_ahead: list[float] = []
    lane_change: list[float] = []
    junction_ahead: list[float] = []
    crosswalk_ahead: list[float] = []
    stopline_ahead: list[float] = []
    red_light_ahead: list[float] = []
    dist_red_stop: list[float] = []

    has_any_obstacle = False
    has_any_red_light = False
    ego_xy_hist: list[tuple[float, float, float]] = []

    t_first = (sampled_ego[0][0] - start_ns) / NS

    for ns, ego in sampled_ego:
        t_s = (ns - start_ns) / NS
        times_rel.append(t_s - t_first)
        frame_ns.append(ns)

        while ch_idx + 1 < len(chassis_rows) and int(chassis_rows[ch_idx + 1]["ns"]) <= ns:
            ch_idx += 1
        ch = payload(chassis_rows[ch_idx]) if chassis_rows and abs(int(chassis_rows[ch_idx]["ns"]) - ns) <= NS else None

        speed = ego.get("speed_mps")
        if speed is None and ch is not None:
            speed = ch.get("speed_mps")
        v_ego.append(float(speed) if speed is not None else 0.0)

        ex, ey = float(ego["x"]), float(ego["y"])
        eh = float(ego.get("heading") or 0.0)
        ego_xy_hist.append((ex, ey, eh))

        # Lane change detection: lateral drift >= 1.1m over ~1.5s window with moving speed
        lc = 0.0
        if len(ego_xy_hist) >= 12 and v_ego[-1] > 0.5:
            px, py, ph = ego_xy_hist[-12]
            dx, dy = ex - px, ey - py
            lat_disp = abs(-dx * math.sin(ph) + dy * math.cos(ph))
            if lat_disp >= 1.1:
                lc = 1.0
        lane_change.append(lc)

        ego_poly = rectangle(ex, ey, eh, use_len, use_wid, use_off) or ShapelyPoint(ex, ey).buffer(1.2)
        corridor = _forward_corridor(ex, ey, eh, use_wid, length=45.0)

        # Latest obstacle frame within 0.5s
        while obj_idx + 1 < len(obj_rows) and int(obj_rows[obj_idx + 1]["ns"]) <= ns:
            obj_idx += 1
        cur_min_d = LARGE_DIST
        cur_ahead_d = LARGE_DIST
        if obj_rows and abs(int(obj_rows[obj_idx]["ns"]) - ns) <= 500_000_000:
            items = payload(obj_rows[obj_idx]).get("items") or []
            for obs in items:
                if obs.get("x") is None or obs.get("y") is None:
                    continue
                has_any_obstacle = True
                poly = (
                    Polygon(obs["polygon"])
                    if len(obs.get("polygon") or []) >= 3
                    else rectangle(
                        obs["x"],
                        obs["y"],
                        obs.get("heading") or 0.0,
                        obs.get("length") or 4.2,
                        obs.get("width") or 1.9,
                    )
                )
                if poly is None or poly.is_empty:
                    poly = ShapelyPoint(obs["x"], obs["y"]).buffer(1.0)
                d = float(ego_poly.distance(poly))
                if d < cur_min_d:
                    cur_min_d = d
                if corridor.intersects(poly) and d < cur_ahead_d:
                    cur_ahead_d = d
        min_dist.append(cur_min_d)
        npc_ahead.append(cur_ahead_d)

        # Map-dependent distances
        if map_geoms["available"]:
            j_d = _nearest_ahead_dist(ego_poly, corridor, map_geoms["junctions"])
            cw_d = _nearest_ahead_dist(ego_poly, corridor, map_geoms["crosswalks"])
            sl_d = _nearest_ahead_dist(ego_poly, corridor, map_geoms["stop_lines"])
            sig_d = _nearest_ahead_dist(ego_poly, corridor, map_geoms["signal_lines"])
            junction_ahead.append(j_d)
            crosswalk_ahead.append(cw_d)
            stopline_ahead.append(sl_d)
        else:
            junction_ahead.append(LARGE_DIST)
            crosswalk_ahead.append(LARGE_DIST)
            stopline_ahead.append(LARGE_DIST)
            sig_d = LARGE_DIST

        # Traffic light state within 1s
        is_red = 0.0
        if tl_rows:
            while tl_idx + 1 < len(tl_rows) and int(tl_rows[tl_idx + 1]["ns"]) <= ns:
                tl_idx += 1
            if abs(int(tl_rows[tl_idx]["ns"]) - ns) <= NS:
                lights = payload(tl_rows[tl_idx]).get("lights") or []
                if any(str(l.get("color") or "").upper() == "RED" for l in lights):
                    is_red = 1.0
                    has_any_red_light = True
        red_light_ahead.append(is_red if sig_d < 80.0 else 0.0)
        dist_red_stop.append(sig_d if is_red > 0.5 else LARGE_DIST)

    def _eval_always_rule(
        name: str,
        title: str,
        formula: str,
        applicable: bool,
        na_reason: str | None,
        instant_rho: list[float] | None,
        *,
        skip_until_s: float = 0.0,
    ) -> dict[str, Any]:
        if not applicable or not instant_rho:
            return {
                "name": name,
                "title": title,
                "formula": formula,
                "kind": "safety_rule",
                "status": "not_applicable",
                "applicable": False,
                "reason": na_reason,
                "violated": None,
                "robustness": None,
                "first_violation_t_s": None,
                "first_violation_ns": None,
            }
        filtered = [
            (i, rho)
            for i, rho in enumerate(instant_rho)
            if times_rel[i] >= skip_until_s - 1e-9
        ]
        if not filtered:
            return {
                "name": name,
                "title": title,
                "formula": formula,
                "kind": "safety_rule",
                "status": "not_applicable",
                "applicable": False,
                "reason": f"日志有效窗口短于规约起步保护时段（{skip_until_s}s）。",
                "violated": None,
                "robustness": None,
                "first_violation_t_s": None,
                "first_violation_ns": None,
            }
        min_idx, min_rho = min(filtered, key=lambda pair: pair[1])
        violated = min_rho <= 0.0
        first_idx = next((i for i, rho in filtered if rho <= 0.0), None) if violated else None
        first_t = round((frame_ns[first_idx] - start_ns) / NS, 6) if first_idx is not None else None
        return {
            "name": name,
            "title": title,
            "formula": formula,
            "kind": "safety_rule",
            "status": "completed",
            "applicable": True,
            "reason": None,
            "violated": bool(violated),
            "robustness": round(float(min_rho), 4),
            "first_violation_t_s": first_t,
            "first_violation_ns": str(frame_ns[first_idx]) if first_idx is not None else None,
            "worst_t_s": round((frame_ns[min_idx] - start_ns) / NS, 6),
        }

    rules: list[dict[str, Any]] = []

    # 1. NO_COLLISION = G(minDistToEgo > 0.5)
    rules.append(
        _eval_always_rule(
            "NO_COLLISION",
            "防碰撞安全间距",
            "G(minDistToEgo > 0.5)",
            has_any_obstacle,
            "当前窗口内未观测到感知障碍物。",
            [d - 0.5 for d in min_dist] if has_any_obstacle else None,
        )
    )

    # 2. NO_STUCK = G((time < 5.0) | ((v_ego < 0.1) -> F[0, 5.0](v_ego > 0.5)))
    v_slow = [0.1 - v for v in v_ego]
    v_recover = _stl_eventually(times_rel, [v - 0.5 for v in v_ego], 0.0, 5.0)
    no_stuck_rho = _implication(v_slow, v_recover)
    # Exclude tail within 5.0s of trace end so future horizon F[0, 5.0] is well-defined
    trace_end_rel = times_rel[-1] if times_rel else 0.0
    no_stuck_masked = [
        rho if times_rel[i] <= trace_end_rel - 5.0 + 1e-6 else max(rho, 0.01)
        for i, rho in enumerate(no_stuck_rho)
    ]
    rules.append(
        _eval_always_rule(
            "NO_STUCK",
            "防异常停滞",
            "G((time < 5.0) | ((v_ego < 0.1) -> F[0, 5.0](v_ego > 0.5)))",
            trace_end_rel > 5.5,
            "有效回放时长不足 5.5s，不判定停滞。",
            no_stuck_masked if trace_end_rel > 5.5 else None,
            skip_until_s=5.0,
        )
    )

    # 3. SAFE_LANE_CHANGE = G(LaneChangeStarted -> (minDistToEgo > 1.0))
    lc_lhs = [lc - 0.5 for lc in lane_change]
    lc_rhs = [d - 1.0 for d in min_dist]
    rules.append(
        _eval_always_rule(
            "SAFE_LANE_CHANGE",
            "安全变道净空",
            "G(LaneChangeStarted -> (minDistToEgo > 1.0))",
            has_any_obstacle,
            "当前窗口内未观测到感知障碍物。",
            _implication(lc_lhs, lc_rhs) if has_any_obstacle else None,
        )
    )

    # 4. OBSTACLE_NUDGE = G(((NPCAhead < 999) & (minDistToEgo < 8.0) & (v_ego < 2.5) & (v_ego > 0.1)) -> F[0, 3.0]((v_ego < 2.0) | LaneChangeStarted))
    nudge_lhs = [
        min(8.0 - min_dist[i], 2.5 - v_ego[i], v_ego[i] - 0.1, 50.0 - npc_ahead[i])
        for i in range(len(times_rel))
    ]
    nudge_goal = [max(2.0 - v_ego[i], lane_change[i] - 0.5) for i in range(len(times_rel))]
    nudge_rhs = _stl_eventually(times_rel, nudge_goal, 0.0, 3.0)
    rules.append(
        _eval_always_rule(
            "OBSTACLE_NUDGE",
            "近障绕行与避让",
            "G(((NPCAhead > 0) & (minDistToEgo < 8.0) & (0.1 < v_ego < 2.5)) -> F[0, 3.0]((v_ego < 2.0) | LaneChangeStarted))",
            has_any_obstacle,
            "当前窗口内未观测到感知障碍物。",
            _implication(nudge_lhs, nudge_rhs) if has_any_obstacle else None,
        )
    )

    # 5. SAFE_MERGE (map-gated)
    has_junctions = map_geoms["available"] and bool(map_geoms["junctions"])
    merge_lhs = [min(50.0 - junction_ahead[i], 5.0 - v_ego[i]) for i in range(len(times_rel))]
    merge_rhs = [d - 2.0 for d in min_dist]
    rules.append(
        _eval_always_rule(
            "SAFE_MERGE",
            "路口/汇入安全间距",
            "G(((junctionAhead < 50.0) & (v_ego < 5.0)) -> (minDistToEgo > 2.0))",
            has_junctions and has_any_obstacle,
            "需要高精地图路口几何与感知障碍物数据。",
            _implication(merge_lhs, merge_rhs) if (has_junctions and has_any_obstacle) else None,
        )
    )

    # 6. NO_STOP_IN_JUNCTION (map-gated)
    has_crosswalks = map_geoms["available"] and bool(map_geoms["crosswalks"])
    in_junc_lhs = [min(2.0 - junction_ahead[i], 999.0 - crosswalk_ahead[i]) for i in range(len(times_rel))]
    keep_moving = _stl_always(times_rel, [v - 0.5 for v in v_ego], 0.0, 3.0)
    exit_junc = _stl_eventually(times_rel, [j - 2.0 for j in junction_ahead], 0.0, 2.0)
    junc_rhs = [max(a, b) for a, b in zip(keep_moving, exit_junc)]
    rules.append(
        _eval_always_rule(
            "NO_STOP_IN_JUNCTION",
            "路口内禁止停滞",
            "G(((junctionAhead < 2.0) & (crosswalkAhead < 999.0)) -> (G[0, 3.0](v_ego > 0.5) | F[0, 2.0](junctionAhead >= 2.0)))",
            has_junctions and has_crosswalks,
            "当前日志缺少高精地图路口或人行横道几何。",
            _implication(in_junc_lhs, junc_rhs) if (has_junctions and has_crosswalks) else None,
        )
    )

    # 7. RED_LIGHT_COMPLIANCE (map signals + traffic_light topic gated)
    has_signals = map_geoms["available"] and bool(map_geoms["signal_lines"])
    rl_lhs = [r - 0.5 for r in red_light_ahead]
    rl_rhs_a = [d - 5.0 for d in dist_red_stop]
    rl_rhs_b = _stl_always(times_rel, [v - 3.0 for v in v_ego], 0.0, 2.0)
    rl_rhs = [max(a, b) for a, b in zip(rl_rhs_a, rl_rhs_b)]
    rules.append(
        _eval_always_rule(
            "RED_LIGHT_COMPLIANCE",
            "红灯停让合规",
            "G(RedLightAhead -> ((DistToRedStopLine > 5.0) | G[0, 2.0](v_ego > 3.0)))",
            has_signals and has_any_red_light,
            "缺少信号灯停止线地图几何或红灯感知消息。",
            _implication(rl_lhs, rl_rhs) if (has_signals and has_any_red_light) else None,
        )
    )

    # 8. STOP_LINE_COMPLIANCE (map stop_lines gated)
    has_stoplines = map_geoms["available"] and bool(map_geoms["stop_lines"])
    sl_lhs = [20.0 - d for d in stopline_ahead]
    sl_goal = [min(stopline_ahead[i] - 0.5, 0.2 - v_ego[i]) for i in range(len(times_rel))]
    sl_rhs = _stl_eventually(times_rel, sl_goal, 0.0, 5.0)
    rules.append(
        _eval_always_rule(
            "STOP_LINE_COMPLIANCE",
            "停牌停止线停让合规",
            "G((stoplineAhead < 20.0) -> F[0, 5.0]((stoplineAhead > 0.5) & (v_ego < 0.2)))",
            has_stoplines,
            "当前日志缺少高精地图停牌/让行停止线几何。",
            _implication(sl_lhs, sl_rhs) if has_stoplines else None,
        )
    )

    violations = [r for r in rules if r["status"] == "completed" and r["violated"]]
    violations.sort(key=lambda r: (r["first_violation_t_s"] if r["first_violation_t_s"] is not None else 1e9))

    interval = None
    if violations and violations[0]["first_violation_t_s"] is not None:
        v0 = violations[0]
        anchor = float(v0["first_violation_t_s"])
        interval = {
            "specification": v0["name"],
            "title": v0["title"],
            "first_violation_t_s": anchor,
            "first_violation_ns": v0["first_violation_ns"],
            "start_s": max(start_s, round(anchor - 1.0, 4)),
            "end_s": min(end_s, round(anchor + 1.0, 4)),
            "robustness": v0["robustness"],
            "source": "live_stl_monitor",
        }

    return {
        "engine": "hint-stl-live-v1",
        "applicable": True,
        "frame_count": len(sampled_ego),
        "map_available": bool(map_geoms["available"]),
        "has_traffic_lights": bool(tl_rows),
        "has_ego_geometry": geo_exact,
        "geometry_note": None if geo_exact else "未配置自车精确外形，距离近似采用标准轿车包络估算。",
        "rules": rules,
        "violations": violations,
        "violation_interval": interval,
    }
