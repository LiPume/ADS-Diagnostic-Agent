"""Productization regression tests: Model Config Center, HINT STL/Skills, anti-hardcoding, and error handling."""

from __future__ import annotations

import json
import os
import stat
import time
from types import SimpleNamespace

import pytest
from cyber_record.record import Record
from fastapi.testclient import TestClient
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

import hint_agent
from apollo_store import ApolloStore
from server import app as api
from server.history import Reports
from server.model_config import ModelConfigStore


def _build_proto_classes():
    """Build minimal genuine Apollo-compatible proto2 descriptors for synthetic Cyber RT records."""
    fd = descriptor_pb2.FileDescriptorProto(
        name="synthetic_apollo.proto", package="synapollo", syntax="proto2"
    )
    # Enum ErrorCode
    err_enum = fd.enum_type.add(name="ErrorCode")
    err_enum.value.add(name="OK", number=0)
    err_enum.value.add(name="PLANNING_ERROR", number=2)
    # Enum Priority
    prio_enum = fd.enum_type.add(name="Priority")
    prio_enum.value.add(name="CAUTION", number=1)
    prio_enum.value.add(name="NORMAL", number=2)
    prio_enum.value.add(name="IGNORE", number=3)

    # StatusPb
    st = fd.message_type.add(name="StatusPb")
    st.field.add(name="error_code", number=1, type=14, type_name=".synapollo.ErrorCode", label=1)
    st.field.add(name="msg", number=2, type=9, label=1)

    # Header
    hdr = fd.message_type.add(name="Header")
    hdr.field.add(name="timestamp_sec", number=1, type=1, label=1)
    hdr.field.add(name="module_name", number=2, type=9, label=1)
    hdr.field.add(name="sequence_num", number=3, type=13, label=1)
    hdr.field.add(name="status", number=4, type=11, type_name=".synapollo.StatusPb", label=1)

    # Point3D
    pt3 = fd.message_type.add(name="Point3D")
    pt3.field.add(name="x", number=1, type=1, label=1)
    pt3.field.add(name="y", number=2, type=1, label=1)

    # Pose + LocalizationEstimate
    pose = fd.message_type.add(name="Pose")
    pose.field.add(name="position", number=1, type=11, type_name=".synapollo.Point3D", label=1)
    pose.field.add(name="linear_velocity", number=2, type=11, type_name=".synapollo.Point3D", label=1)
    pose.field.add(name="heading", number=3, type=1, label=1)
    loc = fd.message_type.add(name="LocalizationEstimate")
    loc.field.add(name="header", number=1, type=11, type_name=".synapollo.Header", label=1)
    loc.field.add(name="pose", number=2, type=11, type_name=".synapollo.Pose", label=1)

    # Chassis
    ch = fd.message_type.add(name="Chassis")
    ch.field.add(name="header", number=1, type=11, type_name=".synapollo.Header", label=1)
    ch.field.add(name="speed_mps", number=2, type=1, label=1)
    ch.field.add(name="throttle_percentage", number=3, type=1, label=1)
    ch.field.add(name="brake_percentage", number=4, type=1, label=1)
    ch.field.add(name="steering_percentage", number=5, type=1, label=1)

    # PerceptionObstacle + PerceptionObstacles
    po = fd.message_type.add(name="PerceptionObstacle")
    po.field.add(name="id", number=1, type=5, label=1)
    po.field.add(name="position", number=2, type=11, type_name=".synapollo.Point3D", label=1)
    po.field.add(name="theta", number=3, type=1, label=1)
    po.field.add(name="velocity", number=4, type=11, type_name=".synapollo.Point3D", label=1)
    po.field.add(name="length", number=5, type=1, label=1)
    po.field.add(name="width", number=6, type=1, label=1)
    pos = fd.message_type.add(name="PerceptionObstacles")
    pos.field.add(name="header", number=1, type=11, type_name=".synapollo.Header", label=1)
    pos.field.add(name="perception_obstacle", number=2, type=11, type_name=".synapollo.PerceptionObstacle", label=3)

    # PathPoint + TrajectoryPoint + Trajectory
    pp = fd.message_type.add(name="PathPoint")
    pp.field.add(name="x", number=1, type=1, label=1)
    pp.field.add(name="y", number=2, type=1, label=1)
    pp.field.add(name="theta", number=3, type=1, label=1)
    tp = fd.message_type.add(name="TrajectoryPoint")
    tp.field.add(name="path_point", number=1, type=11, type_name=".synapollo.PathPoint", label=1)
    tp.field.add(name="v", number=2, type=1, label=1)
    tp.field.add(name="a", number=3, type=1, label=1)
    tp.field.add(name="relative_time", number=4, type=1, label=1)
    traj = fd.message_type.add(name="Trajectory")
    traj.field.add(name="probability", number=1, type=1, label=1)
    traj.field.add(name="trajectory_point", number=2, type=11, type_name=".synapollo.TrajectoryPoint", label=3)

    # ObstaclePriority + PredictionObstacle + PredictionObstacles
    op = fd.message_type.add(name="ObstaclePriority")
    op.field.add(name="priority", number=1, type=14, type_name=".synapollo.Priority", label=1)
    pro = fd.message_type.add(name="PredictionObstacle")
    pro.field.add(name="perception_obstacle", number=1, type=11, type_name=".synapollo.PerceptionObstacle", label=1)
    pro.field.add(name="timestamp", number=2, type=1, label=1)
    pro.field.add(name="is_static", number=3, type=8, label=1)
    pro.field.add(name="trajectory", number=4, type=11, type_name=".synapollo.Trajectory", label=3)
    pro.field.add(name="priority", number=5, type=11, type_name=".synapollo.ObstaclePriority", label=1)
    pros = fd.message_type.add(name="PredictionObstacles")
    pros.field.add(name="header", number=1, type=11, type_name=".synapollo.Header", label=1)
    pros.field.add(name="prediction_obstacle", number=2, type=11, type_name=".synapollo.PredictionObstacle", label=3)

    # Planning
    estop = fd.message_type.add(name="EStop")
    estop.field.add(name="is_estop", number=1, type=8, label=1)
    estop.field.add(name="reason", number=2, type=9, label=1)
    pdata = fd.message_type.add(name="PlanningData")
    pdata.field.add(name="prediction_header", number=1, type=11, type_name=".synapollo.Header", label=1)
    pdebug = fd.message_type.add(name="PlanningDebug")
    pdebug.field.add(name="planning_data", number=1, type=11, type_name=".synapollo.PlanningData", label=1)
    od_wrap = fd.message_type.add(name="ObjectDecisions")
    dec_res = fd.message_type.add(name="DecisionResult")
    dec_res.field.add(name="object_decision", number=1, type=11, type_name=".synapollo.ObjectDecisions", label=1)
    plan = fd.message_type.add(name="ADCTrajectory")
    plan.field.add(name="header", number=1, type=11, type_name=".synapollo.Header", label=1)
    plan.field.add(name="trajectory_point", number=2, type=11, type_name=".synapollo.TrajectoryPoint", label=3)
    plan.field.add(name="estop", number=3, type=11, type_name=".synapollo.EStop", label=1)
    plan.field.add(name="debug", number=4, type=11, type_name=".synapollo.PlanningDebug", label=1)
    plan.field.add(name="decision", number=5, type=11, type_name=".synapollo.DecisionResult", label=1)
    od_wrap.field.add(name="decision", number=1, type=11, type_name=".synapollo.Point3D", label=3)

    # Control
    lon = fd.message_type.add(name="SimpleLongitudinalDebug")
    lon.field.add(name="speed_reference", number=1, type=1, label=1)
    lon.field.add(name="acceleration_reference", number=2, type=1, label=1)
    lon.field.add(name="current_speed", number=3, type=1, label=1)
    lon.field.add(name="speed_error", number=4, type=1, label=1)
    lon.field.add(name="current_reference_point", number=5, type=11, type_name=".synapollo.TrajectoryPoint", label=1)
    inp = fd.message_type.add(name="InputDebug")
    inp.field.add(name="trajectory_header", number=1, type=11, type_name=".synapollo.Header", label=1)
    cdbg = fd.message_type.add(name="ControlDebug")
    cdbg.field.add(name="simple_lon_debug", number=1, type=11, type_name=".synapollo.SimpleLongitudinalDebug", label=1)
    cdbg.field.add(name="input_debug", number=2, type=11, type_name=".synapollo.InputDebug", label=1)
    ctrl = fd.message_type.add(name="ControlCommand")
    ctrl.field.add(name="header", number=1, type=11, type_name=".synapollo.Header", label=1)
    ctrl.field.add(name="throttle", number=2, type=1, label=1)
    ctrl.field.add(name="brake", number=3, type=1, label=1)
    ctrl.field.add(name="steering_target", number=4, type=1, label=1)
    ctrl.field.add(name="debug", number=5, type=11, type_name=".synapollo.ControlDebug", label=1)

    pool = descriptor_pool.DescriptorPool()
    pool.Add(fd)
    return {
        name: message_factory.GetMessageClass(pool.FindMessageTypeByName(f"synapollo.{name}"))
        for name in (
            "Header",
            "StatusPb",
            "Point3D",
            "Pose",
            "LocalizationEstimate",
            "Chassis",
            "PerceptionObstacle",
            "PerceptionObstacles",
            "PathPoint",
            "TrajectoryPoint",
            "Trajectory",
            "ObstaclePriority",
            "PredictionObstacle",
            "PredictionObstacles",
            "EStop",
            "PlanningData",
            "PlanningDebug",
            "ADCTrajectory",
            "SimpleLongitudinalDebug",
            "InputDebug",
            "ControlDebug",
            "ControlCommand",
        )
    }


