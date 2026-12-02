"""Local integration of the pinned Autodrive ASGI app and the Apollo adapter."""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import os
import re
import shutil
import sys
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import anyio
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from apollo_environment import scene_catalog_profile
from apollo_store import ApolloStore
from . import diagnosis, nuscenes
from .history import Reports, historical, now

BASE = Path(__file__).resolve().parents[1]
UPSTREAM = Path(os.getenv("AUTODRIVE_ROOT", BASE / "upstream")).resolve()
PUBLIC = Path(
    os.getenv("ADS_PUBLIC_ROOT")
    or os.getenv("AUTODRIVE_PUBLIC_ROOT")
    or BASE / ".local/frontend/public"
).resolve()
STATE = Path(os.getenv("ADS_STATE_DIR", BASE / ".local/server")).resolve()
RESEARCH = Path(os.getenv("ADS_RESEARCH_ROOT", BASE.parent)).resolve()
# Capture only explicitly configured process settings before the optional
# dotenv reader in the upstream server runs.
MODEL = tuple(
    os.getenv(k, "").strip() for k in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL")
)
MODEL_ENABLED = os.getenv("ADS_ENABLE_MODEL") == "1" and all(MODEL)
if not (UPSTREAM / "backend/server.py").is_file():
    raise RuntimeError("缺少固定版本 Autodrive，请运行产品安装脚本或配置 AUTODRIVE_ROOT。")
sys.path.insert(0, str(UPSTREAM))
sys.path.insert(0, str(UPSTREAM / "harness/src"))
from backend import server as original
from backend.diagnosis_jobs import DiagnosisJobManager
from autodrive_harness import DiagnosisProgress, SceneCatalog
from autodrive_harness.pipeline import DiagnosisCancelled

original.OPENAI_API_KEY = MODEL[0] if MODEL_ENABLED else ""
if MODEL_ENABLED:
    original.OPENAI_BASE_URL, original.OPENAI_MODEL = MODEL[1:]
original.scene_catalog = SceneCatalog(PUBLIC, PUBLIC / "scenes.json")
store = ApolloStore(research_root=RESEARCH)
reports = Reports(STATE)
UPLOADS = STATE / "imports"
UPLOADS.mkdir(exist_ok=True)
LIMIT = int(os.getenv("ADS_MAX_RECORD_BYTES", 8 * 1024**3))
logger = logging.getLogger(__name__)


class DiagnosisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    start_s: float = Field(default=0, ge=0)
    end_s: float | None = Field(default=None, ge=0)
    target_id: int | None = None
    mode: Literal["offline", "model"] = "offline"


class ArchiveOnCompletion(DiagnosisJobManager):
    """Commit once under the upstream terminal-state lock, before publishing completion."""

    def _add_terminal(self, job_id):
        rec = self._jobs[job_id]
        if rec.stage == "complete" and rec.report and "imported" not in rec.report:
            try:
                if "meta" in rec.report:  # Preserve the existing nuScenes ReportV2 response.
                    doc = rec.report
                    report = dict(
                        id=rec.job_id,
                        scene_id=rec.scene_key,
                        created_at=now(),
                        origin="live",
                        mode=doc["meta"]["generation"]["mode"],
                        conclusion=doc["analysis"]["executive_summary"],
                        report=doc,
                    )
                else:
                    report = rec.report
                reports.save(report)
            except Exception:
                logger.exception("本地报告保存失败")
                rec.stage, rec.report, rec.error = (
                    "failed",
                    None,
                    "报告保存失败，请检查本地存储后重试。",
                )
        super()._add_terminal(job_id)


def run_job(scene_id, token, progress, cancelled):
    spec = json.loads(token)

    def advance(stage, percent):
        if cancelled():
            raise DiagnosisCancelled()
        progress(DiagnosisProgress(stage=stage, percent=percent))

    advance("validation", 1)
    if spec.get("op") == "import":
        source = UPLOADS / scene_id / spec["filename"]
        try:
            result = store.build(
                source,
                scene_id,
                lambda fraction: advance("alignment", int(95 * fraction) + 2),
                cancelled,
            )
        except InterruptedError as exc:
            raise DiagnosisCancelled() from exc
        return {"imported": True, "scene_id": result["id"]}
    meta = store.metadata(scene_id)
    start, end = spec["start_s"], spec["end_s"]
    advance("alignment", 10)
    analysis = store.analyze(scene_id, start, end, spec["target_id"])
    advance("evidence", 75)
    report = diagnosis.make_report(meta, analysis, start, end, spec["target_id"])
    if spec["mode"] == "model":
        advance("narrative", 84)
        report["model_review"] = diagnosis.model_review(report, MODEL)
        if report["model_review"]["status"] == "completed":
            report["mode"] = "model"
    advance("report", 98)
    return report


