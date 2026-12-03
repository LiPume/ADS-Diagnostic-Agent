"""Expected outcomes from small indexed traces, plus regression on actual Record anchors."""
from contextlib import closing
import json
import sqlite3

import pytest

from apollo_store import ApolloStore, NS, pack
from hint_stl import run_live_stl_monitor

GEO = {"length": 4.0, "width": 2.0, "rear_axle_offset": 0.0}
SIGNALS = {"available": True, "signals": [{"id": "A", "stop_lines": [[[5, -3], [5, 3]]]}]}
JUNCTION = {"available": True, "junctions": [{"points": [[-1, -4], [50, -4], [50, 4], [-1, 4]]}]}
OBS = {"x": 3., "y": 0, "heading": 0., "length": 4., "width": 2.}


def poses(end, speed=5, start=0, x=lambda t: 0):
    return [("ego", i / 10, {"x": x(i / 10), "y": 0, "heading": 0,
                              "speed_mps": speed(i / 10) if callable(speed) else speed})
            for i in range(round(start*10), round(end*10)+1)]


def monitor(rows, start, end, env=None, geometry=GEO, info=None):
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.execute("create table messages(kind text, ns integer, payload blob)")
        db.executemany("insert into messages values(?,?,?)", [(k, round(t*NS), pack(p)) for k,t,p in rows])
        result = run_live_stl_monitor(db, {"start_ns": 0, "first_ego_s": 0, **(info or {})}, start, end,
                                      ego_geometry=geometry, map_data=env)
    json.dumps(result, allow_nan=False)
    return {r["name"]: r for r in result["rules"]}, result


def test_zero_missing_stale_and_absent_obstacle_topic():
    rows = poses(0.8, speed=None)
    rules, result = monitor(rows + [("objects", .2, {"items": []}), ("chassis", .5, {"speed_mps": 0})], 0, .8)
    assert result["observation_counts"]["obstacles"] == {"missing": 2, "empty": 6, "stale": 1}
    assert result["observation_counts"]["speed"] == {"missing": 5, "zero": 4}
    assert rules["NO_COLLISION"]["verdict"] == "UNKNOWN"
    assert rules["NO_COLLISION"]["violated"] is None
    assert monitor(rows, 0, .8)[0]["NO_COLLISION"]["verdict"] == "NOT_APPLICABLE"
    empty_rules, _ = monitor(rows + [("objects", .2, {"items": []})], .2, .7)
    assert empty_rules["NO_COLLISION"]["verdict"] == "PASS"
    assert empty_rules["NO_COLLISION"]["robustness"] is None  # no fictitious clearance in metres
    assert monitor(rows + [("objects", .1, {})], .2, .3)[0]["NO_COLLISION"]["verdict"] == "UNKNOWN"


def test_obstacle_and_chassis_alignment_never_reads_future_and_uses_fresh_prewindow():
    rows = poses(12, speed=None)
    rows += [("objects", 5.1, {"items": [OBS]}), ("chassis", 5.1, {"speed_mps": 1})]
    rules, result = monitor(rows, 5, 5.6)
    collision = rules["NO_COLLISION"]
    assert collision["first_violation_ns"] == str(round(5.1*NS))
    assert collision["first_violation_t_s"] == 5.1
    assert result["observation_counts"]["speed"] == {"missing": 1, "observed": 6}
    _, pre = monitor(rows, 5.2, 5.6)
    assert pre["observation_counts"]["speed"] == {"observed": 5}
    assert pre["observation_counts"]["obstacles"] == {"observed": 5}
    assert monitor(rows, 11, 12)[0]["NO_STUCK"]["verdict"] == "UNKNOWN"
    assert monitor(rows, 11, 12)[1]["observation_counts"]["speed"] == {"stale": 11}


def test_partial_obstacles_preserve_a_witness_but_cannot_prove_clearance():
    rows = poses(.2)
    def rule(items, geo=GEO):
        return monitor(rows + [("objects", 0, {"items": items})], 0, .2, geometry=geo)[0]["NO_COLLISION"]
    assert rule([{}, OBS])["verdict"] == "FAIL"
    assert rule([{}, dict(OBS, x=40)])["verdict"] == "UNKNOWN"
    assert rule([OBS], None)["verdict"] == "UNKNOWN"
    assert rule([dict(OBS, x=4.5)])["verdict"] == "FAIL"  # exactly 0.5 m
    assert rule([dict(OBS, x=4.501)])["verdict"] == "PASS"


@pytest.mark.parametrize(("speed", "end", "expected"), [
    (None, 12, "UNKNOWN"), (0, 10, "FAIL"), (1, 10, "PASS"), (0, 9.9, "UNKNOWN"),
    (lambda t: 0.6 if t == 10 else 0, 10, "PASS"),
    (lambda t: None if t == 7 else 0, 10, "UNKNOWN"),
])
def test_recovery_horizon_endpoints_and_record_relative_startup(speed, end, expected):
    rules, result = monitor(poses(end, speed, start=5), 5, end)
    assert rules["NO_STUCK"]["verdict"] == expected
    assert rules["NO_STUCK"]["first_violation_t_s"] == (5.0 if expected == "FAIL" else None)
    assert sum(result["verdict_counts"].values()) == 8