PROTO = _build_proto_classes()


def write_synthetic_apollo_record(path, *, fault: str = "none"):
    """Write a genuine multi-topic Cyber RT Apollo record with selectable ground-truth mutation."""
    base_ns = 1_700_000_000_000_000_000
    with Record(str(path), mode="w") as w:
        for i in range(15):
            t_s = i * 0.2
            ns = base_ns + int(t_s * 1e9)
            sim_t = 100.0 + t_s
            ego_x = 10.0 + t_s * 6.0
            obs_x = 35.0 + t_s * 5.0

            w.write(
                "/apollo/localization/pose",
                PROTO["LocalizationEstimate"](
                    header=PROTO["Header"](timestamp_sec=sim_t, module_name="localization", sequence_num=i + 1),
                    pose=PROTO["Pose"](
                        position=PROTO["Point3D"](x=ego_x, y=0.0),
                        linear_velocity=PROTO["Point3D"](x=6.0, y=0.0),
                        heading=0.0,
                    ),
                ),
                ns,
            )
            w.write(
                "/apollo/canbus/chassis",
                PROTO["Chassis"](
                    header=PROTO["Header"](timestamp_sec=sim_t, module_name="chassis", sequence_num=i + 1),
                    speed_mps=6.0,
                    throttle_percentage=25.0,
                    brake_percentage=0.0,
                    steering_percentage=0.0,
                ),
                ns + 1_000_000,
            )
            obs_pb = PROTO["PerceptionObstacle"](
                id=88,
                position=PROTO["Point3D"](x=obs_x, y=3.5),
                theta=0.0,
                velocity=PROTO["Point3D"](x=5.0, y=0.0),
                length=4.5,
                width=2.0,
            )
            w.write(
                "/apollo/perception/obstacles",
                PROTO["PerceptionObstacles"](
                    header=PROTO["Header"](timestamp_sec=sim_t, module_name="perception", sequence_num=i + 1),
                    perception_obstacle=[obs_pb],
                ),
                ns + 2_000_000,
            )

            pred_hdr = PROTO["Header"](timestamp_sec=sim_t, module_name="prediction", sequence_num=100 + i)
            prio_val = 3 if fault == "pred_ignore_priority" else 2
            traj_pts = [
                PROTO["TrajectoryPoint"](
                    path_point=PROTO["PathPoint"](x=obs_x + dt * 5.0, y=3.5, theta=0.0),
                    v=5.0,
                    a=0.0,
                    relative_time=dt,
                )
                for dt in (0.0, 1.0, 2.0, 3.0)
            ]
            w.write(
                "/apollo/prediction",
                PROTO["PredictionObstacles"](
                    header=pred_hdr,
                    prediction_obstacle=[
                        PROTO["PredictionObstacle"](
                            perception_obstacle=obs_pb,
                            timestamp=sim_t,
                            is_static=False,
                            priority=PROTO["ObstaclePriority"](priority=prio_val),
                            trajectory=[PROTO["Trajectory"](probability=1.0, trajectory_point=traj_pts)],
                        )
                    ],
                ),
                ns + 3_000_000,
            )

            plan_status = 2 if (fault == "planning_estop" and i == 7) else 0
            plan_hdr = PROTO["Header"](
                timestamp_sec=sim_t + 0.01,
                module_name="planning",
                sequence_num=200 + i,
                status=PROTO["StatusPb"](error_code=plan_status, msg="estop_test" if plan_status else "OK"),
            )
            ref_pt = PROTO["TrajectoryPoint"](
                path_point=PROTO["PathPoint"](x=ego_x, y=0.0, theta=0.0),
                v=6.0,
                a=0.0,
                relative_time=0.0,
            )
            w.write(
                "/apollo/planning",
                PROTO["ADCTrajectory"](
                    header=plan_hdr,
                    trajectory_point=[ref_pt],
                    estop=PROTO["EStop"](is_estop=(fault == "planning_estop" and i == 7), reason="test_estop"),
                    debug=PROTO["PlanningDebug"](
                        planning_data=PROTO["PlanningData"](prediction_header=pred_hdr)
                    ),
                ),
                ns + 10_000_000,
            )

            ctrl_v_ref = 11.5 if (fault == "control_mismatch" and i == 7) else 6.0
            w.write(
                "/apollo/control",
                PROTO["ControlCommand"](
                    header=PROTO["Header"](timestamp_sec=sim_t + 0.02, module_name="control", sequence_num=300 + i),
                    throttle=25.0,
                    brake=0.0,
                    steering_target=0.0,
                    debug=PROTO["ControlDebug"](
                        simple_lon_debug=PROTO["SimpleLongitudinalDebug"](
                            speed_reference=ctrl_v_ref,
                            acceleration_reference=0.0,
                            current_speed=6.0,
                            speed_error=ctrl_v_ref - 6.0,
                            current_reference_point=ref_pt,
                        ),
                        input_debug=PROTO["InputDebug"](trajectory_header=plan_hdr),
                    ),
                ),
                ns + 20_000_000,
            )


