"""HTTP contract regression tests. No provider request is sent by this suite."""

from __future__ import annotations

import json
import threading
import time

import pytest
from fastapi.testclient import TestClient
from google.protobuf.wrappers_pb2 import Int32Value

from apollo_store import ApolloStore
from server import app as api
from server import diagnosis
from server.history import Reports
from server.model_config import ModelConfigStore


@pytest.fixture
def client(tmp_path, monkeypatch):
    # Use isolated history, jobs, uploads, model configs and indexes, even when live data is installed.
    manager = api.ArchiveOnCompletion(api.run_job)
    monkeypatch.setattr(api, "jobs", manager)
    monkeypatch.setattr(
        api.original, "diagnosis_jobs", api.ArchiveOnCompletion(api.original.run_diagnosis_pipeline)
    )
    monkeypatch.setattr(api, "reports", Reports(tmp_path))
    monkeypatch.setattr(api, "model_configs", ModelConfigStore(tmp_path))
    monkeypatch.setattr(api, "UPLOADS", tmp_path)
    monkeypatch.setattr(api, "MODEL_ENABLED", False)
    monkeypatch.setattr(api, "store", ApolloStore(tmp_path / "cache", tmp_path))
    with TestClient(api.app, base_url="http://127.0.0.1", raise_server_exceptions=True) as http:
        yield http


def wait(client, job):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        r = client.get("/api/v1/jobs/" + job).json()
        if r["stage"] in ("failed", "complete", "cancelled"):
            return r
        time.sleep(0.015)
    pytest.fail("Job timed out")


def test_import_replay_diagnosis_history_export(client, tmp_path):
    from cyber_record.record import Record

    path = tmp_path / "partial.record"
    with Record(str(path), mode="w") as record:
        # Presence-only schema deliberately contains no fabricated vehicle pose.
        record.write("/apollo/localization/pose", Int32Value(value=1), 1_000_000_000)
        record.write("/apollo/localization/pose", Int32Value(value=2), 2_000_000_000)
    binary = path.read_bytes()

    def upload():
        r = client.post(
            "/api/v1/imports",
            params={"filename": path.name},
            headers={"content-type": "application/octet-stream"},
            content=binary,
        )
        assert r.status_code == 202, r.text
        return wait(client, r.json()["jobId"])

    uploaded = upload()
    assert uploaded["stage"] == "complete", uploaded
    sid = uploaded["report"]["scene_id"]
    assert upload()["jobId"] == uploaded["jobId"]
    prefix = "/api/v1/scenes/" + sid
    meta = client.get(prefix).json()
    assert meta["filename"] == path.name and meta["duration_s"] == 1
    assert meta["missing_topics"] and not meta["capabilities"]["has_ads_modules"]
    assert client.get(prefix + "/frame", params={"t_s": 2}).status_code == 422
    assert client.get(prefix + "/frame", params={"t_s": 0}).json()["ego"]["x"] is None
    frame0 = client.get(prefix + "/frame", params={"t_s": 0}).json()
    assert frame0["clearance_geometry"]["computable"] is False
    env = client.get(prefix + "/environment").json()
    assert env["scene_id"] == sid and env["map"]["available"] is False and env["profile"]["category"] == "user_import"
    assert (
        client.get(
            prefix + "/analysis", params={"start_s": 0, "end_s": 1, "target_id": 777}
        ).status_code
        == 422
    )
    assert client.post(prefix + "/diagnoses", json={"mode": "model"}).status_code == 409
    r = client.post(prefix + "/diagnoses", json={})
    assert r.status_code == 202
    final = wait(client, r.json()["jobId"])
    assert final["stage"] == "complete", final
    report = final["report"]
    assert report["conclusion_status"] == "INSUFFICIENT_EVIDENCE"
    assert report["origin"] == "live" and report["mode"] == "offline"
    assert report["scene"]["record_sha256"] == meta["record_sha256"]
    assert client.get(prefix + "/reports").json()["reports"][0]["id"] == report["id"]
    export = client.get("/api/v1/reports/" + report["id"] + "/export")
    assert export.json() == report and "attachment" in export.headers["content-disposition"]
    assert Reports(tmp_path).get(report["id"]) == report


def test_cancellation_cannot_archive_a_report(client, monkeypatch):
    ready, release = threading.Event(), threading.Event()
    monkeypatch.setattr(api.store, "metadata", lambda _: {"duration_s": 3, "targets": []})

    def analyze(*_):
        ready.set()
        assert release.wait(5)
        return {"samples": [], "events": []}

    monkeypatch.setattr(api.store, "analyze", analyze)
    try:
        job = client.post("/api/v1/scenes/fixture/diagnoses", json={}).json()["jobId"]
        assert ready.wait(5)
        assert client.delete("/api/v1/jobs/" + job).json()["stage"] == "cancelled"
    finally:
        release.set()
    assert wait(client, job)["report"] is None
    assert api.reports.list("fixture") == []


def test_validation_and_local_origin(client):
    headers = {"content-type": "application/octet-stream"}
    assert (
        client.post(
            "/api/v1/imports",
            params={"filename": "../log.record"},
            headers=headers,
            content=b"bogus",
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/v1/imports?filename=log.record", headers=headers, content=b"x" * 240
        ).status_code
        == 422
    )
    assert client.post("/api/v1/imports?filename=log.record", content=b"other").status_code == 415
    assert client.get("/api/v1/jobs/missing").status_code == 404
    assert client.get("/api/v1/settings", headers={"host": "external.test"}).status_code == 403
    assert (
        client.get("/api/v1/settings", headers={"origin": "https://external.test"}).status_code
        == 403
    )


def test_evidence_scope_and_model_verification(monkeypatch):
    meta = {"id": "fixture", "record_sha256": "abc", "historical": {"module": "forbidden"}}

    def item(t, source):
        return {
            "t_s": t,
            "module": "Planning",
            "source": source,
            "title": "计划状态",
            "detail": "发布状态异常",
        }

    data = {
        "events": [
            item(1, "receipt_unmatched"),
            item(1.5, "planning_status"),
            item(10, "planning_status"),
        ],
        "samples": [{"actual_speed_mps": 2, "control_speed_ref": 3, "plan_speed_mps": None}],
    }
    report = diagnosis.make_report(meta, data, 1, 2, None)
    assert report["candidates"] == [{"module": "Planning", "evidence_ids": ["E0002"]}]
    assert "forbidden" not in json.dumps(report)
    assert set(report["trajectory_control"]["metrics"]) == {"actual_speed_mps", "control_speed_ref"}
    from types import SimpleNamespace

    class FakeModel:
        def __init__(self, **_):
            self.chat = SimpleNamespace(completions=self)

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def create(self, **req):
            assert "forbidden" not in req["messages"][-1]["content"]
            body = {"module": "Prediction", "evidence_ids": ["E1234"], "rationale": "假设"}
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(body)))],
                id="fake",
            )

    monkeypatch.setattr(diagnosis, "OpenAI", FakeModel)
    assert (
        diagnosis.model_review(report, ("local-test", "http://localhost", "fixture"))["status"]
        == "fallback"
    )