def test_internal_gap_does_not_establish_continuous_stop():
    rows = [row for row in poses(10.1, 0, start=5) if not 6 < row[1] < 8]
    rules, result = monitor(rows, 5, 10.1)
    assert rules["NO_STUCK"]["verdict"] == "UNKNOWN"
    assert result["sample_span"] == {"start_s": 5., "end_s": 10.1, "gap_count": 1}


def test_distinct_violations_return_real_indexed_anchors():
    rows = poses(12, 0) + [("objects", i, {"items": [OBS]}) for i in range(13)]
    rules, result = monitor(rows, 0, 12, JUNCTION)
    assert {r["name"] for r in result["violations"]} == {"NO_COLLISION", "NO_STUCK", "SAFE_MERGE"}
    assert all(rules[name]["verdict"] == "FAIL" for name in ("NO_COLLISION", "NO_STUCK", "SAFE_MERGE"))
    assert result["violations"][0]["first_violation_ns"] == "0"


@pytest.mark.parametrize(("x", "speed", "color", "sid", "expected"), [
    (lambda t: 2, 0, "RED", "A", "PASS"),               # stopped upstream
    (lambda t: 2+8*t, 8, "RED", "A", "FAIL"),           # sustained high-speed entry
    (lambda t: 2.2+8*t, 8, "RED", "A", "FAIL"),         # a sample lands exactly on the line
    (lambda t: 2+8*t, 8, "GREEN", "A", "PASS"),
    (lambda t: 2+8*t, 8, "RED", "other", "UNKNOWN"),    # red belongs to another signal
    (lambda t: 2+8*t, 8, "UNKNOWN", "A", "UNKNOWN"),
])
def test_red_line_same_signal_and_forward_sweep(x, speed, color, sid, expected):
    rows = poses(.5, speed, x=x) + [("traffic_light", 0, {"lights": [{"id": sid, "color": color}]})]
    rules, _ = monitor(rows, 0, .5, SIGNALS)
    assert rules["RED_LIGHT_COMPLIANCE"]["verdict"] == expected
    assert rules["RED_LIGHT_COMPLIANCE"]["definition_variant"] == "product_red_entry_v1"
    assert "v_ego > 3" in rules["RED_LIGHT_COMPLIANCE"]["source_formula"]
    assert monitor(rows, 0, .5)[0]["RED_LIGHT_COMPLIANCE"]["verdict"] == "NOT_APPLICABLE"


def test_switching_light_or_only_future_red_at_crossing_is_unknown():
    rows = poses(.5, 8, x=lambda t: 2+8*t)
    green = ("traffic_light", 0, {"lights": [{"id": "A", "color": "GREEN"}]})
    red = ("traffic_light", .2, {"lights": [{"id": "A", "color": "RED"}]})
    for lights in ([green, red], [red]):
        assert monitor(rows+lights, 0, .5, SIGNALS)[0]["RED_LIGHT_COMPLIANCE"]["verdict"] == "UNKNOWN"


def test_real_scene04_preserves_archived_19_and_anchors_live_violations():
    store = ApolloStore()
    if not (store.cache / "scene04.sqlite").is_file():
        pytest.skip("未安装 Scene 04 原始记录索引")
    info = store.scene("scene04")
    historical = [row["name"] for row in info.get("stl", [])]
    with store._connection("scene04") as db:
        result = run_live_stl_monitor(db, info, 0, info["duration_s"],
                                      map_data=store.environment("scene04")["map"],
                                      ego_geometry=store.get_scene_geometry("scene04"))
        assert len(historical) == 19 and len(result["rules"]) == 8
        assert all(r["name"] in historical for r in result["rules"])
        assert "NO_COLLISION" in {r["name"] for r in result["violations"]}
        for rule in result["violations"]:
            assert db.execute("select 1 from messages where kind='ego' and ns=?",
                              (int(rule["first_violation_ns"]),)).fetchone()


def test_stop_goal_requires_stopping_before_same_line_not_after_leaving_it():
    env = {"available": True, "stop_signs": [{"id": "S", "stop_lines": [[[5,-3], [5,3]]]}]}
    stopped_before = poses(6, 0, x=lambda t: 1)
    passed_then_stopped = poses(6, speed=lambda t: 8 if t < 2 else 0, x=lambda t: min(8*t, 16))
    assert monitor(stopped_before, 0, 6, env)[0]["STOP_LINE_COMPLIANCE"]["verdict"] == "PASS"
    assert monitor(passed_then_stopped, 0, 6, env)[0]["STOP_LINE_COMPLIANCE"]["verdict"] == "FAIL"
    assert monitor(passed_then_stopped, 0, 4.9, env)[0]["STOP_LINE_COMPLIANCE"]["verdict"] == "UNKNOWN"