original.diagnosis_jobs.shutdown()
original.diagnosis_jobs = ArchiveOnCompletion(original.run_diagnosis_pipeline)
jobs = ArchiveOnCompletion(run_job, max_completed=40)


@asynccontextmanager
async def lifespan(_app):
    yield
    await run_in_threadpool(jobs.shutdown)
    await run_in_threadpool(original.diagnosis_jobs.shutdown)


app = FastAPI(
    title="基于智能体的自动驾驶故障诊断与可视化分析平台", version="1.0", lifespan=lifespan
)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?",
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["content-type"],
)


class LocalBrowserOnly:
    """CORS alone cannot prevent a foreign page from opening a localhost WebSocket."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            headers = dict(scope["headers"])
            host = headers.get(b"host", b"").decode("latin-1")
            origin = headers.get(b"origin", b"").decode("latin-1")
            local = {"localhost", "127.0.0.1", "::1"}
            try:
                safe = urlsplit("//" + host).hostname in local
                if origin:
                    url = urlsplit(origin)
                    safe = safe and url.scheme in {"http", "https"} and url.hostname in local
            except ValueError:
                safe = False
            if not safe:
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    await JSONResponse({"detail": "仅接受本机驾驶舱请求。"}, status_code=403)(
                        scope, receive, send
                    )
                return
        await self.app(scope, receive, send)


app.add_middleware(LocalBrowserOnly)


def apollo_scene(scene_id):
    try:
        meta = store.metadata(scene_id)
        return {**meta, **scene_catalog_profile(meta, store.catalog().get(scene_id), scene_id)}
    except (KeyError, ValueError):
        raise HTTPException(404, "未找到该 Apollo 场景。")


def catalog():
    apollo = []
    frozen_catalog = store.catalog()
    for row in store.list_scenes():
        keys = (
            "id",
            "name",
            "source",
            "ready",
            "duration_s",
            "first_ego_s",
            "capabilities",
            "completeness",
            "missing_topics",
            "filename",
            "size_bytes",
            "targets",
        )
        profile = scene_catalog_profile(row, frozen_catalog.get(row["id"]))
        apollo.append(
            {
                **{k: row[k] for k in keys if k in row},
                **profile,
                "integrity": "partial" if row.get("missing_topics") else "complete",
            }
        )
    road_rows = [
        {
            **r,
            "display_name": r["name"],
            "category": "real_road",
        }
        for r in nuscenes.scenes(PUBLIC)
    ]
    return road_rows + apollo


@app.get("/api/v1/settings")
def settings():
    return {"model_enabled": bool(MODEL_ENABLED and original.has_model_credentials())}


@app.get("/api/v1/scenes")
def list_scenes():
    return {"schema_version": "1.0", "scenes": catalog()}


@app.get("/api/v1/scenes/{scene_id}")
def scene_info(scene_id: str):
    if scene_id in original.ALLOWED_SCENE_KEYS:
        row = next(r for r in nuscenes.scenes(PUBLIC) if r["id"] == scene_id)
        return {**row, "display_name": row["name"], "category": "real_road"}
    return apollo_scene(scene_id)


@app.get("/api/v1/scenes/{scene_id}/environment")
def scene_environment(scene_id: str):
    try:
        return store.environment(scene_id)
    except KeyError:
        raise HTTPException(404, "未找到该场景。")
    except ValueError as exc:
        raise HTTPException(422, str(exc))


@app.get("/api/v1/scenes/{scene_id}/frame")
def frame(scene_id: str, t_s: float = Query(ge=0, allow_inf_nan=False)):
    try:
        return store.frame(scene_id, t_s)
    except KeyError:
        raise HTTPException(404, "未找到该场景。")
    except ValueError as exc:
        raise HTTPException(422, str(exc))


@app.get("/api/v1/scenes/{scene_id}/analysis")
def analyze(
    scene_id: str,
    start_s: float = Query(ge=0, allow_inf_nan=False),
    end_s: float = Query(ge=0, allow_inf_nan=False),
    target_id: int | None = None,
):
    try:
        return store.analyze(scene_id, start_s, end_s, target_id)
    except KeyError:
        raise HTTPException(404, "未找到该场景。")
    except ValueError as exc:
        raise HTTPException(422, str(exc))


def snapshot(record):
    if not record:
        raise HTTPException(404, "任务不存在或已退出最近任务列表。")
    raw = record.public_snapshot()
    return {k: raw[k] for k in ("jobId", "sceneKey", "stage", "percent", "report", "error")}


@app.post("/api/v1/scenes/{scene_id}/diagnoses", status_code=202)
def diagnose(scene_id: str, req: DiagnosisRequest):
    meta = apollo_scene(scene_id)
    if req.mode == "model" and not settings()["model_enabled"]:
        raise HTTPException(409, "尚未显式启用后端模型。")
    end = meta["duration_s"] if req.end_s is None else req.end_s
    if not req.start_s <= end <= meta["duration_s"] + 1e-9:
        raise HTTPException(422, "所选诊断窗口超出场景范围。")
    if req.target_id is not None and req.target_id not in meta["targets"]:
        raise HTTPException(422, "目标不在场景中。")
    spec = req.model_dump()
    spec.update(end_s=end)
    return snapshot(jobs.create(scene_id, json.dumps(spec, sort_keys=True), force=True))


@app.post("/api/v1/imports", status_code=202)
async def upload(request: Request, filename: str = Query(min_length=1, max_length=160)):
    if Path(filename).name != filename or not re.fullmatch(
        r"[\w .()-]+\.record(?:\.\d+|\.old)?", filename, re.IGNORECASE
    ):
        raise HTTPException(422, "请选择 Apollo .record 文件或其编号分片。")
    if request.headers.get("content-type", "").split(";")[0] != "application/octet-stream":
        raise HTTPException(415, "请以二进制文件流上传 Record。")
    if not request.headers.get("content-length", "0").isdigit():
        raise HTTPException(400, "上传长度无效。")
    if int(request.headers.get("content-length", "0")) > LIMIT:
        raise HTTPException(413, "文件超过本机配置的导入上限。")
    staging = Path(tempfile.mkdtemp(dir=UPLOADS, prefix=".upload-"))
    try:
        target = staging / filename
        count, checksum = 0, hashlib.sha256()
        async with await anyio.open_file(target, "wb") as stream:
            async for chunk in request.stream():
                count += len(chunk)
                if count > LIMIT:
                    raise HTTPException(413, "文件超过本机配置的导入上限。")
                checksum.update(chunk)
                await stream.write(chunk)
        if count < 16:
            raise HTTPException(422, "文件过短，缺少 Record 头。")
        with target.open("rb") as stream:
            header = stream.read(16)
        if header[:4] != b"\x00" * 4 or not 0 < int.from_bytes(header[8:16], "little") <= min(
            count - 16, 2048
        ):
            raise HTTPException(422, "无法识别 Record 文件头。")
        scene_id = "import-" + checksum.hexdigest()
        folder = UPLOADS / scene_id
        try:
            staging.rename(folder)
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                raise
        filename = next(f.name for f in folder.iterdir() if f.is_file())
        return snapshot(
            jobs.create(scene_id, json.dumps({"op": "import", "filename": filename}), force=False)
        )
    finally:
        if staging.exists():
            shutil.rmtree(staging)


@app.get("/api/v1/jobs/{job_id}")
def job(job_id: str):
    return snapshot(jobs.get(job_id))


@app.delete("/api/v1/jobs/{job_id}")
def cancel_job(job_id: str):
    return snapshot(jobs.cancel(job_id))


@app.get("/api/v1/scenes/{scene_id}/reports")
def history(scene_id: str):
    meta = apollo_scene(scene_id) if scene_id not in original.ALLOWED_SCENE_KEYS else {}
    try:
        archived = historical(RESEARCH, scene_id)
        portable = BASE / ".local/frozen-history.json"
        if not archived and meta and portable.is_file():
            bundle_row = json.loads(portable.read_text(encoding="utf-8")).get(scene_id)
            if bundle_row and bundle_row["record_sha256"] == meta["record_sha256"]:
                archived = [
                    {**run, "source": "展机冻结摘要 · " + run["source"]}
                    for run in bundle_row["runs"]
                ]
        history_warning = None
    except (OSError, ValueError, KeyError):
        archived = []
        history_warning = "历史运行缺失、损坏或与冻结摘要不匹配。"
    return {
        "reports": reports.list(scene_id),
        "historical": archived,
        "history_warning": history_warning,
    }


@app.get("/api/v1/reports/{report_id}")
def report_by_id(report_id: str):
    row = reports.get(report_id)
    if row is None:
        raise HTTPException(404, "未找到该报告。")
    return row


@app.get("/api/v1/reports/{report_id}/export")
def export(report_id: str):
    report = report_by_id(report_id)
    content = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
    return Response(
        content,
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="ADS-{report["scene_id"]}-{report["id"]}.json"'
        },
    )


# Upstream routes retain their WebSocket behavior and ReportV2 schema.
app.mount("/", original.app)
