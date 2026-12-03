import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from server import app as api
from server.model_config import ModelConfigStore, validate_base_url


@pytest.mark.parametrize("url", [
    "http://model.example/v1", "http://127.0.0.1.example.com", "https://user@model.example",
    "https://model.example/v1?key=foo", "https://example.test:65536", "http://192.168.1.1",
])
def test_connections_reject_unsafe_or_ambiguous_destinations(url):
    with pytest.raises(ValueError):
        validate_base_url(url)


def test_local_and_secure_services():
    for addr in ("http://localhost:8000/v1", "http://[::1]:8000", "https://api.deepseek.com/v1"):
        assert validate_base_url(addr) == addr


def test_fallback_private_concurrent_keys(tmp_path, monkeypatch):
    monkeypatch.setenv("ADS_CREDENTIAL_BACKEND", "file")
    store = ModelConfigStore(tmp_path)
    with ThreadPoolExecutor(max_workers=5) as pool:
        list(pool.map(lambda i: store.secrets.set_secret(str(i), "local-test-"+str(i)), range(15)))
    assert all(store.secrets.get_secret(str(i)) == "local-test-"+str(i) for i in range(15))
    assert tmp_path.stat().st_mode & 0o077 == 0
    assert store.secrets.fallback_file.stat().st_mode & 0o077 == 0


def test_usage_partial_data_and_independent_protocol_test(tmp_path, monkeypatch):
    store = ModelConfigStore(tmp_path)
    seen = []
    def create(**kw):
        seen.append(kw)
        usage = SimpleNamespace(prompt_tokens=10, completion_tokens=0, total_tokens=10) if len(seen)==1 else None
        msg = SimpleNamespace(content="ok", tool_calls=[])
        return SimpleNamespace(choices=[SimpleNamespace(message=msg)], usage=usage)
    class Client:
        def __init__(self, **kw):
            self.chat = SimpleNamespace(completions=SimpleNamespace(create=create))
        def __enter__(self):
            return self
        def __exit__(self,*exc):
            pass
    monkeypatch.setattr("server.model_config.OpenAI", Client)
    p = store.create_profile(provider="test", base_url="http://localhost:7654", api_key="fixture", model="testmodel")
    assert store.test_connection(profile_id=p["id"])["ok"]
    assert store.usage_summary()["totals"]["completion_tokens"] == 0
    assert not store.test_connection(profile_id=p["id"], capability="function_calling")["ok"]
    assert "tools" not in seen[0] and "tools" in seen[1]
    assert store.get_active_profile()["last_test_status"] == "connected"
    usage = store.usage_summary()
    assert usage["totals"]["prompt_tokens"] is None and usage["totals"]["total_calls"]==2
    assert usage["records"][0]["purpose"] == "function_calling_test"
    with pytest.raises(ValueError):
        store.test_connection(profile_id=p["id"], base_url="https://second.example")
    with pytest.raises(ValueError):
        store.update_profile(p["id"], base_url="https://second.example")
    assert len(seen)==2


def test_jobs_use_submit_time_model_and_release_it(tmp_path, monkeypatch):
    started, unblock, result = threading.Event(), threading.Event(), []
    source = {"model": "chosen-model", "api_key": "fixture-only-secret"}
    def run(scene, version, progress, cancelled):
        started.set()
        assert unblock.wait(3)
        result.append(dict(api._job_model.get()))
        return {"imported": True}
    manager = api.ArchiveOnCompletion(run)
    try:
        job = manager.create("scene", "public-token", credentials=source)
        assert started.wait(3)
        source.update(model="other-model", api_key="other-fixture")
        unblock.set()
        manager.shutdown()
        assert result == [{"model":"chosen-model","api_key":"fixture-only-secret"}]
        assert not manager._queued_models
        assert "secret" not in str(manager.get(job.job_id).public_snapshot())
    finally:
        unblock.set()
        manager.shutdown()


def test_validation_error_does_not_echo_key():
    client = TestClient(api.app,base_url="http://127.0.0.1")
    secret = "unique-invalid-test-value" * 32
    reply = client.post("/api/v1/model-config/test", json={"api_key":secret, "capability":"invalid"})
    assert reply.status_code==422 and "unique-invalid-test-value" not in reply.text


def test_key_rotation_keeps_submitted_snapshot_and_retires_old_account(tmp_path):
    store = ModelConfigStore(tmp_path)
    profile = store.create_profile(provider="local", base_url="http://localhost:8000",
                                   api_key="old-fixture", model="first")
    before = store.resolve_runtime_credentials()
    store.update_profile(profile["id"], base_url="https://example.test/v1", api_key="new-fixture", model="second")
    after = store.resolve_runtime_credentials()
    assert (before["base_url"], before["api_key"], before["model"]) == ("http://localhost:8000", "old-fixture", "first")
    assert (after["base_url"], after["api_key"], after["model"]) == ("https://example.test/v1", "new-fixture", "second")
    assert store.secrets.get_secret(profile["id"]) is None
