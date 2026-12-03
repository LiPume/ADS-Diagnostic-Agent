"""Time-aligned Apollo views over the six indexed topics."""
from __future__ import annotations

import bisect
import math

from apollo_store import NS, TOPICS, compact_message, payload

# Refuse to carry snapshots across a logging interruption. Explicit receipt
# references can still resolve an older plan and report its actual timestamp.
FRESH_NS = NS


def latest(db, kind, ns):
    return db.execute("select * from messages where kind=? and ns<=? order by ns desc,id desc limit 1",
                      (kind, ns)).fetchone()


def link(db, consumer, producer, start, consumer_kind):
    result = {"from": producer, "to": consumer_kind, "seq": None, "t_s": None,
              "consumer_seq": None, "consumer_t_s": None, "status": "no_consumer"}
    if consumer is None:
        return result, None
    result.update(consumer_seq=consumer["seq"], consumer_t_s=(consumer["ns"]-start)/NS)
    if consumer["receipt"] is None:
        result["status"] = "missing_header"
        return result, None
    matches = db.execute("select * from messages where kind=? and header=? limit 2",
                         (producer,consumer["receipt"])).fetchall()
    if len(matches) != 1 or matches[0]["ns"] > consumer["ns"]:
        result["status"] = "ambiguous" if len(matches) > 1 else "unmatched"
        return result, None
    row = matches[0]
    result.update(status="matched", seq=row["seq"], t_s=(row["ns"]-start)/NS,
                  record_ns=str(row["ns"]), consumer_record_ns=str(consumer["ns"]))
    return result, row


def read_snapshot(db, start, ns):
    rows, messages, data = {}, {}, {}
    for kind in TOPICS:
        row = latest(db, kind, ns)
        rows[kind] = row if row is not None and ns-row["ns"] <= FRESH_NS else None
        if row is not None:
            messages[kind] = {**compact_message(row,start), "age_s": (ns-row["ns"])/NS, "fresh": rows[kind] is not None}
        data[kind] = {**payload(row), **messages[kind]} if rows[kind] is not None else None
    control_plan, used_plan = link(db, rows["control"], "planning", start, "control")
    plan_pred, used_pred = link(db, used_plan, "prediction", start, "planning")
    public_pred, _ = link(db, rows["planning"], "prediction", start, "planning")
    def expand(row):
        return {**payload(row), **compact_message(row,start)} if row is not None else None
    return {"t_s": (ns-start)/NS, "messages": messages, "ego": data["ego"], "chassis": data["chassis"],
            "objects": (data["objects"] or {}).get("items", []), "predictions": (data["prediction"] or {}).get("items", []),
            "planning": data["planning"], "control": data["control"], "receipts": [plan_pred, control_plan],
            "consumed_planning": expand(used_plan), "consumed_prediction": expand(used_pred),
            "published_planning_input": public_pred}


def interpolate(rows, t, keys):
    """Interpolate only between consecutive trajectory points bracketing t."""
    if not rows or any(p.get("dt") is None for p in rows):
        return None
    times = [p["dt"] for p in rows]
    if any(a > b for a,b in zip(times,times[1:])):
        return None
    i = bisect.bisect_left(times, t)
    if i < len(rows) and times[i] == t:
        result = [rows[i].get(k) for k in keys]
        return result if None not in result else None
    if i == 0 or i == len(rows):
        return None
    a,b = rows[i-1:i+1]
    if any(a.get(k) is None or b.get(k) is None for k in keys):
        return None
    u = (t-times[i-1])/(times[i]-times[i-1])
    return [a[k]+u*(math.remainder(b[k]-a[k],2*math.pi) if k == "heading" else b[k]-a[k]) for k in keys]


