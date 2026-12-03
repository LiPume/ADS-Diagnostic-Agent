"""Cloud controls use in-process HTTP fixtures. No provider traffic or real secrets."""
from concurrent.futures import Future
import json
import threading
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from server import app as api, cloud


def test_cloud_api_permissions_and_replay(monkeypatch):
    monkeypatch.setenv("ADS_PUBLIC_ORIGIN", "https://demo.test")
    monkeypatch.setattr(cloud, "DEMO", True)
    monkeypatch.setattr(api, "MODEL_ENABLED", True)
    monkeypatch.setattr(api, "MODEL", ("private-key-fixture", "https://private.invalid", "mock"))
    monkeypatch.setattr(api, "_resolve_active_credentials", lambda *_: pytest.fail("replay resolved credentials"))
    # PublicAPI replaces LocalBrowserOnly in the production entry point.
    from fastapi import FastAPI
    app = FastAPI()
    app.router.routes = api.app.router.routes
    client = TestClient(cloud.PublicAPI(app), base_url="https://demo.test")
    path = "/api/v1/model-config"
    assert client.get(path).status_code == 403
    client.headers["x-driveguard-user"] = "demo"
    assert client.get(path, headers={"Origin": "https://foreign.test"}).status_code == 403
    result = client.get(path)
    assert result.json()["active_profile"] == {"provider": "演示模型", "model": "mock"}
    assert "private" not in result.text
    for method, suffix in [("POST", "/model-config/test"), ("PUT", "/system-settings"),
                           ("POST", "/imports"), ("DELETE", "/model-config/profiles/x"),
                           ("GET", "/model-config/usage"), ("POST", "/model-config/profiles")]:
        assert client.request(method, "/api/v1"+suffix).status_code == 403
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("wss://demo.test/ws", headers={"origin": "https://foreign.test"}):
            pass
    with client.websocket_connect("wss://demo.test/ws", headers={"origin": "https://demo.test"}) as ws:
        for i in range(4):
            ws.send_json({"time": i, "scene": "fixture"})
            assert ws.receive_json()["mode"] == "fallback"


def test_outbound_limits_and_usage(tmp_path, monkeypatch):
    for key, value in {"ADS_CALL_OUTPUT_TOKENS": "5", "ADS_JOB_OUTPUT_TOKENS": "7",
                       "ADS_JOB_CALLS": "2", "ADS_DAILY_CALLS": "3"}.items():
        monkeypatch.setenv(key, value)
    sent = []
    def provider(req):
        sent.append(json.loads(req.content)["max_tokens"])
        output = min(sent[-1], 4)
        return httpx.Response(200, json={"usage": {"prompt_tokens": 9, "completion_tokens": output, "total_tokens": 9 + output}})
    def session():
        return httpx.Client(transport=cloud.BudgetTransport(tmp_path, httpx.MockTransport(provider)))
    def submit(client):
        return client.post("https://provider.invalid/v1/chat/completions", json={"max_tokens": 200})
    with session() as client:
        assert submit(client).is_success and submit(client).is_success
        with pytest.raises(cloud.DemoLimit, match="本次"):
            submit(client)
    with session() as client:
        submit(client)
        with pytest.raises(cloud.DemoLimit, match="今日"):
            submit(client)
    assert sent == [5, 3, 5]
    with cloud.usage_db(tmp_path) as db:
        assert db.execute("SELECT count(*),sum(input_tokens),sum(total_tokens) FROM calls").fetchone() == (3,27,38)


def test_one_paid_future_across_managers(tmp_path):
    jobs = cloud.PaidJobs()
    class Manager:
        def __init__(self):
            self._lock = threading.RLock()
            self._futures = {}
        def create(self, *args, **kwargs):
            self._futures["test"] = Future()
            return self.get("test")
        def get(self, job_id):
            return SimpleNamespace(job_id=job_id)
    a, b = Manager(), Manager()
    def submit(manager, key):
        return jobs.create(manager, "scene", "version", {}, tmp_path, identity=key)
    assert submit(a, "same").job_id == submit(a, "same").job_id
    with pytest.raises(HTTPException) as busy:
        submit(b, "other")
    assert busy.value.status_code == 429 and not b._futures
    a._futures["test"].set_result(None)
    assert submit(b, "other").job_id


def test_upload_admission_quota_and_staging(tmp_path):
    from server import cloud_import
    raw = tmp_path / "imports"
    cache = tmp_path / "cache"
    raw.mkdir()
    cache.mkdir()
    for n in range(cloud_import.MAX_FILES):
        (raw / f"import-{n}").mkdir()
    with pytest.raises(HTTPException) as full:
        cloud_import.admit(raw, cache)
    assert full.value.status_code == 507
    (raw / "import-0").rmdir()
    cloud_import.admit(raw, cache)
    try:
        with pytest.raises(HTTPException) as busy:
            cloud_import.admit(raw, cache)
        assert busy.value.status_code == 429
    finally:
        cloud_import.gate.release()
    (cache / ".cloud-parse-stale").mkdir()
    cloud_import.prune_staging(raw, cache)
    assert not (cache / ".cloud-parse-stale").exists() and (raw / "import-1").exists()


def test_projected_history_belongs_to_indexed_record(tmp_path):
    from server.history import projected_history
    bundle = tmp_path / "frozen-history.json"
    runs = [{"origin":"historical", "source":"reports/hint_reproduction/scene01", "sha256":"test"}]
    bundle.write_text(json.dumps({"scene01": {"record_sha256":"index-fingerprint", "runs":runs}}))
    assert projected_history(bundle, "scene01", "index-fingerprint") == runs
    assert projected_history(bundle, "absent", "index-fingerprint") == []
    with pytest.raises(ValueError, match="SHA-256"):
        projected_history(bundle, "scene01", "another-fingerprint")
