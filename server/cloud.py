"""Production-only admission, network accounting and public API boundary."""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
import time
from contextlib import closing
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import httpx
from . import demo_session

from fastapi import HTTPException
from starlette.responses import JSONResponse

DEMO = os.environ.get("ADS_CLOUD_DEMO") == "1"


def uploads_enabled():
    return DEMO and os.getenv("ADS_DEMO_UPLOADS") == "1"


class DemoLimit(RuntimeError):
    pass


def limit(name, default, minimum=1):
    value = int(os.environ.get(name, default))
    if value < minimum:
        raise ValueError(f"{name} must be >= {minimum}")
    return value


def usage_db(state):
    db = sqlite3.connect(Path(state) / "demo_usage.sqlite3", timeout=5)
    db.execute("""CREATE TABLE IF NOT EXISTS calls (
        day TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER)""")
    return db


def today():
    return datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()


def check_daily(db, day):
    count, = db.execute("SELECT COUNT(*) FROM calls WHERE day=?", (day,)).fetchone()
    if count >= limit("ADS_DAILY_CALLS", 40, 0):
        raise DemoLimit("今日模型调用额度已用完，北京时间零点恢复。")


class BudgetTransport(httpx.BaseTransport):
    """One instance per paid job. Reserve before sending, including uncertain failures."""
    def __init__(self, state, inner=None, *, job=None):
        self.job = job if job is not None else {}
        self.state = state
        self.inner = inner if inner is not None else httpx.HTTPTransport(retries=0)
        self.calls_left = limit("ADS_JOB_CALLS", 6)
        self.tokens_left = limit("ADS_JOB_OUTPUT_TOKENS", 8192)
        self.deadline = self.job.get("deadline", time.monotonic() + limit("ADS_JOB_SECONDS", 240))

    def handle_request(self, request):
        try:
            return self.send_bounded(request)
        except DemoLimit as exc:
            self.job["error"] = str(exc)
            raise

    def send_bounded(self, request):
        if time.monotonic() >= self.deadline:
            raise DemoLimit("本次诊断已达到时间上限。")
        if self.calls_left < 1 or self.tokens_left < 1:
            raise DemoLimit("本次诊断的模型调用或输出 Token 已达上限。")
        payload = json.loads(request.content)
        cap = min(self.tokens_left, limit("ADS_CALL_OUTPUT_TOKENS", 2048),
                  int(payload.get("max_tokens", 2048)))
        payload["max_tokens"] = cap
        headers = request.headers.copy()
        headers.pop("content-length", None)
        extensions = dict(request.extensions)
        remaining = max(.1, self.deadline - time.monotonic())
        extensions["timeout"] = {k: min(v or remaining, remaining)
                                 for k, v in extensions.get("timeout", {}).items()}
        bounded = httpx.Request(request.method, request.url, headers=headers, json=payload,
                                extensions=extensions)
        with closing(usage_db(self.state)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            day = today()
            check_daily(db, day)
            row = db.execute("INSERT INTO calls(day) VALUES(?)", (day,)).lastrowid
        self.calls_left -= 1
        self.tokens_left -= cap
        response = self.inner.handle_request(bounded)
        try:
            response.read()
            if response.is_success:
                usage = response.json().get("usage") or {}
                values = [usage.get(k) for k in ("prompt_tokens", "completion_tokens", "total_tokens")]
                if isinstance(values[1], int) and 0 <= values[1] <= cap:
                    self.tokens_left += cap - values[1]
                with closing(usage_db(self.state)) as db, db:
                    db.execute("UPDATE calls SET input_tokens=?,output_tokens=?,total_tokens=? WHERE rowid=?",
                               (*values, row))
            return response
        finally:
            response.close()

    def close(self):
        self.inner.close()


class PaidJobs:
    """One uvicorn worker. Track actual futures so cancellation cannot free a running slot."""
    def __init__(self):
        self.lock = threading.Lock()
        self.active = None

    def create(self, manager, scene, version, credentials, state, *, identity, force=True):
        with self.lock, manager._lock:
            if self.active:
                previous, owner, job_id, future, submitted = self.active
                if not future.done() or time.monotonic() - submitted < 2:
                    if previous == identity and owner is manager:
                        return owner.get(job_id)
                    if not future.done():
                        raise HTTPException(429, "已有智能体任务运行中，请等待完成。")
            try:
                with closing(usage_db(state)) as db:
                    check_daily(db, today())
            except DemoLimit as exc:
                raise HTTPException(429, str(exc)) from None
            config = dict(credentials, budget_state=state,
                          budget_job={"deadline": time.monotonic() + limit("ADS_JOB_SECONDS", 240)})
            record = manager.create(scene, version, force=force, credentials=config)
            future = manager._futures.get(record.job_id)
            if future is not None:
                self.active = (identity, manager, record.job_id, future, time.monotonic())
            return record


READ = re.compile(r"/api/v1/(?:settings|model-config|scenes(?:/[\w-]+(?:/environment|/frame|/analysis|/reports)?)?|(?:jobs|diagnoses)/[\w-]+|reports/[\w-]+(?:/export)?)\Z")
SUBMIT = re.compile(r"/api/v1/(?:scenes/[\w-]+/diagnoses|diagnoses)\Z")
CANCEL = re.compile(r"/api/v1/(?:jobs|diagnoses)/[\w-]+\Z")


class PublicAPI:
    def __init__(self, app):
        self.app = app
        self.origin = os.environ["ADS_PUBLIC_ORIGIN"]
        url = urlsplit(self.origin)
        if url.scheme != "https" or not url.hostname or self.origin != "https://" + url.netloc:
            raise ValueError("ADS_PUBLIC_ORIGIN must be an exact HTTPS origin")
        self.host = url.netloc

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            headers = dict(scope["headers"])
            path, method = scope["path"], scope.get("method")
            origin = headers.get(b"origin", b"").decode("latin1")
            host = headers.get(b"host", b"").decode("latin1")
            if method == "GET" and path == "/health" and host == "127.0.0.1:18766":
                await JSONResponse({"status": "ok"})(scope, receive, send)
                return
            if scope["type"] == "http" and path == "/_demo_session" and host == self.host:
                response = await demo_session.session(scope, receive, self.origin)
                await response(scope, receive, send)
                return
            trusted = (host == self.host and headers.get(b"x-driveguard-user") == b"demo"
                       and (not origin or origin == self.origin))
            permitted = ((method == "GET" and READ.fullmatch(path))
                         or (method == "POST" and SUBMIT.fullmatch(path))
                         or (method == "POST" and path == "/api/v1/imports" and uploads_enabled())
                         or (method == "DELETE" and CANCEL.fullmatch(path))
                         or (scope["type"] == "websocket" and path == "/ws" and origin == self.origin))
            if not trusted or not permitted:
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    await JSONResponse({"detail": "此操作仅限管理员或当前演示环境未开放。"},
                                       status_code=403)(scope, receive, send)
                return
        await self.app(scope, receive, send)