def forecast(db, obj, issued_ns, horizon):
    """Same-ID later perception at the prediction's simulation time plus horizon."""
    if obj is None or obj["origin_s"] is None or not obj["modes"]:
        return []
    t = obj["origin_s"] + horizon
    args = (obj["id"],t,issued_ns)
    a = db.execute("select stamp,ns,x,y from observations where target=? and stamp<=? and ns>=? order by stamp desc limit 1", args).fetchone()
    b = db.execute("select stamp,ns,x,y from observations where target=? and stamp>=? and ns>=? order by stamp limit 1", args).fetchone()
    if a is None or b is None or b["stamp"]-a["stamp"] > 0.101 or a["ns"] > b["ns"]:
        return []
    u = (t-a["stamp"])/(b["stamp"]-a["stamp"]) if b["stamp"] != a["stamp"] else 0
    truth = [a[c]+u*(b[c]-a[c]) for c in ("x","y")]
    values = []
    for i, mode in enumerate(obj["modes"]):
        xy = interpolate(mode["points"],horizon,("x","y"))
        if xy is not None:
            values.append({"mode": i, "probability": mode["probability"], "error_m": math.dist(xy,truth),
                           "forecast_xy": xy, "observed_xy": truth, "observation_ns": [str(a["ns"]),str(b["ns"])]})
    return values


