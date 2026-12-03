"""Local integration of the pinned Autodrive ASGI app, HINT diagnosis engine, and visual model config center."""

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
import threading
import time
from contextlib import asynccontextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

import anyio
import httpx
from contextlib import ExitStack
from . import cloud, cloud_import
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from apollo_environment import scene_catalog_profile
from apollo_store import ApolloStore
from hint_agent import AgentDiagnosisError, run_hint_agent
from hint_skills import run_all_hint_skills
from hint_stl import run_live_stl_monitor
from . import diagnosis, nuscenes, road_model
from .history import Reports, historical, now, projected_history
from .model_config import ModelConfigStore, validate_base_url

BASE = Path(__file__).resolve().parents[1]
UPSTREAM = Path(os.getenv("AUTODRIVE_ROOT", BASE / "upstream")).resolve()
# Resolve the administrator's selected asset revision once per process.
library_root = os.getenv("ADS_ASSET_ROOT")
if not library_root and cloud.DEMO and Path("/srv/driveguard/libraries/current").is_symlink():
    library_root = "/srv/driveguard/libraries/current"
LIBRARY = Path(library_root).resolve(strict=True) if library_root else None
PUBLIC = LIBRARY / "public" if LIBRARY else Path(
    os.getenv("ADS_PUBLIC_ROOT")
    or os.getenv("AUTODRIVE_PUBLIC_ROOT")
    or BASE / ".local/frontend/public"
).resolve()
STATE = Path(os.getenv("ADS_STATE_DIR", BASE / ".local/server")).resolve()
RESEARCH = LIBRARY / "research" if LIBRARY else Path(os.getenv("ADS_RESEARCH_ROOT", BASE.parent)).resolve()

# Optional legacy env fallback (visual ModelConfigStore takes precedence for real users)
MODEL = tuple(
    os.getenv(k, "").strip() for k in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL")
)
MODEL_ENABLED = os.getenv("ADS_ENABLE_MODEL") == "1" and all(MODEL)
if MODEL_ENABLED:
    validate_base_url(MODEL[1])

if not (UPSTREAM / "backend/server.py").is_file():
    raise RuntimeError("缺少固定版本 Autodrive，请运行产品安装脚本或配置 AUTODRIVE_ROOT。")
sys.path.insert(0, str(UPSTREAM))
sys.path.insert(0, str(UPSTREAM / "harness/src"))
from backend import server as original
from backend.diagnosis_jobs import DiagnosisJobManager
from autodrive_harness import DiagnosisProgress, SceneCatalog
from autodrive_harness.pipeline import DiagnosisCancelled

original.scene_catalog = SceneCatalog(PUBLIC, PUBLIC / "scenes.json")
store = ApolloStore(research_root=RESEARCH, builtin_dir=LIBRARY / "apollo" if LIBRARY else None)
reports = Reports(STATE)
model_configs = ModelConfigStore(STATE)
UPLOADS = STATE / "imports"
UPLOADS.mkdir(exist_ok=True)
LIMIT = int(os.getenv("ADS_MAX_RECORD_BYTES", 8 * 1024**3))
if cloud.DEMO:
    LIMIT = min(LIMIT, cloud_import.FILE_LIMIT)
logger = logging.getLogger(__name__)

# Real-time backend execution step & agent tool-call trace store (keyed by trace_token)
paid_jobs = cloud.PaidJobs()
_TRACE_LOCK = threading.Lock()
_JOB_TRACES: dict[str, dict[str, Any]] = {}
_JOB_TOKEN_BY_ID: dict[str, str] = {}

PHASE_LABELS = {
    "queued": "等待执行",
    "validation": "数据检查",
    "alignment": "时序对齐",
    "stl_monitoring": "规约监测",
    "skill_analysis": "异常检测",
    "evidence": "证据分析",
    "narrative": "根因推理",
    "agent_reasoning": "根因推理",
    "report": "报告生成",
    "complete": "诊断完成",
    "failed": "诊断失败",
    "cancelled": "已取消",
}


def sync_upstream_model() -> None:
    """Disable the mounted upstream module’s process-wide model credentials."""
    # The product resolves credentials per submission. The mounted upstream app
    # only uses its local path; its legacy implicit provider retries stay disabled.
    original.OPENAI_API_KEY = original.OPENAI_BASE_URL = original.OPENAI_MODEL = ""


sync_upstream_model()