@pytest.fixture
def isolated_client(tmp_path, monkeypatch):
    monkeypatch.setenv("ADS_CREDENTIAL_BACKEND", "file")
    monkeypatch.setattr(api, "jobs", api.ArchiveOnCompletion(api.run_job))
    monkeypatch.setattr(
        api.original, "diagnosis_jobs", api.ArchiveOnCompletion(api.original.run_diagnosis_pipeline)
    )
    monkeypatch.setattr(api, "reports", Reports(tmp_path))
    monkeypatch.setattr(api, "model_configs", ModelConfigStore(tmp_path))
    monkeypatch.setattr(api, "UPLOADS", tmp_path / "uploads")
    api.UPLOADS.mkdir(exist_ok=True)
    monkeypatch.setattr(api, "MODEL_ENABLED", False)
    monkeypatch.setattr(api, "store", ApolloStore(tmp_path / "cache", tmp_path))
    api.sync_upstream_model()
    with TestClient(api.app, base_url="http://127.0.0.1", raise_server_exceptions=True) as http:
        yield http, tmp_path


def _wait_job(client: TestClient, job_id: str) -> dict:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        r = client.get("/api/v1/jobs/" + job_id).json()
        if r["stage"] in ("complete", "failed", "cancelled"):
            return r
        time.sleep(0.02)
    pytest.fail("job timed out")