def downstream_chain(db, start, pred_row):
    if pred_row is None or pred_row["header"] is None:
        return None

    def unique_header(kind, row):
        matches = db.execute("select id from messages where kind=? and header=? limit 2",
                             (kind, row["header"])).fetchall()
        return len(matches) == 1 and matches[0]["id"] == row["id"]

    def consumers_for(p_row):
        if not unique_header("prediction", p_row):
            return []
        plans = db.execute(
            "select * from messages where kind='planning' and receipt=? and ns>=? order by ns limit 6",
            (p_row["header"], p_row["ns"]),
        ).fetchall()
        out = []
        for plan in plans:
            p_data = payload(plan)
            ctrls = (
                db.execute(
                    "select * from messages where kind='control' and receipt=? and ns>=? order by ns limit 16",
                    (plan["header"], plan["ns"]),
                ).fetchall()
                if plan["header"] is not None and unique_header("planning", plan)
                else []
            )
            c_items = []
            for ctrl in ctrls:
                c_data = payload(ctrl)
                c_items.append(
                    {
                        "seq": ctrl["seq"],
                        "t_s": (ctrl["ns"] - start) / NS,
                        "record_ns": str(ctrl["ns"]),
                        "speed_ref": c_data.get("speed_ref"),
                        "accel_ref": c_data.get("accel_ref"),
                        "throttle": c_data.get("throttle"),
                        "brake": c_data.get("brake"),
                        "status": c_data.get("status"),
                    }
                )
            out.append(
                {
                    "seq": plan["seq"],
                    "t_s": (plan["ns"] - start) / NS,
                    "record_ns": str(plan["ns"]),
                    "status": p_data.get("status"),
                    "decisions": p_data.get("decisions", []),
                    "point_count": len(p_data.get("points", [])),
                    "control_count": len(c_items),
                    "controls": c_items,
                }
            )
        return out

    direct = consumers_for(pred_row)
    nearest = None
    ambiguous = not direct and not unique_header("prediction", pred_row)
    if not direct and not ambiguous:
        nearby = db.execute(
            "select * from messages where kind='prediction' and ns between ? and ? and header is not null order by abs(ns - ?) limit 18",
            (pred_row["ns"] - NS // 4, pred_row["ns"] + NS // 4, pred_row["ns"]),
        ).fetchall()
        for cand in nearby:
            if cand["id"] == pred_row["id"]:
                continue
            cand_plans = consumers_for(cand)
            if any(p["control_count"] for p in cand_plans):
                nearest = {
                    "prediction_seq": cand["seq"],
                    "prediction_t_s": (cand["ns"] - start) / NS,
                    "planning_consumers": cand_plans,
                }
                break
    return {
        "prediction_seq": pred_row["seq"],
        "prediction_t_s": (pred_row["ns"] - start) / NS,
        "directly_consumed": bool(direct),
        "ambiguous": ambiguous,
        "planning_consumers": direct,
        "nearest_consumed": nearest,
    }


def footprint_geometry(db, frame, info, ego_geometry=None):
    if ego_geometry is None and info.get("record_revision") == "hint-canonical-v3":
        ego_geometry = {"length": 4.7, "width": 2.06, "rear_axle_offset": 2.697298 / 2}
    if ego_geometry is None:
        return {
            "computable": False,
            "reason": "当前日志未配置自车外形尺寸，可在「系统设置」或场景配置中填写长宽后计算净空。",
            "ego_corners": None,
            "planned_ego_corners": None,
            "targets": {},
        }
    from shapely.geometry import Polygon
    from shapely.ops import nearest_points

    ego_len = float(ego_geometry["length"])
    ego_wid = float(ego_geometry["width"])
    ego_off = float(ego_geometry.get("rear_axle_offset") or 0.0)

    def body(pose):
        return rectangle(*pose, ego_len, ego_wid, ego_off) if pose is not None else None

    def corners_of(poly):
        return [[round(x, 3), round(y, 3)] for x, y in list(poly.exterior.coords)[:-1]] if poly is not None else None

    ego = frame["ego"]
    obs_msg = frame["messages"].get("objects")
    ego_poly = (
        body([ego["x"], ego["y"], ego["heading"]])
        if ego and None not in (ego.get("x"), ego.get("y"), ego.get("heading"))
        else None
    )
    if not obs_msg or not frame["objects"]:
        return {
            "computable": False,
            "reason": "当前时刻缺少有效感知障碍物消息。",
            "ego_corners": corners_of(ego_poly),
            "planned_ego_corners": None,
            "targets": {},
        }
    obs_ns = int(obs_msg["record_ns"])
    clock_ok = ego is not None and abs(int(ego["record_ns"]) - obs_ns) <= 100_000_000
    measured_ego = ego_poly if clock_ok else None

    plan = frame.get("consumed_planning")
    planned_ego = None
    if plan and plan.get("header_s") is not None and int(plan["record_ns"]) <= obs_ns:
        pose = interpolate(plan.get("points") or [], obs_ns / NS - plan["header_s"], ("x", "y", "heading"))
        planned_ego = body(pose)

    targets = {}
    for obs in frame["objects"]:
        oid = obs.get("id")
        if oid is None:
            continue
        shape = (
            Polygon(obs["polygon"])
            if len(obs.get("polygon") or []) >= 3
            else rectangle(obs.get("x"), obs.get("y"), obs.get("heading"), obs.get("length"), obs.get("width"))
        )
        if shape is None or not shape.is_valid or shape.is_empty:
            targets[str(oid)] = {
                "computable": False,
                "reason": f"目标 {oid} 缺少有效外形长宽或多边形顶点。",
            }
            continue
        archived = db.execute(
            "select actual,planned,predicted from clearance where target=? and ns=?",
            (oid, obs_ns),
        ).fetchone()
        actual_line = None
        actual_m = None
        if measured_ego is not None:
            p_a, p_b = nearest_points(measured_ego, shape)
            actual_line = [[round(p_a.x, 3), round(p_a.y, 3)], [round(p_b.x, 3), round(p_b.y, 3)]]
            actual_m = float(archived["actual"]) if archived and archived["actual"] is not None else float(measured_ego.distance(shape))
        planned_line = None
        planned_m = None
        if planned_ego is not None:
            q_a, q_b = nearest_points(planned_ego, shape)
            planned_line = [[round(q_a.x, 3), round(q_a.y, 3)], [round(q_b.x, 3), round(q_b.y, 3)]]
            planned_m = float(archived["planned"]) if archived and archived["planned"] is not None else float(planned_ego.distance(shape))
        targets[str(oid)] = {
            "computable": actual_m is not None or planned_m is not None,
            "reason": None if (actual_m is not None or planned_m is not None) else "自车定位与感知时钟差超过 0.1 秒，无法计算同步净空。",
            "target_corners": corners_of(shape),
            "actual_m": round(actual_m, 4) if actual_m is not None else None,
            "actual_line": actual_line,
            "planned_m": round(planned_m, 4) if planned_m is not None else None,
            "planned_line": planned_line,
            "predicted_m": round(float(archived["predicted"]), 4) if archived and archived["predicted"] is not None else None,
            "method": "frozen_perception_frame" if archived else "footprint_approximation",
        }

    return {
        "computable": bool(measured_ego is not None or planned_ego is not None),
        "reason": None if clock_ok else "当前自车定位与感知消息时钟差超过 0.1 秒。",
        "ego_corners": corners_of(measured_ego or ego_poly),
        "planned_ego_corners": corners_of(planned_ego),
        "targets": targets,
    }


def replay(db, info, t_s, ego_geometry=None):
    start = int(info["start_ns"])
    ns = start + round(t_s*NS)
    frame = read_snapshot(db,start,ns)
    # Step between real Record timestamps. Prefer localization where available.
    kind = next((kind for kind in ("ego", "objects", "prediction", "planning", "control", "chassis")
                 if info.get("topics", {}).get(TOPICS[kind])), "ego")
    prev_ns = db.execute("select max(ns) from messages where kind=? and ns<?", (kind, ns)).fetchone()[0]
    next_ns = db.execute("select min(ns) from messages where kind=? and ns>?", (kind, ns)).fetchone()[0]
    frame["adjacent_frames"] = {"topic": TOPICS[kind],
                                "prev_s": (prev_ns-start)/NS if prev_ns is not None else None,
                                "next_s": (next_ns-start)/NS if next_ns is not None else None}
    rows = db.execute("select payload from messages where kind='ego' and ns between ? and ? order by ns",
                      (ns-8*NS, ns)).fetchall()
    path = [payload(r) for r in rows[::max(1, math.ceil(len(rows)/120))]]
    frame["trail"] = [{"x": p["x"], "y": p["y"]} for p in path if None not in (p["x"],p["y"])]
    frame["events"] = [e for e in info["events"] if abs(e["t_s"]-t_s)<=0.25]
    pred = frame["messages"].get("prediction",{})
    pred_row = latest(db, "prediction", ns)
    if pred_row is not None and ns - pred_row["ns"] > FRESH_NS:
        pred_row = None
    for obj in frame["predictions"]:
        obj["pred_seq"] = pred.get("seq")
        obj["pred_t_s"] = pred.get("t_s")
        obj["pred_record_ns"] = pred.get("record_ns")
        if obj["origin_s"] is None or not obj["modes"]:
            continue
        max_dt = max(
            (
                max((pt["dt"] for pt in m["points"] if pt.get("dt") is not None), default=3.0)
                for m in obj["modes"]
            ),
            default=3.0,
        )
        horizon_cap = max(3.0, min(6.5, float(max_dt)))
        later = db.execute(
            "select x,y,stamp,ns from observations where target=? and stamp between ? and ? and ns>=? order by stamp",
            (obj["id"], obj["origin_s"], obj["origin_s"] + horizon_cap, int(pred["record_ns"])),
        ).fetchall()
        later_3s = [r for r in later if r["stamp"] <= obj["origin_s"] + 3.0]
        stride = max(1, math.ceil(len(later_3s)/40))
        obj["observed_track"] = [{"x": r["x"], "y": r["y"], "dt": r["stamp"]-obj["origin_s"]} for r in later_3s[::stride]]
        dense_stride = max(1, math.ceil(len(later) / 120))
        obj["observed_samples"] = [
            {
                "x": round(float(r["x"]), 4),
                "y": round(float(r["y"]), 4),
                "dt": round(float(r["stamp"] - obj["origin_s"]), 4),
                "stamp": float(r["stamp"]),
                "t_s": round((int(r["ns"]) - start) / NS, 4),
            }
            for r in later[::dense_stride]
        ]
        if later and later[-1] is not later[::dense_stride][-1]:
            r = later[-1]
            obj["observed_samples"].append(
                {
                    "x": round(float(r["x"]), 4),
                    "y": round(float(r["y"]), 4),
                    "dt": round(float(r["stamp"] - obj["origin_s"]), 4),
                    "stamp": float(r["stamp"]),
                    "t_s": round((int(r["ns"]) - start) / NS, 4),
                }
            )
        obj["errors_1s"] = forecast(db,obj,int(pred["record_ns"]),1.)
        obj["errors_3s"] = forecast(db,obj,int(pred["record_ns"]),3.)
    frame["downstream"] = downstream_chain(db, start, pred_row)
    frame["clearance_geometry"] = footprint_geometry(db, frame, info, ego_geometry=ego_geometry)
    return frame


def rectangle(x, y, heading, length, width, offset=0):
    from shapely.geometry import Polygon
    if None in (x,y,heading,length,width) or length <= 0 or width <= 0:
        return None
    c,s = math.cos(heading),math.sin(heading)
    return Polygon([(x+(f+offset)*c-l*s,y+(f+offset)*s+l*c)
                    for f,l in [(length/2,width/2),(length/2,-width/2),(-length/2,-width/2),(-length/2,width/2)]])


def clearances(db, frame, info, target, obs, ego_geometry=None):
    if ego_geometry is None and info.get("record_revision") == "hint-canonical-v3":
        ego_geometry = {"length": 4.7, "width": 2.06, "rear_axle_offset": 2.697298 / 2}
    if obs is None or ego_geometry is None:
        return None, None, None, None
    from shapely.geometry import Polygon
    obs_ns = int(frame["messages"]["objects"]["record_ns"])
    archived = db.execute("select actual,planned,predicted from clearance where target=? and ns=?", (target,obs_ns)).fetchone()
    if archived:
        return *archived, "frozen_perception_frame"
    shape = (Polygon(obs["polygon"]) if len(obs["polygon"]) >= 3 else
             rectangle(obs["x"],obs["y"],obs["heading"],obs["length"],obs["width"]))
    if shape is None or not shape.is_valid or shape.is_empty:
        return None,None,None,None
    ego = frame["ego"]
    ego_len = float(ego_geometry["length"])
    ego_wid = float(ego_geometry["width"])
    ego_off = float(ego_geometry.get("rear_axle_offset") or 0.0)
    def body(pose):
        return rectangle(*pose, ego_len, ego_wid, ego_off) if pose is not None else None
    measured = body([ego["x"],ego["y"],ego["heading"]]) if ego and abs(int(ego["record_ns"])-obs_ns) <= 100_000_000 else None
    plan = frame["consumed_planning"]
    planned = None
    if plan and plan["header_s"] is not None and int(plan["record_ns"]) <= obs_ns:
        planned = body(interpolate(plan["points"],obs_ns/NS-plan["header_s"],("x","y","heading")))
    return (measured.distance(shape) if measured is not None else None,
            planned.distance(shape) if planned is not None else None, None,"footprint_approximation")


def control_point(frame):
    control, plan = frame["control"], frame["consumed_planning"]
    if not control or not plan or None in (control["reference_x"],control["reference_y"]):
        return None
    matching = [p for p in plan["points"] if p["x"] == control["reference_x"] and p["y"] == control["reference_y"]]
    return matching[0] if len(matching) == 1 else None


def analyze_window(db, info, start_s, end_s, target, ego_geometry=None):
    start = int(info["start_ns"])
    times = [start_s + (end_s-start_s)*i/100 for i in range(101)] if end_s > start_s else [start_s]
    if target is None:
        # Use the most frequently observed object in the requested window for
        # the curves. Candidate scanning below still considers every object.
        row = db.execute("select target,count(*) c from observations where ns between ? and ? group by target order by c desc,target limit 1",
                         (start+round(start_s*NS),start+round(end_s*NS))).fetchone()
        active_target = row[0] if row else None
    else:
        active_target = target
    events = [e for e in info["events"] if start_s <= e["t_s"] <= end_s and (target is None or e["target_id"] in (target,None))]
    candidates = {}
    def evidence(kind, module, title, detail, oid, msg, score=1):
        key = (kind,oid)
        if msg and start_s <= msg["t_s"] <= end_s and (key not in candidates or score>candidates[key][0]):
            candidates[key] = (score, {"source":kind,"module":module,"title":title,"detail":detail,
                               "target_id":oid,"t_s":msg["t_s"], "seq":msg["seq"],"record_ns":msg["record_ns"]})
    rows = []
    for t in times:
        frame = read_snapshot(db,start,start+round(t*NS))
        ctrl, plan = frame["control"] or {}, frame["planning"] or {}
        msg = frame["messages"]
        obs = next((o for o in frame["objects"] if o["id"]==active_target),None)
        projected = next((o for o in frame["predictions"] if o["id"]==active_target),None)
        point = control_point(frame) or {}
        errors = {}
        for obj in frame["predictions"]:
            oid = obj["id"]
            if target is not None and oid != target:
                continue
            if obj["is_static"] and obj["speed_mps"] is not None and obj["speed_mps"] >= 1.0:
                evidence("prediction_static_motion","Prediction","运动目标被标记为静态",
                         f"目标 {oid} 的静态标记为真，同条消息速度 {obj['speed_mps']:.2f} m/s，候选轨迹 {len(obj['modes'])} 条。",
                         oid,msg["prediction"],obj["speed_mps"])
            for h in (1,3):
                modes = forecast(db,obj,int(msg["prediction"]["record_ns"]),h)
                error = min((m["error_m"] for m in modes),default=None)
                if oid == active_target:
                    errors[h] = error
                if error is not None and error >= 3.0:
                    evidence("prediction_error","Prediction","预测中心与后续观测偏离",
                             f"目标 {oid} 在 {h} s 时的最佳候选中心误差 {error:.2f} m，比较同 ID 后续感知。",
                             oid,msg["prediction"],error)
        if ctrl and "no trajectory" in (ctrl.get("status_message") or "").lower():
            evidence("missing_input","Control","控制模块未收到规划路线",
                     f"控制模块提示缺少规划轨迹点；油门 {ctrl['throttle']}%，制动 {ctrl['brake']}%。",None,ctrl)
        if plan.get("status") not in (None,"OK"):
            evidence("planning_status","Planning","规划器回报运行异常",
                     f"规划模块报错，未能正常输出可行路径。",None,plan)
        for receipt in frame["receipts"]:
            consumer = frame["consumed_planning"] if receipt["to"] == "planning" else ctrl
            if receipt["status"] in ("missing_header","unmatched","ambiguous") and consumer:
                from_zh = {"prediction": "预测模块", "planning": "规划模块"}.get(receipt["from"], receipt["from"])
                to_zh = {"planning": "规划模块", "control": "控制模块"}.get(receipt["to"], receipt["to"])
                evidence("receipt_unmatched","Planning" if receipt["to"]=="planning" else "Control",
                         "未匹配到对应的上游指令",f"{from_zh}至{to_zh}在此时刻未能唯一关联到上游指令。",
                         None,consumer)
        if point.get("v") is not None and ctrl.get("speed_ref") is not None:
            err = abs(point["v"]-ctrl["speed_ref"])
            if err >= 1.0:
                evidence("control_tracking","Control","所用规划点与控制参考速度存在差异",
                         f"控制 #{ctrl['seq']} 的参考速度 {ctrl['speed_ref']:.2f} m/s，匹配规划 #{frame['consumed_planning']['seq']} 同坐标点 {point['v']:.2f} m/s。",
                         None,ctrl,err)
        actual,planned,predicted,geometry = clearances(db,frame,info,active_target,obs,ego_geometry=ego_geometry)
        actions = [d["action"] for d in plan.get("decisions",[]) if active_target is None or d["id"]==active_target]
        rows.append({"t_s":t, "target_speed_mps": (obs or {}).get("speed_mps"),
                     "is_static": (projected or {}).get("is_static"), "prediction_error_m": errors.get(1),
                     "prediction_error_3s_m":errors.get(3), "plan_speed_mps":point.get("v"), "plan_accel_mps2":point.get("a"),
                     "control_speed_ref":ctrl.get("speed_ref"),"actual_speed_mps": (frame["chassis"] or {}).get("speed_mps"),
                     "control_accel_ref":ctrl.get("accel_ref"),"throttle":ctrl.get("throttle"),"brake":ctrl.get("brake"),
                     "clearance_m":actual,"plan_clearance_m":planned,"predicted_clearance_m":predicted,"geometry":geometry,
                     "decisions":actions,"receipt_status":frame["receipts"][-1]["status"]})
    events.extend(v for _,v in candidates.values())
    events.sort(key=lambda e:e["t_s"])
    return {"start_s":start_s,"end_s":end_s,"target_id":active_target,"samples":rows,"events":events,
            "method":"最多 101 个均匀 Record 时间采样点，超过 1 秒的历史快照视为缺失。预测误差为同 ID 后续观测与所有可比较候选中的最小中心误差；预测和感知使用消息仿真时钟。规划速度/加速度取控制完整输入头唯一匹配的规划，且参考坐标精确唯一。净空使用冻结场景车身尺寸或有逐帧验证的既有净空表。窗口呈现候选现象，不判断事故责任。"}