def _resolve_active_credentials(profile_id: str | None = None) -> dict[str, Any] | None:
    if cloud.DEMO:
        if profile_id:
            raise HTTPException(403, "演示环境由管理员指定模型。")
        return ({"id": "demo", "provider": "演示模型", "api_key": MODEL[0], "base_url": MODEL[1],
                 "model": MODEL[2], "timeout_s": 30, "max_tokens": cloud.limit("ADS_CALL_OUTPUT_TOKENS", 2048)}
                if MODEL_ENABLED else None)
    try:
        creds = model_configs.resolve_runtime_credentials(profile_id)
    except (ValueError, OSError):
        raise HTTPException(409, "模型地址或凭据存储不可用，请在配置中心检查。") from None
    if creds:
        return creds
    if profile_id or model_configs.get_active_profile():
        raise HTTPException(409, "所选模型配置的密钥不可用，请在配置中心重新保存。")
    if MODEL_ENABLED:
        return {
            "id": "env-legacy",
            "provider": "Environment",
            "api_key": MODEL[0],
            "base_url": MODEL[1],
            "model": MODEL[2],
            "timeout_s": 60.0,
            "max_tokens": 2048,
        }
    return None


class DiagnosisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    start_s: float = Field(default=0, ge=0)
    end_s: float | None = Field(default=None, ge=0)
    target_id: int | None = None
    mode: Literal["offline", "agent", "model"] = "offline"
    profile_id: str | None = None


class ProfileCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: str = Field(min_length=1, max_length=80)
    base_url: str = Field(min_length=1, max_length=320)
    api_key: str = Field(min_length=1, max_length=512)
    model: str = Field(min_length=1, max_length=160)
    timeout_s: float = Field(default=60.0, ge=5.0, le=300.0)
    max_tokens: int = Field(default=2048, ge=128, le=16384)
    set_active: bool = True


class ProfileUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: str | None = Field(default=None, max_length=80)
    base_url: str | None = Field(default=None, max_length=320)
    api_key: str | None = Field(default=None, max_length=512)
    model: str | None = Field(default=None, max_length=160)
    timeout_s: float | None = Field(default=None, ge=5.0, le=300.0)
    max_tokens: int | None = Field(default=None, ge=128, le=16384)
    set_active: bool | None = None


class ConnectionTestRequest(BaseModel):
    capability: Literal["connection", "function_calling"] = "connection"
    model_config = ConfigDict(extra="forbid")
    profile_id: str | None = None
    provider: str | None = Field(default=None, max_length=80)
    base_url: str | None = Field(default=None, max_length=320)
    api_key: str | None = Field(default=None, max_length=512)
    model: str | None = Field(default=None, max_length=160)
    timeout_s: float = Field(default=20.0, ge=5.0, le=60.0)


class SystemSettingsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    pred_error_threshold_m: float | None = None
    control_speed_diff_mps: float | None = None
    moving_speed_mps: float | None = None
    static_displacement_m: float | None = None
    low_speed_gate_mps: float | None = None
    max_agent_steps: int | None = None
    default_ego_length_m: float | None = None
    default_ego_width_m: float | None = None
    default_ego_rear_axle_offset_m: float | None = None


class SceneGeometryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    length: float | None = None
    width: float | None = None
    rear_axle_offset: float | None = 0.0


# Only the worker executing a job can see this in-memory configuration.
# The upstream job token, history and public snapshots contain no credentials.
_job_model: ContextVar[dict | None] = ContextVar("job_model", default=None)