def test_model_config_security_masking_persistence_and_switch(isolated_client):
    client, tmp_path = isolated_client
    secret_a = "sk-test-secret-alpha-998877"
    secret_b = "sk-test-secret-beta-112233"

    # Initial unconfigured state
    snap0 = client.get("/api/v1/model-config").json()
    assert snap0["status"] == "unconfigured"
    assert snap0["model_enabled"] is False

    # Create profile A
    r1 = client.post(
        "/api/v1/model-config/profiles",
        json={
            "provider": "DeepSeek",
            "base_url": "https://api.deepseek.com/v1",
            "api_key": secret_a,
            "model": "deepseek-chat",
            "timeout_s": 45,
            "max_tokens": 2048,
        },
    )
    assert r1.status_code == 201, r1.text
    p1 = r1.json()["profile"]
    # Raw key must NEVER appear in any GET/POST response!
    assert secret_a not in r1.text
    assert p1["has_api_key"] is True and "••••" in p1["key_hint"]

    # Local fallback secret file must be chmod 0600
    sec_file = tmp_path / ".secrets.json"
    assert sec_file.is_file()
    assert stat.S_IMODE(sec_file.stat().st_mode) == 0o600

    # Create profile B & verify switching
    r2 = client.post(
        "/api/v1/model-config/profiles",
        json={
            "provider": "Local vLLM",
            "base_url": "http://127.0.0.1:8001/v1",
            "api_key": secret_b,
            "model": "qwen2.5-7b",
            "set_active": False,
        },
    )
    assert r2.status_code == 201
    p2 = r2.json()["profile"]
    assert client.get("/api/v1/model-config").json()["active_profile"]["id"] == p1["id"]
    assert secret_a not in client.get("/api/v1/model-config").text
    assert secret_b not in client.get("/api/v1/model-config").text

    act = client.post(f"/api/v1/model-config/profiles/{p2['id']}/activate")
    assert act.status_code == 200
    assert act.json()["snapshot"]["active_profile"]["id"] == p2["id"]

    # Verify persistence across ModelConfigStore restart!
    reloaded = ModelConfigStore(tmp_path)
    assert reloaded.get_active_profile()["id"] == p2["id"]
    assert reloaded.resolve_runtime_credentials(p1["id"])["api_key"] == secret_a
    assert reloaded.resolve_runtime_credentials(p2["id"])["api_key"] == secret_b

    # Delete profiles -> back to unconfigured
    assert client.delete(f"/api/v1/model-config/profiles/{p2['id']}").status_code == 200
    assert client.delete(f"/api/v1/model-config/profiles/{p1['id']}").status_code == 200
    assert client.get("/api/v1/model-config").json()["status"] == "unconfigured"