def test_obstacle_behind_does_not_trigger_nudge_and_confirmed_ahead_does():
    base = poses(6, 2.2)
    def scenario(x):
        return base + [("objects", i/10, {"items": [dict(OBS, x=x)]}) for i in range(61)]
    assert monitor(scenario(-5.0), 0, 6)[0]["OBSTACLE_NUDGE"]["verdict"] == "PASS"
    assert monitor(scenario(8.0), 0, 6)[0]["OBSTACLE_NUDGE"]["verdict"] == "FAIL"


def test_intermediate_light_change_between_localisation_samples_remains_unknown():
    rows = poses(.5, 8, x=lambda t: 2+8*t)
    for t, color in [(0, "RED"), (.13, "GREEN"), (.18, "RED")]:
        rows.append(("traffic_light", t, {"lights": [{"id": "A", "color": color}]}))
    assert monitor(rows, 0, .5, SIGNALS)[0]["RED_LIGHT_COMPLIANCE"]["verdict"] == "UNKNOWN"


def test_malformed_perception_descriptor_and_legacy_empty_cannot_prove_clearance():
    from google.protobuf import descriptor_pb2, descriptor_pool, message_factory
    from apollo_decode import project

    fd = descriptor_pb2.FileDescriptorProto(name="observation_presence.proto", syntax="proto2")
    fd.message_type.add(name="Missing")
    point = fd.message_type.add(name="Point")
    for n, name in enumerate(("x", "y"), 1):
        point.field.add(name=name, number=n, type=1, label=1)
    obs = fd.message_type.add(name="Object")
    obs.field.add(name="position", number=1, type=11, type_name=".Point", label=1)
    msg = fd.message_type.add(name="Observations")
    msg.field.add(name="perception_obstacle", number=1, type=11, type_name=".Object", label=3)
    msg.field.add(name="error_code", number=2, type=5, label=1)
    schemas = descriptor_pool.DescriptorPool().Add(fd).message_types_by_name
    broken = project("objects", message_factory.GetMessageClass(schemas["Missing"])())
    correct = message_factory.GetMessageClass(schemas["Observations"])
    for data, verdict in [(broken, "UNKNOWN"), (project("objects", correct()), "PASS"),
                          (project("objects", correct(error_code=1)), "UNKNOWN"), ({"items": []}, "UNKNOWN")]:
        rows = poses(.2) + [("objects", 0, data)]
        assert monitor(rows, 0, .2, info={"schema_version": 5})[0]["NO_COLLISION"]["verdict"] == verdict


def test_junction_dwell_vs_observed_exit_and_unknown_truncated_dwell():
    env = {"available": True, "junctions": [{"points": [[-2,-4], [4,-4], [4,4], [-2,4]]}],
           "crosswalks": [{"points": [[14,-2], [15,-2], [15,2], [14,2]]}]}
    rule = "NO_STOP_IN_JUNCTION"
    assert monitor(poses(5, 0), 0, 5, env)[0][rule]["verdict"] == "FAIL"
    assert monitor(poses(5, 3, x=lambda t: t*3), 0, 5, env)[0][rule]["verdict"] == "PASS"
    assert monitor(poses(.8, 0), 0, .8, env)[0][rule]["verdict"] == "UNKNOWN"


def test_lane_change_observed_drift_vs_safe_clearance():
    def check(other_x):
        rows = []
        for _, t, pose in poses(2, 2):
            rows.append(("ego", t, dict(pose, y=2*t)))
            rows.append(("objects", t, {"items": [dict(OBS, x=other_x, y=2*t)]}))
        return monitor(rows, 0, 2)[0]["SAFE_LANE_CHANGE"]
    assert check(4.4)["verdict"] == "FAIL"
    assert check(5.1)["verdict"] == "PASS"


def test_leading_pose_gap_reports_partial_observation_without_claiming_full_pass():
    rows = poses(2, start=1) + [("objects", 1.1, {"items": []}), ("objects", 1.6, {"items": []})]
    rules, _ = monitor(rows, 0, 2)
    rule = rules["NO_COLLISION"]
    assert rule["verdict"] == "UNKNOWN"
    assert rule["coverage"] == {"total_frames": 11, "decidable_frames": 10, "window_covered": False}
    assert "定位从 1.00 秒才开始" in rule["reason"] and "1 帧无法算出" in rule["reason"]
    assert monitor(rows, 1.1, 2)[0]["NO_COLLISION"]["verdict"] == "PASS"


def test_red_interval_coverage_includes_both_endpoints_of_first_sweep():
    rows = [("ego", t, {"x": 0, "y": 0, "heading": 0, "speed_mps": 0}) for t in (.2, .4, .6)]
    rows.append(("traffic_light", 0., {"lights": [{"id": "A", "color": "RED"}]}))
    rule = monitor(rows, 0., .6, SIGNALS)[0]["RED_LIGHT_COMPLIANCE"]
    assert rule["verdict"] == "PASS" and rule["coverage"]["total_frames"] == 2