class ArchiveOnCompletion(DiagnosisJobManager):
    """Commit once under the upstream terminal-state lock, before publishing completion."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._queued_models = {}

    def create(self, scene_key, data_version, force=False, *, credentials=None):
        with self._lock:
            record = super().create(scene_key, data_version, force)
            if record.stage == "queued" and credentials:
                self._queued_models.setdefault(record.job_id, dict(credentials))
            return record

    def _execute(self, job_id):
        with self._lock:
            config = self._queued_models.pop(job_id, None)
        token = _job_model.set(config)
        try:
            return super()._execute(job_id)
        finally:
            _job_model.reset(token)

    def _add_terminal(self, job_id):
        self._queued_models.pop(job_id, None)
        rec = self._jobs[job_id]
        budget_error = ((_job_model.get() or {}).get("budget_job") or {}).get("error")
        if rec.stage == "failed" and budget_error:
            rec.error = budget_error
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


def _trace_init(trace_key: str, mode: str) -> None:
    steps = [
        {"id": "validation", "label": "数据检查", "status": "pending", "detail": "", "duration_ms": None},
        {"id": "stl_monitoring", "label": "规约监测", "status": "pending", "detail": "", "duration_ms": None},
        {"id": "skill_analysis", "label": "异常检测", "status": "pending", "detail": "", "duration_ms": None},
        {"id": "evidence", "label": "证据分析", "status": "pending", "detail": "", "duration_ms": None},
    ]
    if mode in ("agent", "model"):
        steps.append(
            {"id": "agent_reasoning", "label": "根因推理", "status": "pending", "detail": "", "duration_ms": None}
        )
    steps.append({"id": "report", "label": "报告生成", "status": "pending", "detail": "", "duration_ms": None})
    with _TRACE_LOCK:
        if len(_JOB_TRACES) > 80:
            oldest = list(_JOB_TRACES.keys())[:20]
            for k in oldest:
                _JOB_TRACES.pop(k, None)
        _JOB_TRACES[trace_key] = {
            "phase_id": "validation",
            "phase_label": "数据检查",
            "mode": mode,
            "steps": steps,
            "tool_calls": [],
            "error": None,
        }


def _trace_set_error(trace_key: str, message: str) -> None:
    with _TRACE_LOCK:
        bag = _JOB_TRACES.get(trace_key)
        if bag:
            bag["error"] = message


def _trace_update_step(trace_key: str, step_id: str, status: str, detail: str = "", duration_ms: int | None = None) -> None:
    with _TRACE_LOCK:
        bag = _JOB_TRACES.get(trace_key)
        if not bag:
            return
        bag["phase_id"] = step_id
        bag["phase_label"] = PHASE_LABELS.get(step_id, step_id)
        for s in bag["steps"]:
            if s["id"] == step_id:
                s["status"] = status
                if detail:
                    s["detail"] = detail
                if duration_ms is not None:
                    s["duration_ms"] = duration_ms
                break


def _trace_add_tool(trace_key: str, tool_entry: dict[str, Any]) -> None:
    with _TRACE_LOCK:
        bag = _JOB_TRACES.get(trace_key)
        if bag:
            bag["tool_calls"].append(tool_entry)


def _trace_snapshot(trace_key: str) -> dict[str, Any] | None:
    with _TRACE_LOCK:
        bag = _JOB_TRACES.get(trace_key)
        if not bag:
            return None
        return {
            "phase_id": bag["phase_id"],
            "phase_label": bag["phase_label"],
            "mode": bag["mode"],
            "steps": [dict(s) for s in bag["steps"]],
            "tool_calls": [dict(t) for t in bag["tool_calls"]],
            "error": bag.get("error"),
        }


def run_job(scene_id, token, progress, cancelled):
    spec = json.loads(token)
    trace_key = token

    def advance(stage, percent):
        if cancelled():
            raise DiagnosisCancelled()
        # Upstream DiagnosisProgress supports standard stage names; map custom stages cleanly
        upstream_stage = {
            "stl_monitoring": "alignment",
            "skill_analysis": "evidence",
            "agent_reasoning": "narrative",
        }.get(stage, stage)
        progress(DiagnosisProgress(stage=upstream_stage, percent=percent))

    advance("validation", 1)
    if spec.get("op") == "import":
        source = UPLOADS / scene_id / spec["filename"]
        try:
            if cloud.DEMO:
                try:
                    metrics = cloud_import.build(source, scene_id, store.cache, cancelled)
                except Exception:
                    if not store._file(scene_id).exists():
                        source.unlink(missing_ok=True)
                        source.parent.rmdir()
                    raise
                return {"imported": True, "scene_id": scene_id, "parser": metrics}
            result = store.build(
                source,
                scene_id,
                lambda fraction: advance("alignment", int(95 * fraction) + 2),
                cancelled,
            )
        except InterruptedError as exc:
            raise DiagnosisCancelled() from exc
        return {"imported": True, "scene_id": result["id"]}

    mode = spec.get("mode", "offline")
    _trace_init(trace_key, mode)

    # Step 1: Data validation
    t_step = time.perf_counter()
    _trace_update_step(trace_key, "validation", "running", "核验日志元数据与可用话题")
    meta = store.metadata(scene_id)
    start, end = float(spec["start_s"]), float(spec["end_s"])
    target_id = spec.get("target_id")
    sys_settings = model_configs.get_system_settings()
    has_sqlite = store._file(scene_id).is_file()
    ego_geo = store.get_scene_geometry(scene_id, sys_settings) if has_sqlite else None
    _trace_update_step(
        trace_key,
        "validation",
        "done",
        meta.get("completeness") or f"时长 {meta.get('duration_s', 0):.1f}s",
        int((time.perf_counter() - t_step) * 1000),
    )

    # Step 2: Window alignment + Live STL monitoring
    advance("stl_monitoring", 16)
    t_step = time.perf_counter()
    _trace_update_step(trace_key, "stl_monitoring", "running", "执行实时定量 STL 安全规约监测")
    analysis = store.analyze(scene_id, start, end, target_id, ego_geometry=ego_geo) if has_sqlite else store.analyze(scene_id, start, end, target_id)
    if cancelled():
        raise DiagnosisCancelled()

    stl_result: dict[str, Any] = {
        "engine": "hint-stl-live-v1",
        "applicable": False,
        "rules": [],
        "violations": [],
        "violation_interval": None,
        "map_available": False,
    }
    if has_sqlite:
        env = store.environment(scene_id)
        map_data = env.get("map")
        with store._connection(scene_id) as db:
            stl_result = run_live_stl_monitor(
                db, meta, start, end, ego_geometry=ego_geo, map_data=map_data
            )
    viol_cnt = len(stl_result.get("violations") or [])
    _trace_update_step(
        trace_key,
        "stl_monitoring",
        "done",
        f"评估 {len([r for r in stl_result.get('rules', []) if r.get('applicable')])} 项适用规约，检出 {viol_cnt} 项违反",
        int((time.perf_counter() - t_step) * 1000),
    )

    # Step 3: Execute all 6 HINT Diagnostic Skills
    advance("skill_analysis", 44)
    t_step = time.perf_counter()
    _trace_update_step(trace_key, "skill_analysis", "running", "运行 6 项 HINT 诊断 Skills 与反误归因门控")
    skill_bundle: dict[str, Any] = {
        "skills": [],
        "findings": [],
        "ranked_candidates": [],
        "gates_triggered": [],
    }
    if has_sqlite:
        with store._connection(scene_id) as db:
            skill_bundle = run_all_hint_skills(
                db,
                meta,
                start,
                end,
                target_id=target_id,
                stl_result=stl_result,
                settings=sys_settings,
            )
    if cancelled():
        raise DiagnosisCancelled()
    _trace_update_step(
        trace_key,
        "skill_analysis",
        "done",
        f"检出 {len(skill_bundle['findings'])} 项模块异常，触发 {len(skill_bundle['gates_triggered'])} 项门控",
        int((time.perf_counter() - t_step) * 1000),
    )

    # Step 4: Grounded evidence synthesis
    advance("evidence", 66)
    t_step = time.perf_counter()
    _trace_update_step(trace_key, "evidence", "running", "构建带消息序号与时间戳的可回放证据链")
    evidence = diagnosis.build_grounded_evidence(
        analysis, stl_result, skill_bundle, start, end, scene_id=scene_id, target_id=target_id, origin_ns=meta.get("start_ns")
    )
    _trace_update_step(
        trace_key,
        "evidence",
        "done",
        f"生成 {len(evidence)} 条可回放证据",
        int((time.perf_counter() - t_step) * 1000),
    )

    # Step 5 (Agent mode only): Real OpenAI-compatible Tool-Calling HINT Agent
    agent_result = None
    if mode in ("agent", "model"):
        advance("agent_reasoning", 74)
        t_step = time.perf_counter()
        creds = _job_model.get()
        if not creds:
            _trace_update_step(trace_key, "agent_reasoning", "failed", "未配置可用的模型 API")
            raise RuntimeError("未配置可用的大模型 API，请先在「模型配置」中保存并测试连接。")
        _trace_update_step(
            trace_key,
            "agent_reasoning",
            "running",
            f"正在调用 {creds['provider']} / {creds['model']} 执行工具核验与根因推理",
        )
        call_audit = []
        try:
            with store._connection(scene_id) as db, ExitStack() as stack:
                if cloud.DEMO:
                    http = stack.enter_context(httpx.Client(transport=cloud.BudgetTransport(creds["budget_state"], job=creds["budget_job"])))
                    creds = dict(creds, http_client=http)
                    sys_settings = dict(sys_settings, max_agent_steps=min(cloud.limit("ADS_JOB_CALLS", 6),
                                        sys_settings.get("max_agent_steps") or 6))
                agent_result = run_hint_agent(
                    db=db,
                    info=meta,
                    start_s=start,
                    end_s=end,
                    target_id=target_id,
                    stl_result=stl_result,
                    skill_bundle=skill_bundle,
                    evidence_list=evidence,
                    credentials=creds,
                    config_store=model_configs,
                    settings=sys_settings,
                    cancelled=cancelled,
                    call_audit=call_audit,
                    on_trace=lambda entry: _trace_add_tool(trace_key, entry),
                )
        except InterruptedError as exc:
            _trace_update_step(trace_key, "agent_reasoning", "failed", "用户已取消诊断")
            raise DiagnosisCancelled() from exc
        except AgentDiagnosisError as exc:
            _trace_set_error(trace_key, exc.message)
            _trace_update_step(
                trace_key,
                "agent_reasoning",
                "failed",
                exc.message,
                int((time.perf_counter() - t_step) * 1000),
            )
            trace = (_trace_snapshot(trace_key) or {}).get("tool_calls", [])
            candidate = next((row["candidate"] for row in reversed(trace) if row.get("candidate")), None)
            usage = {"calls": len(call_audit), "total_latency_ms": sum(r["latency_ms"] for r in call_audit)}
            for field in ("prompt_tokens", "completion_tokens", "total_tokens"):
                known = call_audit and all(isinstance(r.get(field), int) for r in call_audit)
                usage[field] = sum(r[field] for r in call_audit) if known else None
            agent_result = {
                "status": "incomplete", "provider": creds["provider"], "model": creds["model"],
                "root_cause_module": None, "candidate": candidate, "confidence": None,
                "evidence_ids": [], "causal_chain": [], "tool_calls": trace,
                "limitations": [exc.message], "error_code": exc.code,
                "llm_calls": call_audit, "usage": usage,
                "conclusion": "智能体诊断未完成，以下为已核实的分析结果",
            }
        else:
            rc_raw = agent_result.get("root_cause_module")
            rc_zh = {"Prediction": "预测模块", "Planning": "规划模块", "Control": "控制模块"}.get(
                str(rc_raw or ""), str(rc_raw or "证据不足")
            )
            _trace_update_step(
                trace_key,
                "agent_reasoning",
                "done",
                f"完成 {len(agent_result['tool_calls'])} 次工具调用，定位：{rc_zh}",
                int((time.perf_counter() - t_step) * 1000),
            )

    # Step 6: Report generation
    advance("report", 95)
    t_step = time.perf_counter()
    _trace_update_step(trace_key, "report", "running", "汇总结论与证据并写入本机档案")
    report = diagnosis.make_hint_report(
        meta,
        analysis,
        stl_result,
        skill_bundle,
        evidence,
        start,
        end,
        target_id,
        agent_result=agent_result,
    )
    _trace_update_step(
        trace_key,
        "report",
        "done",
        "诊断报告已生成",
        int((time.perf_counter() - t_step) * 1000),
    )
    report["execution_steps"] = (_trace_snapshot(trace_key) or {}).get("steps", [])
    return report


def run_road_job(scene_key, version, progress, cancelled):
    creds = _job_model.get()
    if not creds:
        return original.run_scene_diagnosis(original.scene_catalog, scene_key, version, progress, cancelled=cancelled)
    with road_model.provider_session(creds, model_configs, "road_diagnosis", scene_key) as client:
        composer = original.create_model_narrative_composer(client, creds["model"])
        report = original.run_scene_diagnosis(original.scene_catalog, scene_key, version, progress,
                                               composer=composer, model_name=creds["model"], cancelled=cancelled)
        if report.meta.generation.mode != "model-grounded":
            raise ValueError("模型叙述未通过核验")
        return report


original.diagnosis_jobs.shutdown()
original.diagnosis_jobs = ArchiveOnCompletion(run_road_job)
jobs = ArchiveOnCompletion(run_job, max_completed=40)


@asynccontextmanager
async def lifespan(_app):
    if cloud.DEMO:
        cloud_import.prune_staging(UPLOADS, store.cache)
    yield
    await run_in_threadpool(jobs.shutdown)
    await run_in_threadpool(original.diagnosis_jobs.shutdown)


app = FastAPI(
    title="基于智能体的自动驾驶故障诊断与可视化分析平台", version="1.0", lifespan=lifespan
)


@app.exception_handler(RequestValidationError)
async def validation_error(request, exc):
    if request.url.path.startswith("/api/v1/model-config"):
        # Pydantic includes the offending input (including secrets) in errors.
        fields = [{"loc": error["loc"], "msg": "字段值无效", "type": error["type"]}
                  for error in exc.errors()]
        return JSONResponse(status_code=422, content={"detail": fields})
    return await request_validation_exception_handler(request, exc)


app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?",
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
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


app.add_middleware(cloud.PublicAPI if cloud.DEMO else LocalBrowserOnly)


def _data_paths() -> dict[str, str]:
    return {
        "apollo_cache_dir": str(store.cache),
        "reports_db": str(reports.path),
        "model_config_db": str(model_configs.db_path),
        "uploads_dir": str(UPLOADS),
    }


def apollo_scene(scene_id):
    try:
        meta = store.metadata(scene_id)
        sys_settings = model_configs.get_system_settings()
        geo = store.get_scene_geometry(scene_id, sys_settings)
        return {
            **meta,
            **scene_catalog_profile(
                meta,
                store.catalog().get(scene_id),
                scene_id,
                portable_map_exists=store.has_portable_map(scene_id),
            ),
            "ego_geometry": geo,
        }
    except (KeyError, ValueError):
        raise HTTPException(404, "未找到该 Apollo 场景。")


def catalog():
    apollo = []
    frozen_catalog = store.catalog()
    report_stats = reports.summary_by_scene()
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
            "record_revision",
        )
        sid = row["id"]
        profile = scene_catalog_profile(
            row,
            frozen_catalog.get(sid),
            sid,
            portable_map_exists=store.has_portable_map(sid),
        )
        stat = report_stats.get(sid) or {}
        apollo.append(
            {
                **{k: row[k] for k in keys if k in row},
                **profile,
                "integrity": "partial" if row.get("missing_topics") else "complete",
                "diagnosis_count": stat.get("report_count", 0),
                "latest_report_mode": stat.get("latest_mode"),
                "latest_report_at": stat.get("latest_at"),
            }
        )
    road_rows = []
    for r in nuscenes.scenes(PUBLIC):
        stat = report_stats.get(r["id"]) or {}
        road_rows.append(
            {
                **r,
                "display_name": r["name"],
                "category": "real_road",
                "diagnosis_count": stat.get("report_count", 0),
                "latest_report_mode": stat.get("latest_mode"),
                "latest_report_at": stat.get("latest_at"),
            }
        )
    return road_rows + apollo


# ---------------------------------------------------------------------------
# Visual Model API Configuration Center & System Settings Endpoints
# ---------------------------------------------------------------------------


@app.get("/api/v1/settings")
def settings():
    if cloud.DEMO:
        return get_model_config()
    snap = model_configs.status_snapshot(data_paths=_data_paths())
    has_legacy = bool(MODEL_ENABLED and all(MODEL))
    return {
        "model_enabled": bool(snap["model_enabled"] or has_legacy),
        "model_status": snap["status"],
        "model_status_label": snap["status_label"],
        "active_profile": snap["active_profile"],
        "system_settings": snap["system_settings"],
        "software_version": snap["software_version"],
    }


@app.get("/api/v1/model-config")
def get_model_config():
    if cloud.DEMO:
        return {"uploads_enabled": cloud.uploads_enabled(), "status": "configured" if MODEL_ENABLED else "unconfigured",
                "status_label": "模型已配置" if MODEL_ENABLED else "管理员尚未配置模型",
                "model_enabled": bool(MODEL_ENABLED),
                "active_profile": {"provider": "演示模型", "model": MODEL[2]} if MODEL_ENABLED else None}
    return model_configs.status_snapshot(data_paths=_data_paths())


@app.post("/api/v1/model-config/profiles", status_code=201)
def create_model_profile(req: ProfileCreateRequest):
    try:
        profile = model_configs.create_profile(**req.model_dump())
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    sync_upstream_model()
    return {
        "profile": profile,
        "snapshot": model_configs.status_snapshot(data_paths=_data_paths()),
    }


@app.put("/api/v1/model-config/profiles/{profile_id}")
def update_model_profile(profile_id: str, req: ProfileUpdateRequest):
    try:
        profile = model_configs.update_profile(profile_id, **req.model_dump())
    except KeyError as exc:
        raise HTTPException(404, str(exc))
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    sync_upstream_model()
    return {
        "profile": profile,
        "snapshot": model_configs.status_snapshot(data_paths=_data_paths()),
    }


@app.post("/api/v1/model-config/profiles/{profile_id}/activate")
def activate_model_profile(profile_id: str):
    try:
        profile = model_configs.activate_profile(profile_id)
    except KeyError as exc:
        raise HTTPException(404, str(exc))
    sync_upstream_model()
    return {
        "profile": profile,
        "snapshot": model_configs.status_snapshot(data_paths=_data_paths()),
    }


@app.delete("/api/v1/model-config/profiles/{profile_id}")
def delete_model_profile(profile_id: str):
    try:
        model_configs.delete_profile(profile_id)
    except KeyError as exc:
        raise HTTPException(404, str(exc))
    sync_upstream_model()
    return {"deleted": True, "snapshot": model_configs.status_snapshot(data_paths=_data_paths())}


@app.post("/api/v1/model-config/test")
async def test_model_connection(req: ConnectionTestRequest):
    try:
        result = await run_in_threadpool(lambda: model_configs.test_connection(**req.model_dump()))
    except KeyError as exc:
        raise HTTPException(404, str(exc))
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    return {
        **result,
        "snapshot": model_configs.status_snapshot(data_paths=_data_paths()),
    }


@app.get("/api/v1/model-config/usage")
def get_model_usage(limit: int = Query(default=40, ge=1, le=200)):
    return model_configs.usage_summary(limit=limit)


@app.put("/api/v1/system-settings")
def update_system_settings(req: SystemSettingsRequest):
    updates = {k: v for k, v in req.model_dump(exclude_unset=True).items()}
    try:
        updated = model_configs.update_system_settings(updates)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    return {"system_settings": updated}


# ---------------------------------------------------------------------------
# Unified Scenes, Replay, Analysis, Map/Geometry Extension, Import & Diagnosis
# ---------------------------------------------------------------------------


@app.get("/api/v1/scenes")
def list_scenes():
    return {"schema_version": "1.0", "scenes": catalog()}


@app.get("/api/v1/scenes/{scene_id}")
def scene_info(scene_id: str):
    if scene_id in original.ALLOWED_SCENE_KEYS:
        row = next((r for r in nuscenes.scenes(PUBLIC) if r["id"] == scene_id), None)
        if row is None:
            raise HTTPException(404, "该真实道路场景尚未安装。")
        return {**row, "display_name": row["name"], "category": "real_road"}
    meta = apollo_scene(scene_id)
    if LIBRARY and meta.get("record_revision") == "hint-canonical-v3":
        try:
            rows = projected_history(RESEARCH / "frozen-history.json", scene_id, meta["record_sha256"])
        except (OSError, KeyError, ValueError):
            meta["history_warning"] = "历史运行缺失、损坏或与冻结摘要不匹配。"
        else:
            meta["historical"] = next(iter(rows), None)
    return meta


@app.get("/api/v1/scenes/{scene_id}/environment")
def scene_environment(scene_id: str):
    try:
        return store.environment(scene_id)
    except KeyError:
        raise HTTPException(404, "未找到该场景。")
    except ValueError as exc:
        raise HTTPException(422, str(exc))


@app.put("/api/v1/scenes/{scene_id}/geometry")
def set_scene_geometry(scene_id: str, req: SceneGeometryRequest):
    try:
        geo = store.save_scene_geometry(scene_id, req.length, req.width, req.rear_axle_offset)
    except KeyError:
        raise HTTPException(404, "未找到该场景。")
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    return {"scene_id": scene_id, "ego_geometry": geo}


@app.post("/api/v1/scenes/{scene_id}/map")
async def upload_scene_map(
    scene_id: str,
    request: Request,
    map_name: str = Query(default="custom_hd_map", min_length=1, max_length=64),
):
    raw = await request.body()
    if len(raw) > 80 * 1024 * 1024:
        raise HTTPException(413, "地图 JSON 超过 80 MB 限制。")
    try:
        parsed = json.loads(raw.decode("utf-8"))
        extracted = await run_in_threadpool(store.save_scene_map, scene_id, parsed, map_name)
    except KeyError:
        raise HTTPException(404, "未找到该场景。")
    except (UnicodeDecodeError, ValueError) as exc:
        raise HTTPException(422, str(exc))
    return {
        "scene_id": scene_id,
        "map_available": extracted["available"],
        "lane_count": len(extracted.get("lanes") or []),
    }


@app.get("/api/v1/scenes/{scene_id}/frame")
def frame(scene_id: str, t_s: float = Query(ge=0, allow_inf_nan=False)):
    try:
        geo = store.get_scene_geometry(scene_id, model_configs.get_system_settings())
        return store.frame(scene_id, t_s, ego_geometry=geo)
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
        geo = store.get_scene_geometry(scene_id, model_configs.get_system_settings())
        return store.analyze(scene_id, start_s, end_s, target_id, ego_geometry=geo)
    except KeyError:
        raise HTTPException(404, "未找到该场景。")
    except ValueError as exc:
        raise HTTPException(422, str(exc))


def snapshot(record):
    if not record:
        raise HTTPException(404, "任务不存在或已退出最近任务列表。")
    raw = record.public_snapshot()
    out = {k: raw[k] for k in ("jobId", "sceneKey", "stage", "percent", "report", "error")}
    trace_token = _JOB_TOKEN_BY_ID.get(out["jobId"])
    trace = _trace_snapshot(trace_token) if trace_token else None
    if trace:
        out["phaseLabel"] = (
            PHASE_LABELS.get(out["stage"], trace["phase_label"])
            if out["stage"] in ("complete", "failed", "cancelled")
            else trace["phase_label"]
        )
        out["steps"] = trace["steps"]
        out["toolCalls"] = trace["tool_calls"]
        out["mode"] = trace["mode"]
        if out["stage"] == "failed" and trace.get("error"):
            out["error"] = trace["error"]
    else:
        out["phaseLabel"] = PHASE_LABELS.get(out["stage"], out["stage"])
        out["steps"] = []
        out["toolCalls"] = []
    return out


@app.post("/api/v1/scenes/{scene_id}/diagnoses", status_code=202)
def diagnose(scene_id: str, req: DiagnosisRequest):
    meta = apollo_scene(scene_id)
    creds = _resolve_active_credentials(req.profile_id) if req.mode in ("agent", "model") else None
    if req.mode in ("agent", "model") and not creds:
        raise HTTPException(409, "尚未配置可用的大模型 API，请先在「模型配置」中添加并保存模型。")
    end = meta["duration_s"] if req.end_s is None else req.end_s
    if not req.start_s <= end <= meta["duration_s"] + 1e-9:
        raise HTTPException(422, "所选诊断窗口超出场景范围。")
    if req.target_id is not None and req.target_id not in meta["targets"]:
        raise HTTPException(422, "目标不在场景中。")
    spec = req.model_dump()
    spec.update(end_s=end, run_nonce=time.time_ns())
    token = json.dumps(spec, sort_keys=True)
    if cloud.DEMO and creds:
        identity = (scene_id, spec["start_s"], end, req.target_id)
        record = paid_jobs.create(jobs, scene_id, token, creds, STATE, identity=identity)
        token = record.data_version
    else:
        record = jobs.create(scene_id, token, force=True, credentials=creds)
    with _TRACE_LOCK:
        if len(_JOB_TOKEN_BY_ID) > 120:
            for k in list(_JOB_TOKEN_BY_ID.keys())[:40]:
                _JOB_TOKEN_BY_ID.pop(k, None)
        _JOB_TOKEN_BY_ID[record.job_id] = token
    return snapshot(record)


@app.post("/api/v1/imports", status_code=202)
async def upload(request: Request, filename: str = Query(min_length=1, max_length=160)):
    if not cloud.DEMO:
        return await _stage_upload(request, filename)
    cloud_import.admit(UPLOADS, store.cache)
    try:
        with anyio.fail_after(45):
            result = await _stage_upload(request, filename)
        with jobs._lock:
            future = jobs._futures.get(result["jobId"])
            if future is not None:
                future.add_done_callback(lambda _: cloud_import.gate.release())
            else:
                cloud_import.gate.release()
        return result
    except TimeoutError:
        cloud_import.gate.release()
        raise HTTPException(408, "上传超时，请使用较小文件重试。") from None
    except BaseException:
        cloud_import.gate.release()
        raise


async def _stage_upload(request, filename):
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
        portable = RESEARCH / "frozen-history.json" if LIBRARY else BASE / ".local/frozen-history.json"
        if not archived and meta:
            archived = projected_history(portable, scene_id, meta["record_sha256"])
            if not LIBRARY:
                archived = [{**run, "source": "展机冻结摘要 · " + run["source"]} for run in archived]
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
@app.post("/api/v1/diagnoses", status_code=202)
def create_road_diagnosis(req: original.CreateDiagnosisRequest):
    creds = _resolve_active_credentials()
    if cloud.DEMO and creds:
        if req.sceneKey not in {r["id"] for r in nuscenes.scenes(PUBLIC) if r["integrity"] == "complete"}:
            raise HTTPException(404, "该道路案例尚未装入。")
        return paid_jobs.create(original.diagnosis_jobs, req.sceneKey, req.dataVersion, creds, STATE,
                                identity=(req.sceneKey, req.dataVersion), force=req.force).public_snapshot()
    return original.diagnosis_jobs.create(req.sceneKey, req.dataVersion, force=req.force,
                                          credentials=creds).public_snapshot()


@app.get("/health")
def health():
    profile = model_configs.get_active_profile()
    return {"status": "ok", "mode": "model" if profile or MODEL_ENABLED else "fallback",
            "model": profile["model"] if profile else MODEL[2] if MODEL_ENABLED else ""}


@app.websocket("/ws")
async def road_websocket(socket: WebSocket):
    await socket.accept()
    try:
        while True:
            try:
                payload = await socket.receive_json()
                frame = original.extract_frame(payload)
                def diagnose_frame():
                    creds = None if cloud.DEMO else _resolve_active_credentials()
                    return road_model.diagnose_frame(original, frame, creds, model_configs)
                result = await run_in_threadpool(diagnose_frame)
                await socket.send_json(result.model_dump())
            except (RuntimeError, HTTPException):
                await socket.send_json({"error": "模型请求或回复核验失败，请查看模型调用记录。"})
            except (ValueError, TypeError, AttributeError):
                await socket.send_json({"error": "当前帧数据无效。"})
    except WebSocketDisconnect:
        return


app.mount("/", original.app)