def test_anti_hardcoding_mutations_same_bytes_and_custom_geometry(isolated_client):
    client, tmp_path = isolated_client

    def upload_and_diagnose(file_path):
        up = client.post(
            "/api/v1/imports",
            params={"filename": file_path.name},
            headers={"content-type": "application/octet-stream"},
            content=file_path.read_bytes(),
        )
        assert up.status_code == 202, up.text
        done = _wait_job(client, up.json()["jobId"])
        assert done["stage"] == "complete", done
        sid = done["report"]["scene_id"]
        diag = client.post(f"/api/v1/scenes/{sid}/diagnoses", json={"mode": "offline"})
        assert diag.status_code == 202, diag.text
        rep_job = _wait_job(client, diag.json()["jobId"])
        assert rep_job["stage"] == "complete", rep_job
        return sid, rep_job["report"]

    # 1. Healthy synthetic record -> INSUFFICIENT_EVIDENCE (no fabricated faults!)
    healthy = tmp_path / "healthy_run.record"
    write_synthetic_apollo_record(healthy, fault="none")
    sid_h, rep_h = upload_and_diagnose(healthy)
    assert rep_h["conclusion_status"] == "INSUFFICIENT_EVIDENCE"
    assert len(rep_h["hint_skills"]) == 6
    assert rep_h["stl_monitor"]["applicable"] is True

    # 2. Same bytes, different filename -> identical diagnostic semantics
    renamed = tmp_path / "renamed_completely_different.record"
    renamed.write_bytes(healthy.read_bytes())
    sid_r, rep_r = upload_and_diagnose(renamed)
    assert sid_r == sid_h
    assert rep_r["conclusion_status"] == rep_h["conclusion_status"]
    assert rep_r["candidates"] == rep_h["candidates"]

    # 3. Mutated priority=IGNORE with trajectories -> Prediction output-integrity fires!
    pred_fault = tmp_path / "case_pred_ignore.record"
    write_synthetic_apollo_record(pred_fault, fault="pred_ignore_priority")
    sid_p, rep_p = upload_and_diagnose(pred_fault)
    assert rep_p["candidates"][0]["module"] == "Prediction"
    oi_skill = next(s for s in rep_p["hint_skills"] if s["skill"] == "prediction-output-integrity")
    assert oi_skill["status"] == "anomalous"
    assert any("priority_IGNORE" in g for g in oi_skill["gates_triggered"])

    # 4. Mutated Planning E-Stop -> Planning fires!
    plan_fault = tmp_path / "case_plan_estop.record"
    write_synthetic_apollo_record(plan_fault, fault="planning_estop")
    _, rep_pl = upload_and_diagnose(plan_fault)
    assert rep_pl["candidates"][0]["module"] == "Planning"

    # 5. Mutated Control speed_reference divergence -> Control fires!
    ctrl_fault = tmp_path / "case_ctrl_ref.record"
    write_synthetic_apollo_record(ctrl_fault, fault="control_mismatch")
    _, rep_c = upload_and_diagnose(ctrl_fault)
    assert rep_c["candidates"][0]["module"] == "Control"

    # 6. Custom vehicle geometry unlocks dynamic Shapely clearance on external uploaded record!
    f_before = client.get(f"/api/v1/scenes/{sid_p}/frame", params={"t_s": 0.41}).json()
    assert f_before["clearance_geometry"]["computable"] is False
    geo_res = client.put(
        f"/api/v1/scenes/{sid_p}/geometry",
        json={"length": 4.8, "width": 2.0, "rear_axle_offset": 1.3},
    )
    assert geo_res.status_code == 200
    f_after = client.get(f"/api/v1/scenes/{sid_p}/frame", params={"t_s": 0.41}).json()
    assert f_after["clearance_geometry"]["computable"] is True
    assert f_after["clearance_geometry"]["targets"]["88"]["actual_m"] > 0


