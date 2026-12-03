"""Run real offline HTTP/WS workflows against the locally running V1.0 service."""
from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import time
from pathlib import Path
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen

from websockets.sync.client import connect

ORIGIN = os.getenv("ADS_API_URL", "http://127.0.0.1:8080").rstrip("/")
BASE = ORIGIN + "/api/v1"


def api(route: str, data=None):
    body = json.dumps(data).encode() if data is not None else None
    request = Request(BASE + route, data=body, headers={"Content-Type":"application/json"})
    with urlopen(request, timeout=60) as response:
        return json.load(response)


def complete(route, job):
    limit = time.monotonic() + 150
    while job["stage"] not in ("complete","failed","cancelled") and time.monotonic() < limit:
        time.sleep(.1)
        job = api(route + job["jobId"])
    if job["stage"] != "complete":
        raise RuntimeError((job["stage"], job["error"]))
    return job


def verify_import(path: Path):
    origin = urlsplit(ORIGIN)
    if origin.scheme != "http" or origin.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("验收只向本机上传 Record。")
    connection = http.client.HTTPConnection(origin.hostname, origin.port, timeout=240)
    try:
        with path.open("rb") as stream:
            connection.request("POST", "/api/v1/imports?filename=" + quote(path.name), body=stream,
                               headers={"Content-Type":"application/octet-stream",
                                        "Content-Length":str(path.stat().st_size)})
        response = connection.getresponse()
        assert response.status == 202, response.status
        uploaded = complete("/jobs/", json.load(response))["report"]
    finally:
        connection.close()
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    sid = uploaded["scene_id"]
    assert sid == "import-" + digest
    report = complete("/jobs/", api(f"/scenes/{sid}/diagnoses", {"mode":"offline"}))["report"]
    assert report["scene_id"] == sid and report["mode"] == "offline"
    return {"id": sid, "filename": path.name, "bytes": path.stat().st_size,
            "mode": report["mode"], "status": report["conclusion_status"], "evidence": len(report["evidence"]),
            "verdicts": report["stl_monitor"]["verdict_counts"]}


def verify():
    if api("/settings")["model_enabled"]:
        raise RuntimeError("请在离线模式下运行本验收。")
    scenes = api("/scenes")["scenes"]
    results = []
    wanted = {f"scene{n:02d}" for n in range(1,13)}
    assert wanted.issubset({s["id"] for s in scenes})
    for scene in scenes:
        sid = scene["id"]
        route = "/scenes/" + sid
        if sid in wanted:
            detail = api(route)
            duration = detail["duration_s"]
            t0 = time.perf_counter()
            frame = api(f"{route}/frame?t_s={duration/2}")
            elapsed = (time.perf_counter()-t0)*1000
            assert detail["record_sha256"] and frame["messages"]
            job = complete("/jobs/", api(route+"/diagnoses", {"mode":"offline"}))
            report = job["report"]
            assert report["scene_id"] == sid and report["origin"] == "live"
            assert all(0 <= e["t_s"] <= duration for e in report["evidence"])
            samples = report["trajectory_control"]["sample_count"]
            assert samples > 0
            result = dict(id=sid, duration_s=duration, record=detail["filename"], replay_topics=detail["indexed_topics"],
                          targets=detail["targets"], frame_latency_ms=round(elapsed,1), stl=len(detail["stl"]),
                          samples=samples, evidence=len(report["evidence"]),
                          verdicts=report["stl_monitor"].get("verdict_counts"), conclusion_status=report["conclusion_status"],
                          candidates=[c["module"] for c in report["candidates"]])
        elif scene["source"] == "nuscenes":
            assert scene["integrity"] == "complete" and all(scene["assets"].values())
            job = complete("/diagnoses/",api("/diagnoses",{"sceneKey":sid,"dataVersion":"v1.0-acceptance","force":True}))
            result = dict(id=sid, frames=scene["telemetry_frames"], duration_s=scene["duration_s"],
                          schema=job["report"]["meta"]["schema_version"])
            report = api("/reports/"+job["jobId"])
        else:
            continue
        history = api(route+"/reports")
        assert report["id"] in {h["id"] for h in history["reports"]}
        assert api("/reports/"+report["id"]+"/export") == report
        if sid in wanted:
            assert history["historical"] and all(h["origin"] == "historical" for h in history["historical"])
        results.append(result)
        print(sid, "OK", flush=True)
    assert len(results) == 22
    public = Path(__file__).resolve().parents[1] / ".local/frontend/public"
    telemetry = json.loads((public/"telemetry.json").read_text())[0]
    with connect(ORIGIN.replace("http", "ws", 1) + "/ws", open_timeout=10) as ws:
        ws.send(json.dumps({k:v for k,v in telemetry.items() if k in ("time","speedKmh","brake","throttle","steering","accel","scene")}))
        current = json.loads(ws.recv(timeout=15))
        assert current["riskLevel"] in ("low","medium","high","unknown")
    return {"offline":True,"scenes":results,"ws_risk_level":current["riskLevel"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--record", type=Path, help="通过本机上传入口独立核验此 Record")
    args = parser.parse_args()
    result = verify_import(args.record) if args.record else verify()
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
