"""Opt-in acceptance against installed real assets; all reports live in pytest's tempdir."""

import os
import time

import pytest
from fastapi.testclient import TestClient

from server import app as api
from server.history import Reports
from server.model_config import ModelConfigStore


@pytest.mark.skipif(
    os.getenv("ADS_TEST_INSTALLED") != "1",
    reason="requires the installed 12 Apollo indexes and ten real nuScenes scenes",
)
def test_22_scene_workflows(tmp_path, monkeypatch):
    monkeypatch.setattr(api, "reports", Reports(tmp_path))
    monkeypatch.setattr(api, "model_configs", ModelConfigStore(tmp_path))
    monkeypatch.setattr(api, "MODEL_ENABLED", False)
    monkeypatch.setattr(api.original, "OPENAI_API_KEY", "")
    monkeypatch.setattr(api, "jobs", api.ArchiveOnCompletion(api.run_job))
    monkeypatch.setattr(
        api.original, "diagnosis_jobs", api.ArchiveOnCompletion(api.original.run_diagnosis_pipeline)
    )
    with TestClient(api.app, base_url="http://localhost") as client:
        rows = client.get("/api/v1/scenes").json()["scenes"]
        assert len([s for s in rows if s["source"] == "nuscenes"]) == 10

        def complete(url):
            for _ in range(500):
                response = client.get(url).json()
                if response["stage"] == "complete":
                    return response["report"]
                assert response["stage"] not in ("failed", "cancelled"), response
                time.sleep(0.025)
            pytest.fail("did not finish")

        for scene in rows:
            sid = scene["id"]
            if sid.startswith("import-"):
                continue
            prefix = "/api/v1/scenes/" + sid
            if scene["source"] == "nuscenes":
                assert all(scene["capabilities"][k] for k in ("has_video", "has_lidar"))
                assert "estimated" in scene["field_provenance"]["throttle"]
                job = client.post(
                    "/api/v1/diagnoses", json={"sceneKey": sid, "dataVersion": "v1-acceptance"}
                ).json()["jobId"]
                doc = complete("/api/v1/diagnoses/" + job)
                assert doc["meta"]["generation"]["mode"] == "local-harness"
                assert client.get(prefix + "/reports").json()["reports"][0]["id"] == job
                assert client.get("/api/v1/reports/" + job + "/export").json()["report"] == doc
                continue
            meta = client.get(prefix).json()
            assert len(meta["record_sha256"]) == 64
            assert not meta["capabilities"]["has_lidar"] and meta["capabilities"]["has_ads_modules"]
            snap = client.get(prefix + "/frame", params={"t_s": meta["duration_s"] * 0.5}).json()
            assert snap["messages"] and snap["receipts"]
            req = {"target_id": 428} if sid == "scene03" else {}
            task = client.post(prefix + "/diagnoses", json=req)
            assert task.status_code == 202, task.text
            report = complete("/api/v1/jobs/" + task.json()["jobId"])
            assert report["origin"] == "live" and report["mode"] == "offline"
            assert "historical" not in report["scene"]
            assert report["scene"]["record_sha256"] == meta["record_sha256"]
            assert report["trajectory_control"]["sample_count"] == 101
            evidence = {e["id"] for e in report["evidence"]}
            assert all(set(c["evidence_ids"]) <= evidence for c in report["candidates"])
            archived = client.get(prefix + "/reports").json()
            assert archived["reports"][0]["id"] == report["id"]
            old = archived["historical"][0]
            assert old["origin"] == "historical" and old["module"] in (
                "Control",
                "Planning",
                "Prediction",
            )
            if sid in ("scene01", "scene06", "scene12"):
                assert old["chain_id"] == "best_effort_fallback_chain"
                assert old["verification_status"] == "INSUFFICIENT_DATA"
            if sid == "scene11":
                assert old["chain_id"] == "chain_1" and old["verification_status"] == "CONFIRMED"
            assert client.get("/api/v1/reports/" + report["id"] + "/export").json() == report
            if sid == "scene03":
                assert {"clearance_m", "plan_clearance_m", "prediction_error_m"} <= set(
                    report["trajectory_control"]["metrics"]
                )
            if sid == "scene10":
                assert {"actual_speed_mps", "plan_speed_mps", "control_speed_ref"} <= set(
                    report["trajectory_control"]["metrics"]
                )
        assert {
            s["id"] for s in rows if s["id"].startswith("scene") and s["source"] == "apollo"
        } >= {f"scene{i:02}" for i in range(1, 13)}
        with client.websocket_connect(
            "ws://localhost/ws", headers={"origin": "http://localhost:5173"}
        ) as ws:
            ws.send_json(
                {
                    "time": 0,
                    "speedKmh": 1,
                    "brake": 0,
                    "throttle": 0,
                    "steering": 0,
                    "accel": 0,
                    "scene": "本地回放",
                }
            )
            assert ws.receive_json()["mode"] == "fallback"