def test_agent_tool_calling_and_strict_failure_never_impersonates_rules(isolated_client, monkeypatch):
    client, tmp_path = isolated_client
    pred_fault = tmp_path / "agent_test.record"
    write_synthetic_apollo_record(pred_fault, fault="pred_ignore_priority")
    up = client.post(
        "/api/v1/imports",
        params={"filename": pred_fault.name},
        headers={"content-type": "application/octet-stream"},
        content=pred_fault.read_bytes(),
    )
    sid = _wait_job(client, up.json()["jobId"])["report"]["scene_id"]

    # Save dummy profile
    client.post(
        "/api/v1/model-config/profiles",
        json={
            "provider": "TestProvider",
            "base_url": "http://127.0.0.1:9999/v1",
            "api_key": "sk-unit-test-only-00000",
            "model": "test-model",
        },
    )

    # Case A: Real multi-turn tool call -> verified agent report + usage recorded
    turns = {"n": 0}

    class GoodToolClient:
        def __init__(self, **_):
            self.chat = SimpleNamespace(completions=self)

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def create(self, **kwargs):
            turns["n"] += 1
            usage = SimpleNamespace(prompt_tokens=420, completion_tokens=85, total_tokens=505)
            if turns["n"] == 1:
                tc = SimpleNamespace(
                    id="call_1",
                    function=SimpleNamespace(
                        name="trace_consumption_chain",
                        arguments=json.dumps({"t_s": 0.4}),
                    ),
                )
                return SimpleNamespace(
                    id="resp_1",
                    usage=usage,
                    choices=[SimpleNamespace(message=SimpleNamespace(content="", tool_calls=[tc]))],
                )
            tc = SimpleNamespace(
                id="call_2",
                function=SimpleNamespace(
                    name="submit_final_diagnosis",
                    arguments=json.dumps(
                        {
                            "root_cause_module": "Prediction",
                            "confidence": 0.91,
                            "conclusion": "目标 #88 预测轨迹正常输出但 priority 被标为 IGNORE，根因位于 Prediction。",
                            "rationale": "通过 trace_consumption_chain 与 prediction-output-integrity 核验确认。",
                            "causal_chain": [
                                {
                                    "stage": "源头异常",
                                    "module": "Prediction",
                                    "observation": "priority=IGNORE 与非空轨迹并存",
                                    "evidence_ids": ["E0001"],
                                }
                            ],
                            "evidence_ids": ["E0001"],
                            "recommendations": ["核查 Prediction 优先级打标逻辑"],
                            "limitations": [],
                        }
                    ),
                ),
            )
            return SimpleNamespace(
                id="resp_2",
                usage=usage,
                choices=[SimpleNamespace(message=SimpleNamespace(content="", tool_calls=[tc]))],
            )

    monkeypatch.setattr(hint_agent, "OpenAI", GoodToolClient)
    diag = client.post(f"/api/v1/scenes/{sid}/diagnoses", json={"mode": "agent"})
    assert diag.status_code == 202
    done = _wait_job(client, diag.json()["jobId"])
    assert done["stage"] == "complete", done
    rep = done["report"]
    assert rep["mode"] == "agent" and rep["engine"] == "hint-agent-v2"
    assert rep["agent_diagnosis"]["root_cause_module"] == "Prediction"
    assert len(rep["agent_diagnosis"]["tool_calls"]) == 2
    assert rep["agent_diagnosis"]["usage"]["prompt_tokens"] == 840
    usage_rows = client.get("/api/v1/model-config/usage").json()
    assert usage_rows["totals"]["total_calls"] == 2
    assert usage_rows["totals"]["prompt_tokens"] == 840

    # Case B: Fabricated evidence_id MUST FAIL (never fall back silently to rules!)
    class BadEvidenceClient:
        def __init__(self, **_):
            self.chat = SimpleNamespace(completions=self)

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def create(self, **kwargs):
            tc = SimpleNamespace(
                id="call_bad",
                function=SimpleNamespace(
                    name="submit_final_diagnosis",
                    arguments=json.dumps(
                        {
                            "root_cause_module": "Prediction",
                            "confidence": 0.9,
                            "conclusion": "伪造引用测试结论",
                            "rationale": "引用不存在的编号",
                            "evidence_ids": ["E9999"],
                            "recommendations": ["无"],
                        }
                    ),
                ),
            )
            return SimpleNamespace(
                id="resp_bad",
                usage=SimpleNamespace(prompt_tokens=100, completion_tokens=40, total_tokens=140),
                choices=[SimpleNamespace(message=SimpleNamespace(content="", tool_calls=[tc]))],
            )

    monkeypatch.setattr(hint_agent, "OpenAI", BadEvidenceClient)
    diag_bad = client.post(f"/api/v1/scenes/{sid}/diagnoses", json={"mode": "agent"})
    failed = _wait_job(client, diag_bad.json()["jobId"])
    assert failed["stage"] == "complete"
    partial = failed["report"]
    assert partial["mode"] == "agent" and partial["evidence"] and partial["hint_skills"]
    assert partial["execution_steps"][-1]["status"] == "done"
    assert partial["agent_diagnosis"]["status"] == "incomplete"
    assert partial["agent_diagnosis"]["root_cause_module"] is None
    assert any("不存在的证据编号" in item for item in partial["limitations"])

    # Case C: Provider Timeout / 401 Auth error MUST FAIL honestly (never fake agent report!)
    class FailingClient:
        def __init__(self, **_):
            self.chat = SimpleNamespace(completions=self)

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def create(self, **kwargs):
            raise TimeoutError("Read timed out")

    monkeypatch.setattr(hint_agent, "OpenAI", FailingClient)
    diag_to = client.post(f"/api/v1/scenes/{sid}/diagnoses", json={"mode": "agent"})
    failed_to = _wait_job(client, diag_to.json()["jobId"])
    assert failed_to["stage"] == "complete"
    partial = failed_to["report"]
    assert partial["mode"] == "agent" and partial["evidence"] and partial["hint_skills"]
    assert partial["execution_steps"][-1]["status"] == "done"
    assert partial["agent_diagnosis"]["status"] == "incomplete"
    assert partial["agent_diagnosis"]["root_cause_module"] is None
    assert any("超时" in item for item in partial["limitations"])
