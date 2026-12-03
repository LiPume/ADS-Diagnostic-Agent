"""Executable HINT diagnostic skills and cross-module evidence query tools.

Algorithm attribution:
- Skill specifications, anti-misattribution guardrails (Static-Obstacle Gate,
  Prediction Output-Integrity Gate, Low-Speed Equivalence Gate, Decision-Quality Gate),
  and violation-proximal speed-alignment methodology are derived from HINT / FL4ADS
  (``agents/skills/*/SKILL.md`` and ``inspect_prediction_output_record.py``;
  DOI 10.5281/zenodo.19235927) and ADS-Diagnostic-Agent research baselines
  (``hint_baselines/rules.py`` & ``hint_receipt_pilot/tools.py``).
- All 6 skills execute deterministically against any indexed Apollo Record SQLite DB,
  producing structured findings, fired guardrails, and exact message/timestamp citations.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from typing import Any

from apollo_store import NS, payload
from apollo_views import control_point, downstream_chain, forecast, latest, read_snapshot

SKILL_NAMES = (
    "prediction-fidelity",
    "prediction-output-integrity",
    "prediction-timeliness",
    "planning-feasibility",
    "control-compliance",
    "attribution-gating",
)

SKILL_TITLES = {
    "prediction-fidelity": "预测轨迹保真度核验",
    "prediction-output-integrity": "预测输出语义完整性核验",
    "prediction-timeliness": "预测预警时效性核验",
    "planning-feasibility": "规划可行性与决策质量核验",
    "control-compliance": "控制指令一致性与跟踪核验",
    "attribution-gating": "跨模块归因门控综合判定",
}


def _cfg(settings: dict[str, Any] | None) -> dict[str, float]:
    s = settings or {}
    return {
        "pred_error_threshold_m": float(s.get("pred_error_threshold_m") or 3.0),
        "control_speed_diff_mps": float(s.get("control_speed_diff_mps") or 1.0),
        "moving_speed_mps": float(s.get("moving_speed_mps") or 0.3),
        "static_displacement_m": float(s.get("static_displacement_m") or 1.0),
        "low_speed_gate_mps": float(s.get("low_speed_gate_mps") or 0.2),
        "plan_accel_min_mps2": -8.0,
        "plan_accel_max_mps2": 6.0,
        "pedal_conflict_percent": 10.0,
        "control_lateral_error_m": 1.5,
    }


def _obstacle_kinematics(db, info: dict[str, Any], start_s: float, end_s: float) -> dict[int, dict[str, Any]]:
    start_ns = int(info["start_ns"])
    lo_ns, hi_ns = start_ns + round(start_s * NS), start_ns + round(end_s * NS)
    rows = db.execute(
        "select ns, payload from messages where kind='objects' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    tracks: dict[int, list[tuple[float, float, float, float | None]]] = defaultdict(list)
    for r in rows:
        t_s = (int(r["ns"]) - start_ns) / NS
        for item in payload(r).get("items") or []:
            oid = item.get("id")
            if oid is None or item.get("x") is None or item.get("y") is None:
                continue
            tracks[int(oid)].append((t_s, float(item["x"]), float(item["y"]), item.get("speed_mps")))
    out: dict[int, dict[str, Any]] = {}
    for oid, pts in tracks.items():
        x0, y0 = pts[0][1], pts[0][2]
        max_disp = max(math.hypot(p[1] - x0, p[2] - y0) for p in pts)
        speeds = [float(p[3]) for p in pts if p[3] is not None and math.isfinite(float(p[3]))]
        max_speed = max(speeds) if speeds else 0.0
        mean_speed = sum(speeds) / len(speeds) if speeds else 0.0
        out[oid] = {
            "id": oid,
            "samples": len(pts),
            "first_t_s": round(pts[0][0], 3),
            "last_t_s": round(pts[-1][0], 3),
            "max_displacement_m": round(max_disp, 3),
            "max_speed_mps": round(max_speed, 3),
            "mean_speed_mps": round(mean_speed, 3),
        }
    return out


# ---------------------------------------------------------------------------
# Shared Query Tools (used by Skills AND by the real Tool-Calling Agent!)
# ---------------------------------------------------------------------------


def get_speed_alignment_snapshot(
    db,
    info: dict[str, Any],
    anchor_s: float,
    half_window_s: float = 0.5,
    *, window_s: tuple[float, float] | None = None,
) -> dict[str, Any]:
    """HINT mandatory local alignment across Planning intent, Control command, and Chassis speed."""
    start_ns = int(info["start_ns"])
    bounds = window_s or (0.0, float(info["duration_s"]))
    lo_s = max(bounds[0], anchor_s - half_window_s)
    hi_s = min(bounds[1], anchor_s + half_window_s)
    steps = 11
    times = [lo_s + (hi_s - lo_s) * i / max(1, steps - 1) for i in range(steps)] if hi_s > lo_s else [anchor_s]
    observations = []
    for t in times:
        snap = read_snapshot(db, start_ns, start_ns + round(t * NS))
        plan = snap.get("consumed_planning") or snap.get("planning")
        ctrl = snap.get("control")
        ch = snap.get("chassis")
        ego = snap.get("ego")
        pt = control_point(snap)
        plan_v = pt.get("v") if pt else (plan["points"][0].get("v") if plan and plan.get("points") else None)
        plan_a = pt.get("a") if pt else (plan["points"][0].get("a") if plan and plan.get("points") else None)
        ctrl_v_ref = ctrl.get("speed_ref") if ctrl else None
        ctrl_a_ref = ctrl.get("accel_ref") if ctrl else None
        actual_v = (ch or {}).get("speed_mps")
        if actual_v is None and ego is not None:
            actual_v = ego.get("speed_mps")
        observations.append(
            {
                "t_s": round(t, 4),
                "message_refs": {
                    kind: {k: msg.get(k) for k in ("seq", "t_s", "record_ns")}
                    for kind, msg in (("planning", plan), ("control", ctrl),
                                      ("chassis", ch) if (ch or {}).get("speed_mps") is not None else ("ego", ego))
                    if msg is not None
                },
                "plan_seq": plan.get("seq") if plan else None,
                "plan_status": plan.get("status") if plan else None,
                "plan_v_mps": round(float(plan_v), 3) if plan_v is not None else None,
                "plan_a_mps2": round(float(plan_a), 3) if plan_a is not None else None,
                "plan_main_stop": plan.get("main_stop_reason") if plan else None,
                "control_seq": ctrl.get("seq") if ctrl else None,
                "control_speed_ref_mps": round(float(ctrl_v_ref), 3) if ctrl_v_ref is not None else None,
                "control_accel_ref_mps2": round(float(ctrl_a_ref), 3) if ctrl_a_ref is not None else None,
                "control_throttle": ctrl.get("throttle") if ctrl else None,
                "control_brake": ctrl.get("brake") if ctrl else None,
                "control_status_msg": ctrl.get("status_message") if ctrl else None,
                "chassis_speed_mps": round(float(actual_v), 3) if actual_v is not None else None,
                "exact_ref_point_matched": pt is not None,
                "receipts": [
                    {"from": r["from"], "to": r["to"], "status": r["status"], "seq": r["seq"]}
                    for r in snap.get("receipts", [])
                ],
            }
        )
    anchor_row = min(observations, key=lambda o: abs(o["t_s"] - anchor_s)) if observations else None
    return {
        "anchor_s": round(anchor_s, 4),
        "window_s": [round(lo_s, 4), round(hi_s, 4)],
        "anchor": anchor_row,
        "observations": observations,
    }


def trace_consumption_chain(db, info: dict[str, Any], t_s: float) -> dict[str, Any]:
    """Trace both upstream receipts and downstream forward consumers at timestamp t_s."""
    start_ns = int(info["start_ns"])
    clamped = max(0.0, min(float(info["duration_s"]), float(t_s)))
    ns = start_ns + round(clamped * NS)
    snap = read_snapshot(db, start_ns, ns)
    pred_row = latest(db, "prediction", ns)
    downstream = downstream_chain(db, start_ns, pred_row)
    return {
        "t_s": round(clamped, 4),
        "upstream_receipts": snap.get("receipts") or [],
        "messages": snap.get("messages") or {},
        "downstream": downstream,
        "consumed_planning_summary": (
            {
                "seq": snap["consumed_planning"]["seq"],
                "t_s": round(snap["consumed_planning"]["t_s"], 4),
                "status": snap["consumed_planning"].get("status"),
                "point_count": len(snap["consumed_planning"].get("points") or []),
                "decisions": snap["consumed_planning"].get("decisions", [])[:12],
            }
            if snap.get("consumed_planning")
            else None
        ),
        "control_summary": (
            {
                "seq": snap["control"]["seq"],
                "t_s": round(snap["control"]["t_s"], 4),
                "status": snap["control"].get("status"),
                "status_message": snap["control"].get("status_message"),
                "speed_ref": snap["control"].get("speed_ref"),
                "accel_ref": snap["control"].get("accel_ref"),
                "throttle": snap["control"].get("throttle"),
                "brake": snap["control"].get("brake"),
            }
            if snap.get("control")
            else None
        ),
    }


def inspect_module_window(
    db,
    info: dict[str, Any],
    module: str,
    start_s: float,
    end_s: float,
    limit: int = 12,
) -> dict[str, Any]:
    """Sample structured module messages inside [start_s, end_s] for agent inspection."""
    kind_map = {
        "Prediction": "prediction",
        "prediction": "prediction",
        "Planning": "planning",
        "planning": "planning",
        "Control": "control",
        "control": "control",
        "Chassis": "chassis",
        "chassis": "chassis",
        "Perception": "objects",
        "objects": "objects",
    }
    kind = kind_map.get(module)
    if not kind:
        return {"error": f"不支持的模块名称：{module}", "samples": []}
    start_ns = int(info["start_ns"])
    lo_ns = start_ns + round(max(0.0, start_s) * NS)
    hi_ns = start_ns + round(min(float(info["duration_s"]), end_s) * NS)
    rows = db.execute(
        "select ns, seq, stamp, payload from messages where kind=? and ns between ? and ? order by ns",
        (kind, lo_ns, hi_ns),
    ).fetchall()
    if not rows:
        return {"module": module, "count": 0, "samples": []}
    stride = max(1, math.ceil(len(rows) / max(1, min(20, int(limit)))))
    samples = []
    for r in rows[::stride]:
        d = payload(r)
        entry: dict[str, Any] = {"seq": r["seq"], "t_s": round((int(r["ns"]) - start_ns) / NS, 4), "record_ns": str(r["ns"])}
        if kind == "prediction":
            entry["perception_error_code"] = d.get("perception_error_code")
            entry["obstacles"] = [
                {
                    "id": o.get("id"),
                    "speed_mps": round(float(o["speed_mps"]), 2) if o.get("speed_mps") is not None else None,
                    "is_static": o.get("is_static"),
                    "priority": o.get("priority"),
                    "mode_count": len(o.get("modes") or []),
                }
                for o in (d.get("items") or [])[:10]
            ]
        elif kind == "planning":
            pts = d.get("points") or []
            entry["status"] = d.get("status")
            entry["status_message"] = d.get("status_message")
            entry["is_estop"] = d.get("is_estop")
            entry["main_stop_reason"] = d.get("main_stop_reason")
            entry["point_count"] = len(pts)
            entry["first_v_mps"] = pts[0].get("v") if pts else None
            entry["decisions"] = [
                {"id": dec.get("id"), "action": dec.get("action"), "type": dec.get("type"), "reason": dec.get("reason")}
                for dec in (d.get("decisions") or [])[:8]
            ]
        elif kind == "control":
            entry.update(
                status=d.get("status"),
                status_message=d.get("status_message"),
                speed_ref=d.get("speed_ref"),
                accel_ref=d.get("accel_ref"),
                speed_actual=d.get("speed_actual"),
                speed_error=d.get("speed_error"),
                lateral_error=d.get("lateral_error"),
                throttle=d.get("throttle"),
                brake=d.get("brake"),
                steering=d.get("steering"),
            )
        else:
            entry["data"] = d
        samples.append(entry)
    return {"module": module, "total_messages": len(rows), "samples": samples}


# ---------------------------------------------------------------------------
# Skill 1: prediction-fidelity
# ---------------------------------------------------------------------------


def skill_prediction_fidelity(
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    target_id: int | None = None,
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = _cfg(settings)
    start_ns = int(info["start_ns"])
    lo_ns, hi_ns = start_ns + round(start_s * NS), start_ns + round(end_s * NS)
    pred_rows = db.execute(
        "select ns, seq, payload from messages where kind='prediction' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    if not pred_rows:
        return {
            "skill": "prediction-fidelity",
            "title": SKILL_TITLES["prediction-fidelity"],
            "applicable": False,
            "status": "not_applicable",
            "summary": "所选窗口内无 /apollo/prediction 消息。",
            "gates_triggered": [],
            "responsibility_hint": None,
            "metrics": {},
            "findings": [],
            "failure_reason": "missing_prediction_topic",
        }

    kinematics = _obstacle_kinematics(db, info, start_s, end_s)
    stride = max(1, math.ceil(len(pred_rows) / 90))
    best_error: dict[int, tuple[float, dict[str, Any]]] = {}
    best_static_motion: dict[int, tuple[float, dict[str, Any]]] = {}
    best_moving_empty: dict[int, tuple[float, dict[str, Any]]] = {}
    prob_anomalies: list[dict[str, Any]] = []
    static_gate_cleared: set[int] = set()

    for row in pred_rows[::stride]:
        ns = int(row["ns"])
        t_s = (ns - start_ns) / NS
        seq = row["seq"]
        data = payload(row)
        for obj in data.get("items") or []:
            oid = obj.get("id")
            if oid is None:
                continue
            oid = int(oid)
            if target_id is not None and oid != target_id:
                continue
            modes = obj.get("modes") or []
            spd = obj.get("speed_mps")
            kin = kinematics.get(oid, {})
            is_dynamic = (
                (kin.get("max_displacement_m", 0.0) > cfg["static_displacement_m"])
                or (kin.get("max_speed_mps", 0.0) > cfg["moving_speed_mps"])
                or (spd is not None and float(spd) > cfg["moving_speed_mps"])
            )

            # HINT Static-Obstacle Gate
            if len(modes) == 0 and not is_dynamic:
                static_gate_cleared.add(oid)
                continue

            # Dynamic obstacle flagged as static
            if obj.get("is_static") is True and spd is not None and float(spd) >= 1.0:
                score = float(spd)
                if oid not in best_static_motion or score > best_static_motion[oid][0]:
                    best_static_motion[oid] = (
                        score,
                        {
                            "source": "prediction_static_motion",
                            "module": "Prediction",
                            "skill": "prediction-fidelity",
                            "title": "运动目标被误判为静止",
                            "detail": f"目标 #{oid} 实测车速 {score:.2f} m/s（窗口内最大移动 {kin.get('max_displacement_m', 0.0):.1f} 米），但预测模块将其标为静止目标，仅给出 {len(modes)} 条候选轨迹。",
                            "target_id": oid,
                            "t_s": round(t_s, 6),
                            "seq": seq,
                            "record_ns": str(ns),
                        },
                    )

            # Dynamic obstacle with 0 trajectories (P_MOVING_EMPTY)
            if len(modes) == 0 and is_dynamic and obj.get("is_static") is not True:
                score = max(float(spd or 0.0), float(kin.get("max_speed_mps", 0.0)))
                if oid not in best_moving_empty or score > best_moving_empty[oid][0]:
                    best_moving_empty[oid] = (
                        score,
                        {
                            "source": "prediction_moving_empty",
                            "module": "Prediction",
                            "skill": "prediction-fidelity",
                            "title": "运动目标缺失预测轨迹",
                            "detail": f"运动目标 #{oid} 实测车速 {score:.2f} m/s，但预测模块未给出任何候选轨迹。",
                            "target_id": oid,
                            "t_s": round(t_s, 6),
                            "seq": seq,
                            "record_ns": str(ns),
                        },
                    )

            # Probability validity check (P_PROBABILITY)
            probs = [m.get("probability") for m in modes if m.get("probability") is not None]
            if probs and (any(p < 0 or p > 1 for p in probs) or sum(probs) > 1.02):
                if len(prob_anomalies) < 1:
                    prob_anomalies.append(
                        {
                            "source": "prediction_probability",
                            "module": "Prediction",
                            "skill": "prediction-fidelity",
                            "title": "预测候选概率分布异常",
                            "detail": f"目标 #{oid} 在该时刻的预测候选轨迹概率之和达 {sum(probs):.2f}（超出合理区间）。",
                            "target_id": oid,
                            "t_s": round(t_s, 6),
                            "seq": seq,
                            "record_ns": str(ns),
                        }
                    )

            # Post-hoc 1s and 3s error check against same-ID future observations
            for horizon in (1.0, 3.0):
                errs = forecast(db, obj, ns, horizon)
                if not errs:
                    continue
                min_err = min(m["error_m"] for m in errs)
                if min_err >= cfg["pred_error_threshold_m"]:
                    if oid not in best_error or min_err > best_error[oid][0]:
                        best_error[oid] = (
                            min_err,
                            {
                                "source": "prediction_error",
                                "module": "Prediction",
                                "skill": "prediction-fidelity",
                                "title": "预测中心与后续观测偏离",
                                "detail": f"对目标 #{oid} 未来 {int(horizon)} 秒的位置预测与后续真实感知偏差达 {min_err:.2f} 米。",
                                "target_id": oid,
                                "t_s": round(t_s, 6),
                                "seq": seq,
                                "record_ns": str(ns),
                                "error_m": round(min_err, 3),
                                "horizon_s": horizon,
                            },
                        )

    findings = (
        [v for _, v in best_error.values()]
        + [v for _, v in best_static_motion.values()]
        + [v for _, v in best_moving_empty.values()]
        + prob_anomalies
    )
    gates = []
    if static_gate_cleared:
        gates.append(f"static_obstacle_gate_cleared:{sorted(static_gate_cleared)[:6]}")

    max_err_val = max((v[0] for v in best_error.values()), default=None)
    status = "anomalous" if findings else "passed"
    summary = (
        f"检出 {len(findings)} 项预测保真度异常"
        + (f"（最大中心偏差 {max_err_val:.2f} m）" if max_err_val is not None else "")
        if findings
        else "所选窗口内未发现超阈值预测轨迹偏差或动态目标漏预测。"
    )
    return {
        "skill": "prediction-fidelity",
        "title": SKILL_TITLES["prediction-fidelity"],
        "applicable": True,
        "status": status,
        "summary": summary,
        "gates_triggered": gates,
        "responsibility_hint": "SOURCE" if findings else None,
        "metrics": {
            "sampled_prediction_messages": len(pred_rows[::stride]),
            "max_error_m": round(max_err_val, 3) if max_err_val is not None else None,
            "static_motion_targets": sorted(best_static_motion.keys()),
            "moving_empty_targets": sorted(best_moving_empty.keys()),
        },
        "findings": findings,
        "failure_reason": None,
    }


# ---------------------------------------------------------------------------
# Skill 2: prediction-output-integrity
# ---------------------------------------------------------------------------


def skill_prediction_output_integrity(
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    target_id: int | None = None,
) -> dict[str, Any]:
    """Executable port of HINT inspect_prediction_output_record.py + P_STATUS check."""
    start_ns = int(info["start_ns"])
    lo_ns, hi_ns = start_ns + round(start_s * NS), start_ns + round(end_s * NS)
    rows = db.execute(
        "select ns, seq, payload from messages where kind='prediction' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    if not rows:
        return {
            "skill": "prediction-output-integrity",
            "title": SKILL_TITLES["prediction-output-integrity"],
            "applicable": False,
            "status": "not_applicable",
            "summary": "所选窗口内无 /apollo/prediction 消息。",
            "gates_triggered": [],
            "responsibility_hint": None,
            "metrics": {},
            "findings": [],
            "failure_reason": "missing_prediction_topic",
        }

    stride = max(1, math.ceil(len(rows) / 120))
    priority_by_target: dict[int, Counter] = defaultdict(Counter)
    ignore_with_traj: dict[int, dict[str, Any]] = {}
    status_anomaly: dict[str, Any] | None = None
    priority_present = False

    for r in rows[::stride]:
        ns = int(r["ns"])
        t_s = (ns - start_ns) / NS
        seq = r["seq"]
        d = payload(r)
        if status_anomaly is None:
            p_err = d.get("perception_error_code")
            h_stat = d.get("status")
            if p_err not in (None, "OK", 0) or h_stat not in (None, "OK", 0):
                status_anomaly = {
                    "source": "prediction_status",
                    "module": "Prediction",
                    "skill": "prediction-output-integrity",
                    "title": "预测模块回报运行异常",
                    "detail": f"该帧预测模块上报异常状态（模块状态 {h_stat}，上游感知状态 {p_err}）。",
                    "target_id": None,
                    "t_s": round(t_s, 6),
                    "seq": seq,
                    "record_ns": str(ns),
                }
        for obj in d.get("items") or []:
            oid = obj.get("id")
            if oid is None:
                continue
            oid = int(oid)
            if target_id is not None and oid != target_id:
                continue
            prio = obj.get("priority")
            if prio is not None:
                priority_present = True
                priority_by_target[oid][str(prio)] += 1
            t_cnt = len(obj.get("modes") or [])
            if str(prio or "").upper() == "IGNORE" and t_cnt > 0:
                if oid not in ignore_with_traj:
                    ignore_with_traj[oid] = {
                        "count": 0,
                        "first_t_s": round(t_s, 6),
                        "first_seq": seq,
                        "first_ns": str(ns),
                        "traj_count": t_cnt,
                    }
                ignore_with_traj[oid]["count"] += 1

    findings: list[dict[str, Any]] = []
    gates: list[str] = []
    if status_anomaly:
        findings.append(status_anomaly)
    for oid, rec in ignore_with_traj.items():
        gates.append(f"output_integrity_gate_fired:target_{oid}_priority_IGNORE_with_trajectories")
        findings.append(
            {
                "source": "prediction_output_integrity",
                "module": "Prediction",
                "skill": "prediction-output-integrity",
                "title": "预测轨迹被标为可忽略优先级",
                "detail": f"目标 #{oid} 在 {rec['count']} 帧中给出了 {rec['traj_count']} 条预测轨迹，但同时被标为“可忽略”，易导致下游规划屏蔽该目标。",
                "target_id": oid,
                "t_s": rec["first_t_s"],
                "seq": rec["first_seq"],
                "record_ns": rec["first_ns"],
            }
        )

    if findings:
        status = "anomalous"
        summary = f"检出 {len(findings)} 项预测输出完整性异常。"
    elif not priority_present:
        status = "passed"
        summary = "预测消息状态正常（未发现目标优先级屏蔽冲突）。"
    else:
        status = "passed"
        summary = "预测目标优先级与轨迹内容一致，未发现误标为“可忽略”的冲突。"

    return {
        "skill": "prediction-output-integrity",
        "title": SKILL_TITLES["prediction-output-integrity"],
        "applicable": True,
        "status": status,
        "summary": summary,
        "gates_triggered": gates,
        "responsibility_hint": "SOURCE" if findings else None,
        "metrics": {
            "priority_field_present": priority_present,
            "priority_distributions": {str(k): dict(v) for k, v in list(priority_by_target.items())[:8]},
            "ignore_with_trajectory_targets": sorted(ignore_with_traj.keys()),
        },
        "findings": findings,
        "failure_reason": None,
    }


# ---------------------------------------------------------------------------
# Skill 3: prediction-timeliness
# ---------------------------------------------------------------------------


def skill_prediction_timeliness(
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    stl_result: dict[str, Any] | None = None,
    target_id: int | None = None,
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = _cfg(settings)
    start_ns = int(info["start_ns"])
    interval = (stl_result or {}).get("violation_interval")
    if not interval or interval.get("first_violation_t_s") is None:
        return {
            "skill": "prediction-timeliness",
            "title": SKILL_TITLES["prediction-timeliness"],
            "applicable": False,
            "status": "not_applicable",
            "summary": "当前窗口未检出 STL 安全规约违反锚点，跳过预警提前量评估。",
            "gates_triggered": [],
            "responsibility_hint": None,
            "metrics": {},
            "findings": [],
            "failure_reason": "no_violation_anchor",
        }

    t_viol = float(interval["first_violation_t_s"])
    pre_start = max(start_s, t_viol - 5.0)
    lo_ns, hi_ns = start_ns + round(pre_start * NS), start_ns + round(min(end_s, t_viol + 0.5) * NS)
    pred_rows = db.execute(
        "select ns, seq, payload from messages where kind='prediction' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    if not pred_rows:
        return {
            "skill": "prediction-timeliness",
            "title": SKILL_TITLES["prediction-timeliness"],
            "applicable": False,
            "status": "not_applicable",
            "summary": "违规前 5s 窗口内无预测消息。",
            "gates_triggered": [],
            "responsibility_hint": None,
            "metrics": {"t_violation_s": t_viol},
            "findings": [],
            "failure_reason": "missing_pre_violation_prediction",
        }

    kin = _obstacle_kinematics(db, info, pre_start, min(end_s, t_viol + 0.5))
    dynamic_ids = [
        oid
        for oid, k in kin.items()
        if (target_id is None or oid == target_id)
        and (k["max_displacement_m"] > cfg["static_displacement_m"] or k["max_speed_mps"] > cfg["moving_speed_mps"])
    ]
    if not dynamic_ids:
        return {
            "skill": "prediction-timeliness",
            "title": SKILL_TITLES["prediction-timeliness"],
            "applicable": True,
            "status": "passed",
            "summary": f"违规锚点 {t_viol:.2f}s 前无动态障碍物切入或接近，不归因于预测延迟。",
            "gates_triggered": ["static_obstacle_gate_no_dynamic_conflict"],
            "responsibility_hint": None,
            "metrics": {"t_violation_s": t_viol, "dynamic_targets": []},
            "findings": [],
            "failure_reason": None,
        }

    # Find first timestamp where prediction emits non-static trajectory for a dynamic obstacle
    first_alert: dict[int, tuple[float, int, str]] = {}
    for r in pred_rows:
        ns = int(r["ns"])
        t_s = (ns - start_ns) / NS
        for obj in payload(r).get("items") or []:
            oid = obj.get("id")
            if oid is None or int(oid) not in dynamic_ids:
                continue
            oid = int(oid)
            if oid not in first_alert and (obj.get("modes") and obj.get("is_static") is not True):
                first_alert[oid] = (t_s, r["seq"], str(ns))

    findings: list[dict[str, Any]] = []
    lead_times: dict[str, float | None] = {}
    for oid in dynamic_ids:
        if oid not in first_alert:
            lead_times[str(oid)] = None
            findings.append(
                {
                    "source": "prediction_timeliness",
                    "module": "Prediction",
                    "skill": "prediction-timeliness",
                    "title": "违规前未及时输出运动目标预测预警",
                    "detail": f"运动目标 #{oid} 在安全违规（{t_viol:.2f} 秒）前 5 秒内始终缺少有效运动轨迹预测，无法为下游规划提供反应提前量。",
                    "target_id": oid,
                    "t_s": round(t_viol, 6),
                    "seq": None,
                    "message_kind": "ego",
                    "record_ns": interval.get("first_violation_ns"),
                }
            )
        else:
            t_alert, seq, alert_ns = first_alert[oid]
            delta = t_viol - t_alert
            lead_times[str(oid)] = round(delta, 3)
            if delta < 0.8:
                findings.append(
                    {
                        "source": "prediction_timeliness",
                        "module": "Prediction",
                        "skill": "prediction-timeliness",
                        "title": "预测预警提前量不足",
                        "detail": f"运动目标 #{oid} 首次在 {t_alert:.2f} 秒给出运动预测，距离安全违规（{t_viol:.2f} 秒）仅提前 {delta:.2f} 秒（不足 0.8 秒反应余量）。",
                        "target_id": oid,
                        "t_s": round(t_alert, 6),
                        "seq": seq,
                        "record_ns": alert_ns,
                    }
                )

    return {
        "skill": "prediction-timeliness",
        "title": SKILL_TITLES["prediction-timeliness"],
        "applicable": True,
        "status": "anomalous" if findings else "passed",
        "summary": (
            f"检出 {len(findings)} 项预测预警延迟或缺失（违规锚点 {t_viol:.2f}s）。"
            if findings
            else f"动态目标在违规锚点 {t_viol:.2f}s 前具备充足预测预警提前量。"
        ),
        "gates_triggered": [],
        "responsibility_hint": "SOURCE" if findings else None,
        "metrics": {"t_violation_s": t_viol, "lead_times_s": lead_times},
        "findings": findings,
        "failure_reason": None,
    }


# ---------------------------------------------------------------------------
# Skill 4: planning-feasibility
# ---------------------------------------------------------------------------


def skill_planning_feasibility(
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    stl_result: dict[str, Any] | None = None,
    target_id: int | None = None,
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = _cfg(settings)
    start_ns = int(info["start_ns"])
    lo_ns, hi_ns = start_ns + round(start_s * NS), start_ns + round(end_s * NS)
    plan_rows = db.execute(
        "select ns, seq, receipt, payload from messages where kind='planning' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    if not plan_rows:
        return {
            "skill": "planning-feasibility",
            "title": SKILL_TITLES["planning-feasibility"],
            "applicable": False,
            "status": "not_applicable",
            "summary": "所选窗口内无 /apollo/planning 消息。",
            "gates_triggered": [],
            "responsibility_hint": None,
            "metrics": {},
            "findings": [],
            "failure_reason": "missing_planning_topic",
        }

    findings: list[dict[str, Any]] = []
    gates: list[str] = []
    status_found = False
    empty_found = False
    estop_found = False
    accel_found = False
    time_found = False
    stop_retraction_count = 0
    low_speed_stop_frames = 0

    stride = max(1, math.ceil(len(plan_rows) / 140))
    for r in plan_rows[::stride]:
        ns = int(r["ns"])
        t_s = (ns - start_ns) / NS
        seq = r["seq"]
        d = payload(r)
        pts = d.get("points") or []

        if not status_found and d.get("status") not in (None, "OK", 0):
            status_found = True
            findings.append(
                {
                    "source": "planning_status",
                    "module": "Planning",
                    "skill": "planning-feasibility",
                    "title": "规划器回报运行异常",
                    "detail": f"规划模块在该帧回报异常状态（{d.get('status_message') or '求解失败或状态异常'}）。",
                    "target_id": None,
                    "t_s": round(t_s, 6),
                    "seq": seq,
                    "record_ns": str(ns),
                }
            )

        if not estop_found and d.get("is_estop") is True:
            estop_found = True
            findings.append(
                {
                    "source": "planning_estop",
                    "module": "Planning",
                    "skill": "planning-feasibility",
                    "title": "规划触发紧急制动",
                    "detail": f"规划模块触发紧急制动指令，触发原因：{d.get('estop_reason') or '未注明具体原因'}。",
                    "target_id": None,
                    "t_s": round(t_s, 6),
                    "seq": seq,
                    "record_ns": str(ns),
                }
            )

        if not empty_found and len(pts) == 0:
            empty_found = True
            findings.append(
                {
                    "source": "planning_empty_trajectory",
                    "module": "Planning",
                    "skill": "planning-feasibility",
                    "title": "规划输出空轨迹",
                    "detail": "规划模块在该帧未能生成有效行驶路径（轨迹点数为 0）。",
                    "target_id": None,
                    "t_s": round(t_s, 6),
                    "seq": seq,
                    "record_ns": str(ns),
                }
            )

        accels = [p["a"] for p in pts if isinstance(p.get("a"), (int, float)) and math.isfinite(p["a"])]
        if not accel_found and accels and (min(accels) < cfg["plan_accel_min_mps2"] or max(accels) > cfg["plan_accel_max_mps2"]):
            accel_found = True
            findings.append(
                {
                    "source": "planning_accel_bounds",
                    "module": "Planning",
                    "skill": "planning-feasibility",
                    "title": "规划轨迹加速度超出常规范围",
                    "detail": f"该帧规划轨迹的加速度区间为 [{min(accels):.2f}, {max(accels):.2f}] m/s²，超出舒适与安全阈值。",
                    "target_id": None,
                    "t_s": round(t_s, 6),
                    "seq": seq,
                    "record_ns": str(ns),
                }
            )

        dts = [p["dt"] for p in pts if isinstance(p.get("dt"), (int, float))]
        if not time_found and len(dts) >= 2 and dts[-1] < dts[0]:
            time_found = True
            findings.append(
                {
                    "source": "planning_time_order",
                    "module": "Planning",
                    "skill": "planning-feasibility",
                    "title": "规划轨迹时间序列倒挂",
                    "detail": f"该帧规划轨迹末点相对时间 {dts[-1]:.2f} 秒早于起点 {dts[0]:.2f} 秒。",
                    "target_id": None,
                    "t_s": round(t_s, 6),
                    "seq": seq,
                    "record_ns": str(ns),
                }
            )

        first_v = pts[0].get("v") if pts else None
        has_stop_dec = d.get("main_stop_reason") is not None or any(
            dec.get("action") == "STOP" for dec in (d.get("decisions") or [])
        )
        if has_stop_dec and first_v is not None and float(first_v) <= cfg["low_speed_gate_mps"]:
            low_speed_stop_frames += 1

    # Check STOP decision retractions already indexed from adjacent planning messages
    for ev in info.get("events") or []:
        if ev.get("source") == "record_decision_change" and start_s <= ev["t_s"] <= end_s:
            if target_id is None or ev.get("target_id") in (target_id, None):
                stop_retraction_count += 1

    # Decision-Quality Gate around live STL violation anchor
    interval = (stl_result or {}).get("violation_interval")
    if interval and interval.get("first_violation_t_s") is not None:
        anchor_s = float(interval["first_violation_t_s"])
        snap = get_speed_alignment_snapshot(db, info, anchor_s, 0.5)
        anchor = snap.get("anchor") or {}
        pv = anchor.get("plan_v_mps")
        if pv is not None and pv <= cfg["low_speed_gate_mps"] and interval.get("specification") in ("NO_STUCK", "NO_STOP_IN_JUNCTION", "SAFE_MERGE"):
            gates.append("decision_quality_gate_persistent_stop_near_violation")
            findings.append(
                {
                    "source": "planning_stop_near_violation",
                    "module": "Planning",
                    "skill": "planning-feasibility",
                    "title": "违规锚点附近规划持续发出低速停车指令",
                    "detail": f"在 {anchor_s:.2f} 秒首次触发安全违规附近，规划模块给出的目标车速仅 {pv:.2f} m/s（不高于 {cfg['low_speed_gate_mps']} m/s），该帧的低速目标可用于核查停车决策。",
                    "target_id": None,
                    "t_s": anchor["message_refs"]["planning"]["t_s"],
                    "seq": anchor.get("plan_seq"),
                    "record_ns": anchor["message_refs"]["planning"]["record_ns"],
                }
            )

    status = "anomalous" if findings else "passed"
    summary = (
        f"检出 {len(findings)} 项规划可行性或决策质量异常。"
        if findings
        else f"规划状态、轨迹点与加速度包络正常（窗口内共检查 {len(plan_rows)} 帧规划，停车决策切换 {stop_retraction_count} 次）。"
    )
    return {
        "skill": "planning-feasibility",
        "title": SKILL_TITLES["planning-feasibility"],
        "applicable": True,
        "status": status,
        "summary": summary,
        "gates_triggered": gates,
        "responsibility_hint": "SOURCE" if findings else None,
        "metrics": {
            "planning_message_count": len(plan_rows),
            "low_speed_stop_frames": low_speed_stop_frames,
            "stop_retraction_count": stop_retraction_count,
        },
        "findings": findings,
        "failure_reason": None,
    }


# ---------------------------------------------------------------------------
# Skill 5: control-compliance
# ---------------------------------------------------------------------------


def skill_control_compliance(
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    stl_result: dict[str, Any] | None = None,
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = _cfg(settings)
    start_ns = int(info["start_ns"])
    lo_ns, hi_ns = start_ns + round(start_s * NS), start_ns + round(end_s * NS)
    ctrl_rows = db.execute(
        "select ns, seq, payload from messages where kind='control' and ns between ? and ? order by ns",
        (lo_ns, hi_ns),
    ).fetchall()
    if not ctrl_rows:
        return {
            "skill": "control-compliance",
            "title": SKILL_TITLES["control-compliance"],
            "applicable": False,
            "status": "not_applicable",
            "summary": "所选窗口内无 /apollo/control 消息。",
            "gates_triggered": [],
            "responsibility_hint": None,
            "metrics": {},
            "findings": [],
            "failure_reason": "missing_control_topic",
        }

    # Step 1 (HINT mandatory): violation-proximal local speed alignment snapshot
    gates: list[str] = []
    low_speed_gate_fired = False
    local_snapshot = None
    interval = (stl_result or {}).get("violation_interval")
    if interval and interval.get("first_violation_t_s") is not None:
        local_snapshot = get_speed_alignment_snapshot(db, info, float(interval["first_violation_t_s"]), 0.5)
        anc = local_snapshot.get("anchor") or {}
        pv, cv = anc.get("plan_v_mps"), anc.get("control_speed_ref_mps")
        if pv is not None and cv is not None and pv <= cfg["low_speed_gate_mps"] and cv <= cfg["low_speed_gate_mps"]:
            low_speed_gate_fired = True
            gates.append("low_speed_equivalence_gate_fired:planning_and_control_near_stop")

    findings: list[dict[str, Any]] = []
    no_traj_found = False
    actuation_found = False
    best_ref_mismatch: tuple[float, dict[str, Any]] | None = None
    best_lat_err: tuple[float, dict[str, Any]] | None = None
    unmatched_receipt_found = False

    # Sample ~80 timestamps across window to verify exact consumed planning reference & control commands
    sample_count = min(80, max(10, len(ctrl_rows)))
    times = [start_s + (end_s - start_s) * i / max(1, sample_count - 1) for i in range(sample_count)] if end_s > start_s else [start_s]

    for t in times:
        snap = read_snapshot(db, start_ns, start_ns + round(t * NS))
        ctrl = snap.get("control")
        if not ctrl:
            continue
        seq = ctrl.get("seq")
        c_ns = ctrl.get("record_ns")
        c_ts = ctrl.get("t_s")

        # Missing input trajectory reported by control
        msg_txt = ctrl.get("status_message") or ""
        if not no_traj_found and "no trajectory" in msg_txt.lower():
            no_traj_found = True
            findings.append(
                {
                    "source": "missing_input",
                    "module": "Control",
                    "skill": "control-compliance",
                    "title": "控制模块未收到规划路线",
                    "detail": f"控制模块上报缺少规划轨迹输入；当前油门 {ctrl.get('throttle')}%、制动 {ctrl.get('brake')}%。",
                    "target_id": None,
                    "t_s": round(float(c_ts), 6),
                    "seq": seq,
                    "record_ns": str(c_ns),
                }
            )

        # Pedal conflict or out-of-range actuation (C_ACTUATION)
        thr, brk, steer = ctrl.get("throttle"), ctrl.get("brake"), ctrl.get("steering")
        invalid_act = (
            (thr is not None and (thr < 0 or thr > 100))
            or (brk is not None and (brk < 0 or brk > 100))
            or (steer is not None and abs(steer) > 100)
        )
        pedal_conflict = thr is not None and brk is not None and min(thr, brk) > cfg["pedal_conflict_percent"]
        if not actuation_found and (invalid_act or pedal_conflict):
            actuation_found = True
            findings.append(
                {
                    "source": "control_actuation",
                    "module": "Control",
                    "skill": "control-compliance",
                    "title": "控制油门与制动指令冲突或越界",
                    "detail": f"控制模块同时输出异常踏板或转向指令：油门 {thr}%、制动 {brk}%、转向 {steer}%。",
                    "target_id": None,
                    "t_s": round(float(c_ts), 6),
                    "seq": seq,
                    "record_ns": str(c_ns),
                }
            )

        # Exact same-coordinate planning point vs control speed reference mismatch
        pt = control_point(snap)
        if pt and pt.get("v") is not None and ctrl.get("speed_ref") is not None:
            diff = abs(float(pt["v"]) - float(ctrl["speed_ref"]))
            if diff >= cfg["control_speed_diff_mps"]:
                if best_ref_mismatch is None or diff > best_ref_mismatch[0]:
                    cp_seq = (snap.get("consumed_planning") or {}).get("seq")
                    best_ref_mismatch = (
                        diff,
                        {
                            "source": "control_tracking",
                            "module": "Control",
                            "skill": "control-compliance",
                            "title": "控制参考车速与规划目标存在偏差",
                            "detail": f"控制模块执行的参考车速为 {ctrl['speed_ref']:.2f} m/s，而对应规划路径点的目标车速为 {pt['v']:.2f} m/s（相差 {diff:.2f} m/s）。",
                            "target_id": None,
                            "t_s": round(float(c_ts), 6),
                            "seq": seq,
                            "record_ns": str(c_ns),
                            "diff_mps": round(diff, 3),
                        },
                    )

        # Lateral tracking error (C_TRACKING)
        lat_e = ctrl.get("lateral_error")
        if lat_e is not None and abs(float(lat_e)) > cfg["control_lateral_error_m"]:
            val = abs(float(lat_e))
            if best_lat_err is None or val > best_lat_err[0]:
                best_lat_err = (
                    val,
                    {
                        "source": "control_lateral_error",
                        "module": "Control",
                        "skill": "control-compliance",
                        "title": "横向控制跟踪误差超限",
                        "detail": f"控制模块横向偏离目标路径 {float(lat_e):.2f} 米（超过 {cfg['control_lateral_error_m']} 米阈值）。",
                        "target_id": None,
                        "t_s": round(float(c_ts), 6),
                        "seq": seq,
                        "record_ns": str(c_ns),
                    },
                )

        # Unmatched receipt tracking
        if not unmatched_receipt_found:
            for r in snap.get("receipts") or []:
                if r["to"] == "control" and r["status"] in ("missing_header", "unmatched", "ambiguous"):
                    unmatched_receipt_found = True

    if best_ref_mismatch is not None:
        findings.append(best_ref_mismatch[1])
    if best_lat_err is not None:
        findings.append(best_lat_err[1])

    # Apply Low-Speed Equivalence Gate: if fired and no local contradiction, clear Control as SOURCE
    hint = "SOURCE" if findings else None
    if low_speed_gate_fired and not findings:
        hint = "CLEARED_BY_LOW_SPEED_GATE"

    return {
        "skill": "control-compliance",
        "title": SKILL_TITLES["control-compliance"],
        "applicable": True,
        "status": "anomalous" if findings else "passed",
        "summary": (
            f"检出 {len(findings)} 项控制参考或执行一致性异常。"
            if findings
            else (
                "触发低速等价门控：规划与控制参考均处于驻停区间，执行层忠实跟随规划。"
                if low_speed_gate_fired
                else "控制指令、踏板输出与所用规划参考点保持一致。"
            )
        ),
        "gates_triggered": gates,
        "responsibility_hint": hint,
        "metrics": {
            "control_message_count": len(ctrl_rows),
            "max_ref_speed_diff_mps": round(best_ref_mismatch[0], 3) if best_ref_mismatch else None,
            "max_lateral_error_m": round(best_lat_err[0], 3) if best_lat_err else None,
            "low_speed_gate_fired": low_speed_gate_fired,
            "unmatched_receipt_observed": unmatched_receipt_found,
            "violation_speed_alignment": local_snapshot["anchor"] if local_snapshot else None,
        },
        "findings": findings,
        "failure_reason": None,
    }


# ---------------------------------------------------------------------------
# Skill 6: attribution-gating (Deterministic HINT Guardrail Synthesizer)
# ---------------------------------------------------------------------------


def skill_attribution_gating(
    skill_results: list[dict[str, Any]],
    stl_result: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Apply HINT source-attribution guardrails deterministically over Skills 1-5."""
    by_name = {s["skill"]: s for s in skill_results}
    all_gates: list[str] = []
    module_findings: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for s in skill_results:
        all_gates.extend(s.get("gates_triggered") or [])
        for f in s.get("findings") or []:
            mod = f.get("module")
            if mod in ("Prediction", "Planning", "Control"):
                module_findings[mod].append(f)

    # Guardrail 1: Prediction Output-Integrity takes upstream priority if priority=IGNORE with trajectories
    integrity = by_name.get("prediction-output-integrity") or {}
    fidelity = by_name.get("prediction-fidelity") or {}
    timeliness = by_name.get("prediction-timeliness") or {}
    planning = by_name.get("planning-feasibility") or {}
    control = by_name.get("control-compliance") or {}

    ranked_modules: list[dict[str, Any]] = []
    weights = {
        "prediction_output_integrity": 100,
        "prediction_error": 92,
        "prediction_static_motion": 88,
        "prediction_moving_empty": 84,
        "prediction_timeliness": 76,
        "control_tracking": 90,
        "missing_input": 86,
        "control_actuation": 82,
        "control_lateral_error": 75,
        "planning_estop": 85,
        "planning_empty_trajectory": 85,
        "planning_status": 82,
        "planning_stop_near_violation": 78,
        "planning_accel_bounds": 68,
        "planning_time_order": 70,
        "prediction_status": 72,
        "prediction_probability": 65,
    }

    for mod in ("Prediction", "Planning", "Control"):
        flist = module_findings.get(mod) or []
        if not flist:
            continue
        top_score = max(weights.get(f.get("source", ""), 50) for f in flist)
        # Demote Control slightly if low-speed equivalence gate fired and only weak anomalies exist
        if mod == "Control" and (control.get("metrics") or {}).get("low_speed_gate_fired") and top_score < 85:
            top_score -= 20
            all_gates.append("attribution_gate_demoted_control_under_low_speed_stop")
        ranked_modules.append(
            {
                "module": mod,
                "score": top_score,
                "finding_count": len(flist),
                "role": "SOURCE_CANDIDATE",
                "sources": sorted({f.get("source", "") for f in flist}),
            }
        )

    ranked_modules.sort(key=lambda x: (-x["score"], ("Prediction", "Planning", "Control").index(x["module"])))

    # Mark upstream vs downstream roles cleanly when multiple modules have anomalies
    if len(ranked_modules) >= 2:
        ranked_modules[0]["role"] = "PRIMARY_CANDIDATE"
        for item in ranked_modules[1:]:
            item["role"] = "SECONDARY_OR_PROPAGATED"
    elif len(ranked_modules) == 1:
        ranked_modules[0]["role"] = "PRIMARY_CANDIDATE"

    violations = (stl_result or {}).get("violations") or []
    if ranked_modules:
        top = ranked_modules[0]
        mod_zh = {"Prediction": "预测模块", "Planning": "规划模块", "Control": "控制模块"}.get(top["module"], top["module"])
        status = "anomalous"
        summary = f"经 6 项交叉诊断检查综合判定，建议优先排查{mod_zh}（共检出 {top['finding_count']} 项直接异常证据）。"
        hint = top["module"]
    elif violations:
        status = "passed"
        summary = f"实时 STL 检出 {len(violations)} 项规约违反，但 5 项模块异常检查均未触发明确故障阈值，建议结合智能体工具进一步深查。"
        hint = None
    else:
        status = "passed"
        summary = "所选窗口内证据不足或未检出显著跨模块故障，不输出无依据的确定性根因。"
        hint = None

    return {
        "skill": "attribution-gating",
        "title": SKILL_TITLES["attribution-gating"],
        "applicable": True,
        "status": status,
        "summary": summary,
        "gates_triggered": sorted(set(all_gates)),
        "responsibility_hint": hint,
        "metrics": {
            "ranked_candidates": ranked_modules,
            "stl_violation_count": len(violations),
            "skills_executed": len(skill_results) + 1,
        },
        "findings": [],
        "failure_reason": None,
    }


def run_all_hint_skills(
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    *,
    target_id: int | None = None,
    stl_result: dict[str, Any] | None = None,
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run all 6 executable HINT diagnostic skills in canonical order."""
    s1 = skill_prediction_fidelity(db, info, start_s, end_s, target_id=target_id, settings=settings)
    s2 = skill_prediction_output_integrity(db, info, start_s, end_s, target_id=target_id)
    s3 = skill_prediction_timeliness(db, info, start_s, end_s, stl_result=stl_result, target_id=target_id, settings=settings)
    s4 = skill_planning_feasibility(db, info, start_s, end_s, stl_result=stl_result, target_id=target_id, settings=settings)
    s5 = skill_control_compliance(db, info, start_s, end_s, stl_result=stl_result, settings=settings)
    s6 = skill_attribution_gating([s1, s2, s3, s4, s5], stl_result=stl_result)
    skills = [s1, s2, s3, s4, s5, s6]
    all_findings = []
    for s in (s1, s2, s3, s4, s5):
        all_findings.extend(s.get("findings") or [])
    return {
        "skills": skills,
        "findings": all_findings,
        "ranked_candidates": s6["metrics"].get("ranked_candidates") or [],
        "gates_triggered": s6.get("gates_triggered") or [],
    }
