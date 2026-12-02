"""Secure local model API configuration, OS credential storage, and real usage ledger.

API keys are stored preferentially in the macOS Keychain via the native ``security`` CLI,
falling back to a ``0600``-protected local file under the gitignored state directory when
Keychain is unavailable or explicitly bypassed (e.g. isolated test sandboxes).
Raw API keys are never returned by read APIs once saved.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AuthenticationError,
    NotFoundError,
    OpenAI,
    RateLimitError,
)

from .history import now

KEYCHAIN_SERVICE_PREFIX = "com.ads-diagnostic-agent.llm"

DEFAULT_SYSTEM_SETTINGS: dict[str, Any] = {
    "pred_error_threshold_m": 3.0,
    "control_speed_diff_mps": 1.0,
    "moving_speed_mps": 0.3,
    "static_displacement_m": 1.0,
    "low_speed_gate_mps": 0.2,
    "max_agent_steps": 6,
    "default_ego_length_m": None,
    "default_ego_width_m": None,
    "default_ego_rear_axle_offset_m": None,
}


def mask_api_key(key: str) -> str:
    clean = (key or "").strip()
    if not clean:
        return ""
    if len(clean) < 10:
        return "••••••"
    return f"{clean[:3]}••••••{clean[-3:]}"


def validate_base_url(url: str) -> str:
    clean = (url or "").strip().rstrip("/")
    parsed = urlsplit(clean)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Base URL 必须为合法的 http:// 或 https:// 地址。")
    return clean


def sanitize_error_text(text: str, secret: str = "") -> str:
    clean = (text or "").strip()
    if secret and len(secret) >= 6:
        clean = clean.replace(secret, "[REDACTED]")
    return clean[:320]


def classify_openai_error(exc: Exception, secret: str = "") -> tuple[str, str]:
    raw = sanitize_error_text(str(exc), secret)
    low = raw.lower()
    if isinstance(exc, AuthenticationError) or "invalid_api_key" in low or "authentication" in low or "401" in low:
        return "auth_error", "API Key 无效或未授权，请在「模型配置」中核对密钥。"
    if (
        "insufficient balance" in low
        or "insufficient_quota" in low
        or "quota" in low
        or "balance" in low
        or (isinstance(exc, APIStatusError) and getattr(exc, "status_code", None) == 402)
    ):
        return "quota_exceeded", "当前 API 账户额度或余额不足，请检查服务商账户余额后重试。"
    if (
        isinstance(exc, NotFoundError)
        or "model_not_found" in low
        or "does not exist" in low
        or "supported api model" in low
        or "model not exist" in low
        or "unknown model" in low
    ):
        return "model_not_found", "所填模型名称不存在或当前服务商不支持该模型，请核对 Model Name。"
    if isinstance(exc, RateLimitError) or (
        isinstance(exc, APIStatusError) and getattr(exc, "status_code", None) == 429
    ):
        return "rate_limited", "模型服务请求频率受限，请稍后重试。"
    if isinstance(exc, (APITimeoutError, TimeoutError)) or "timed out" in low or "timeout" in low:
        return "timeout", "模型请求超时，请检查网络连接、Base URL 或在高级设置中增大超时时间。"
    if isinstance(exc, APIConnectionError):
        return "connection_error", "无法连接至指定 Base URL，请确认服务地址可达且网络正常。"
    if isinstance(exc, APIStatusError):
        code = getattr(exc, "status_code", None)
        return f"http_{code or 'error'}", f"模型服务返回错误（HTTP {code or '未知'}）：{raw}"
    return "api_error", f"模型调用失败：{raw or type(exc).__name__}"


class CredentialStore:
    """Stores API keys in macOS Keychain when available, else chmod-0600 local JSON."""

    def __init__(self, state_dir: Path):
        self.state_dir = state_dir.resolve()
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.fallback_file = self.state_dir / ".secrets.json"
        ns = hashlib.sha256(str(self.state_dir).encode("utf-8")).hexdigest()[:12]
        self.service_name = f"{KEYCHAIN_SERVICE_PREFIX}.{ns}"
        forced = os.getenv("ADS_CREDENTIAL_BACKEND", "").strip().lower()
        in_temp = any(
            part in ("tmp", "T", "pytest-of-" + os.getenv("USER", ""))
            for part in self.state_dir.parts
        ) or str(self.state_dir).startswith(("/tmp/", "/private/tmp/", "/var/folders/"))
        self.prefer_keychain = (
            sys.platform == "darwin"
            and forced != "file"
            and not in_temp
            and Path("/usr/bin/security").is_file()
        )

    def _read_fallback(self) -> dict[str, str]:
        if not self.fallback_file.is_file():
            return {}
        try:
            data = json.loads(self.fallback_file.read_text(encoding="utf-8"))
            return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_fallback(self, payload: dict[str, str]) -> None:
        tmp = self.fallback_file.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(payload, stream, ensure_ascii=False)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.fallback_file)
        os.chmod(self.fallback_file, 0o600)

    def set_secret(self, account: str, secret: str) -> str:
        if self.prefer_keychain:
            try:
                res = subprocess.run(
                    [
                        "/usr/bin/security",
                        "add-generic-password",
                        "-U",
                        "-s",
                        self.service_name,
                        "-a",
                        account,
                        "-w",
                        secret,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                if res.returncode == 0:
                    # Clean any stale fallback entry for this account
                    data = self._read_fallback()
                    if account in data:
                        data.pop(account, None)
                        self._write_fallback(data)
                    return "macos_keychain"
            except Exception:
                pass
        data = self._read_fallback()
        data[account] = secret
        self._write_fallback(data)
        return "protected_local_file"

    def get_secret(self, account: str, backend_hint: str = "") -> str | None:
        if backend_hint == "macos_keychain" or (not backend_hint and self.prefer_keychain):
            try:
                res = subprocess.run(
                    [
                        "/usr/bin/security",
                        "find-generic-password",
                        "-s",
                        self.service_name,
                        "-a",
                        account,
                        "-w",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                if res.returncode == 0 and res.stdout.strip():
                    return res.stdout.strip()
            except Exception:
                pass
        return self._read_fallback().get(account)

    def delete_secret(self, account: str) -> None:
        if self.prefer_keychain:
            try:
                subprocess.run(
                    [
                        "/usr/bin/security",
                        "delete-generic-password",
                        "-s",
                        self.service_name,
                        "-a",
                        account,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
            except Exception:
                pass
        data = self._read_fallback()
        if account in data:
            data.pop(account, None)
            self._write_fallback(data)


class ModelConfigStore:
    """Manages OpenAI-compatible model profiles, system diagnostic parameters, and usage history."""

    def __init__(self, state_dir: Path):
        self.state_dir = state_dir.resolve()
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.state_dir / "model_config.sqlite3"
        self.secrets = CredentialStore(self.state_dir)
        with closing(self._connect()) as db, db:
            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS profiles (
                    id TEXT PRIMARY KEY,
                    provider TEXT NOT NULL,
                    base_url TEXT NOT NULL,
                    model TEXT NOT NULL,
                    timeout_s REAL NOT NULL DEFAULT 60.0,
                    max_tokens INTEGER NOT NULL DEFAULT 2048,
                    key_hint TEXT NOT NULL,
                    key_backend TEXT NOT NULL,
                    is_active INTEGER NOT NULL DEFAULT 0,
                    last_test_status TEXT NOT NULL DEFAULT 'untested',
                    last_test_message TEXT,
                    last_tested_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS usage_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at TEXT NOT NULL,
                    profile_id TEXT,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    scene_id TEXT,
                    call_count INTEGER NOT NULL DEFAULT 1,
                    prompt_tokens INTEGER,
                    completion_tokens INTEGER,
                    total_tokens INTEGER,
                    latency_ms INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    error_code TEXT,
                    error_message TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_log(created_at DESC, id DESC);
                CREATE TABLE IF NOT EXISTS system_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """
            )

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def _public_profile(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "provider": row["provider"],
            "base_url": row["base_url"],
            "model": row["model"],
            "timeout_s": float(row["timeout_s"]),
            "max_tokens": int(row["max_tokens"]),
            "key_hint": row["key_hint"],
            "has_api_key": bool(row["key_hint"]),
            "key_backend": row["key_backend"],
            "is_active": bool(row["is_active"]),
            "last_test_status": row["last_test_status"],
            "last_test_message": row["last_test_message"],
            "last_tested_at": row["last_tested_at"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def list_profiles(self) -> list[dict[str, Any]]:
        with closing(self._connect()) as db:
            rows = db.execute(
                "SELECT * FROM profiles ORDER BY is_active DESC, updated_at DESC"
            ).fetchall()
        return [self._public_profile(r) for r in rows]

    def get_active_profile(self) -> dict[str, Any] | None:
        with closing(self._connect()) as db:
            row = db.execute(
                "SELECT * FROM profiles WHERE is_active = 1 ORDER BY updated_at DESC LIMIT 1"
            ).fetchone()
        return self._public_profile(row) if row else None

    def resolve_runtime_credentials(self, profile_id: str | None = None) -> dict[str, Any] | None:
        """Internal backend-only accessor returning decrypted credentials for live API requests."""
        with closing(self._connect()) as db:
            if profile_id:
                row = db.execute("SELECT * FROM profiles WHERE id = ?", (profile_id,)).fetchone()
            else:
                row = db.execute(
                    "SELECT * FROM profiles WHERE is_active = 1 ORDER BY updated_at DESC LIMIT 1"
                ).fetchone()
        if not row:
            return None
        secret = self.secrets.get_secret(row["id"], row["key_backend"])
        if not secret:
            return None
        return {
            "id": row["id"],
            "provider": row["provider"],
            "base_url": row["base_url"],
            "model": row["model"],
            "timeout_s": float(row["timeout_s"]),
            "max_tokens": int(row["max_tokens"]),
            "api_key": secret,
        }

    def create_profile(
        self,
        *,
        provider: str,
        base_url: str,
        api_key: str,
        model: str,
        timeout_s: float = 60.0,
        max_tokens: int = 2048,
        set_active: bool = True,
    ) -> dict[str, Any]:
        provider = (provider or "").strip()
        model = (model or "").strip()
        api_key = (api_key or "").strip()
        if not provider:
            raise ValueError("请填写服务提供商名称。")
        if not model:
            raise ValueError("请填写模型名称（Model Name）。")
        if not api_key:
            raise ValueError("请填写 API Key。")
        clean_url = validate_base_url(base_url)
        timeout_s = max(5.0, min(300.0, float(timeout_s)))
        max_tokens = max(128, min(16384, int(max_tokens)))

        pid = uuid4().hex[:12]
        backend = self.secrets.set_secret(pid, api_key)
        hint = mask_api_key(api_key)
        stamp = now()
        with closing(self._connect()) as db, db:
            existing_count = db.execute("SELECT COUNT(*) FROM profiles").fetchone()[0]
            active_flag = 1 if (set_active or existing_count == 0) else 0
            if active_flag:
                db.execute("UPDATE profiles SET is_active = 0")
            db.execute(
                """
                INSERT INTO profiles (
                    id, provider, base_url, model, timeout_s, max_tokens,
                    key_hint, key_backend, is_active, last_test_status,
                    last_test_message, last_tested_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'untested', NULL, NULL, ?, ?)
                """,
                (
                    pid,
                    provider,
                    clean_url,
                    model,
                    timeout_s,
                    max_tokens,
                    hint,
                    backend,
                    active_flag,
                    stamp,
                    stamp,
                ),
            )
            row = db.execute("SELECT * FROM profiles WHERE id = ?", (pid,)).fetchone()
        return self._public_profile(row)

    def update_profile(
        self,
        profile_id: str,
        *,
        provider: str | None = None,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        timeout_s: float | None = None,
        max_tokens: int | None = None,
        set_active: bool | None = None,
    ) -> dict[str, Any]:
        with closing(self._connect()) as db:
            row = db.execute("SELECT * FROM profiles WHERE id = ?", (profile_id,)).fetchone()
        if not row:
            raise KeyError("未找到指定的模型配置。")

        new_provider = (provider if provider is not None else row["provider"]).strip()
        new_model = (model if model is not None else row["model"]).strip()
        if not new_provider or not new_model:
            raise ValueError("服务提供商名称与模型名称均不能为空。")
        new_url = validate_base_url(base_url if base_url is not None else row["base_url"])
        new_timeout = max(5.0, min(300.0, float(timeout_s if timeout_s is not None else row["timeout_s"])))
        new_max_tokens = max(128, min(16384, int(max_tokens if max_tokens is not None else row["max_tokens"])))

        new_hint = row["key_hint"]
        new_backend = row["key_backend"]
        key_changed = False
        if api_key is not None and api_key.strip():
            new_backend = self.secrets.set_secret(profile_id, api_key.strip())
            new_hint = mask_api_key(api_key.strip())
            key_changed = True

        config_changed = (
            key_changed
            or new_url != row["base_url"]
            or new_model != row["model"]
        )
        test_status = "untested" if config_changed else row["last_test_status"]
        test_message = None if config_changed else row["last_test_message"]
        tested_at = None if config_changed else row["last_tested_at"]
        stamp = now()

        with closing(self._connect()) as db, db:
            if set_active is True:
                db.execute("UPDATE profiles SET is_active = 0")
            active_val = 1 if set_active is True else (0 if set_active is False else row["is_active"])
            db.execute(
                """
                UPDATE profiles
                SET provider=?, base_url=?, model=?, timeout_s=?, max_tokens=?,
                    key_hint=?, key_backend=?, is_active=?,
                    last_test_status=?, last_test_message=?, last_tested_at=?, updated_at=?
                WHERE id=?
                """,
                (
                    new_provider,
                    new_url,
                    new_model,
                    new_timeout,
                    new_max_tokens,
                    new_hint,
                    new_backend,
                    active_val,
                    test_status,
                    test_message,
                    tested_at,
                    stamp,
                    profile_id,
                ),
            )
            updated = db.execute("SELECT * FROM profiles WHERE id = ?", (profile_id,)).fetchone()
        return self._public_profile(updated)

    def activate_profile(self, profile_id: str) -> dict[str, Any]:
        with closing(self._connect()) as db, db:
            row = db.execute("SELECT * FROM profiles WHERE id = ?", (profile_id,)).fetchone()
            if not row:
                raise KeyError("未找到指定的模型配置。")
            db.execute("UPDATE profiles SET is_active = 0")
            db.execute(
                "UPDATE profiles SET is_active = 1, updated_at = ? WHERE id = ?",
                (now(), profile_id),
            )
            updated = db.execute("SELECT * FROM profiles WHERE id = ?", (profile_id,)).fetchone()
        return self._public_profile(updated)

    def delete_profile(self, profile_id: str) -> None:
        with closing(self._connect()) as db, db:
            row = db.execute("SELECT * FROM profiles WHERE id = ?", (profile_id,)).fetchone()
            if not row:
                raise KeyError("未找到指定的模型配置。")
            was_active = bool(row["is_active"])
            db.execute("DELETE FROM profiles WHERE id = ?", (profile_id,))
            if was_active:
                nxt = db.execute(
                    "SELECT id FROM profiles ORDER BY updated_at DESC LIMIT 1"
                ).fetchone()
                if nxt:
                    db.execute("UPDATE profiles SET is_active = 1 WHERE id = ?", (nxt["id"],))
        self.secrets.delete_secret(profile_id)

    def record_usage(
        self,
        *,
        profile_id: str | None,
        provider: str,
        model: str,
        purpose: str,
        latency_ms: int,
        status: str,
        scene_id: str | None = None,
        call_count: int = 1,
        prompt_tokens: int | None = None,
        completion_tokens: int | None = None,
        total_tokens: int | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> None:
        with closing(self._connect()) as db, db:
            db.execute(
                """
                INSERT INTO usage_log (
                    created_at, profile_id, provider, model, purpose, scene_id,
                    call_count, prompt_tokens, completion_tokens, total_tokens,
                    latency_ms, status, error_code, error_message
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    now(),
                    profile_id,
                    provider,
                    model,
                    purpose,
                    scene_id,
                    max(1, int(call_count)),
                    int(prompt_tokens) if isinstance(prompt_tokens, int) else None,
                    int(completion_tokens) if isinstance(completion_tokens, int) else None,
                    int(total_tokens) if isinstance(total_tokens, int) else None,
                    max(0, int(latency_ms)),
                    status,
                    error_code,
                    error_message[:320] if error_message else None,
                ),
            )

    def usage_summary(self, limit: int = 40) -> dict[str, Any]:
        with closing(self._connect()) as db:
            agg = db.execute(
                """
                SELECT
                    COALESCE(SUM(call_count), 0) AS total_calls,
                    COALESCE(SUM(CASE WHEN status='success' THEN call_count ELSE 0 END), 0) AS success_calls,
                    COALESCE(SUM(CASE WHEN status!='success' THEN call_count ELSE 0 END), 0) AS failed_calls,
                    COALESCE(SUM(COALESCE(prompt_tokens, 0)), 0) AS prompt_tokens,
                    COALESCE(SUM(COALESCE(completion_tokens, 0)), 0) AS completion_tokens,
                    COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS total_tokens
                FROM usage_log
                """
            ).fetchone()
            rows = db.execute(
                "SELECT * FROM usage_log ORDER BY id DESC LIMIT ?",
                (max(1, min(200, int(limit))),),
            ).fetchall()
        return {
            "totals": {
                "total_calls": int(agg["total_calls"]),
                "success_calls": int(agg["success_calls"]),
                "failed_calls": int(agg["failed_calls"]),
                "prompt_tokens": int(agg["prompt_tokens"]),
                "completion_tokens": int(agg["completion_tokens"]),
                "total_tokens": int(agg["total_tokens"]),
            },
            "records": [dict(r) for r in rows],
        }

    def test_connection(
        self,
        *,
        profile_id: str | None = None,
        provider: str | None = None,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        timeout_s: float = 20.0,
    ) -> dict[str, Any]:
        """Run a genuine minimal completion against the user's OpenAI-compatible API."""
        resolved_profile_id = profile_id
        if profile_id and not (api_key and api_key.strip()):
            creds = self.resolve_runtime_credentials(profile_id)
            if not creds:
                raise KeyError("未找到该模型配置的保存密钥，请重新输入 API Key。")
            use_provider = (provider or creds["provider"]).strip()
            use_base = validate_base_url(base_url or creds["base_url"])
            use_model = (model or creds["model"]).strip()
            use_key = creds["api_key"]
            use_timeout = max(5.0, min(60.0, float(timeout_s or creds["timeout_s"])))
        else:
            use_provider = (provider or "自定义服务商").strip()
            use_base = validate_base_url(base_url or "")
            use_model = (model or "").strip()
            use_key = (api_key or "").strip()
            if not use_key:
                raise ValueError("请先填写 API Key 再测试连接。")
            if not use_model:
                raise ValueError("请先填写 Model Name 再测试连接。")
            use_timeout = max(5.0, min(60.0, float(timeout_s or 20.0)))

        started = time.perf_counter()
        try:
            with OpenAI(
                api_key=use_key,
                base_url=use_base,
                timeout=use_timeout,
                max_retries=0,
            ) as client:
                response = client.chat.completions.create(
                    model=use_model,
                    temperature=0,
                    max_tokens=16,
                    messages=[
                        {"role": "system", "content": "Reply with OK."},
                        {"role": "user", "content": "ping"},
                    ],
                )
            latency_ms = int((time.perf_counter() - started) * 1000)
            usage = getattr(response, "usage", None)
            p_tok = getattr(usage, "prompt_tokens", None) if usage else None
            c_tok = getattr(usage, "completion_tokens", None) if usage else None
            t_tok = getattr(usage, "total_tokens", None) if usage else None
            reply = ""
            if getattr(response, "choices", None):
                reply = (response.choices[0].message.content or "").strip()[:80]
            self.record_usage(
                profile_id=resolved_profile_id,
                provider=use_provider,
                model=use_model,
                purpose="connection_test",
                latency_ms=latency_ms,
                status="success",
                prompt_tokens=p_tok,
                completion_tokens=c_tok,
                total_tokens=t_tok,
            )
            msg = f"连接成功（{latency_ms} ms）"
            if resolved_profile_id:
                self._save_test_status(resolved_profile_id, "connected", msg)
            return {
                "ok": True,
                "status": "connected",
                "provider": use_provider,
                "model": use_model,
                "latency_ms": latency_ms,
                "prompt_tokens": p_tok,
                "completion_tokens": c_tok,
                "total_tokens": t_tok,
                "reply_preview": reply,
                "message": msg,
            }
        except Exception as exc:
            latency_ms = int((time.perf_counter() - started) * 1000)
            code, message = classify_openai_error(exc, use_key)
            self.record_usage(
                profile_id=resolved_profile_id,
                provider=use_provider,
                model=use_model,
                purpose="connection_test",
                latency_ms=latency_ms,
                status="failed",
                error_code=code,
                error_message=message,
            )
            if resolved_profile_id:
                self._save_test_status(resolved_profile_id, "failed", message)
            return {
                "ok": False,
                "status": "failed",
                "provider": use_provider,
                "model": use_model,
                "latency_ms": latency_ms,
                "error_code": code,
                "message": message,
            }

    def _save_test_status(self, profile_id: str, status: str, message: str) -> None:
        with closing(self._connect()) as db, db:
            db.execute(
                "UPDATE profiles SET last_test_status=?, last_test_message=?, last_tested_at=? WHERE id=?",
                (status, message[:300], now(), profile_id),
            )

    def get_system_settings(self) -> dict[str, Any]:
        result = dict(DEFAULT_SYSTEM_SETTINGS)
        with closing(self._connect()) as db:
            for key, raw in db.execute("SELECT key, value FROM system_settings"):
                if key in result:
                    try:
                        result[key] = json.loads(raw)
                    except ValueError:
                        pass
        return result

    def update_system_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        current = self.get_system_settings()
        for key, val in updates.items():
            if key not in DEFAULT_SYSTEM_SETTINGS:
                continue
            if key == "max_agent_steps":
                current[key] = max(2, min(12, int(val)))
            elif key in (
                "default_ego_length_m",
                "default_ego_width_m",
                "default_ego_rear_axle_offset_m",
            ):
                if val is None or val == "":
                    current[key] = None
                else:
                    num = float(val)
                    if key == "default_ego_rear_axle_offset_m":
                        if not -3.0 <= num <= 5.0:
                            raise ValueError("后轴偏置应在 -3.0 至 5.0 米之间。")
                    elif not 0.5 <= num <= 25.0:
                        raise ValueError("车身长宽应在 0.5 至 25.0 米之间。")
                    current[key] = round(num, 4)
            else:
                num = float(val)
                if num <= 0 or num > 100:
                    raise ValueError(f"诊断参数 {key} 必须为正数。")
                current[key] = round(num, 4)
        with closing(self._connect()) as db, db:
            for key, val in current.items():
                db.execute(
                    "INSERT OR REPLACE INTO system_settings(key, value) VALUES (?, ?)",
                    (key, json.dumps(val)),
                )
        return current

    def status_snapshot(self, *, data_paths: dict[str, str] | None = None) -> dict[str, Any]:
        profiles = self.list_profiles()
        active = next((p for p in profiles if p["is_active"]), None)
        if not active:
            status = "unconfigured"
            status_label = "未配置模型"
        elif active["last_test_status"] == "connected":
            status = "connected"
            status_label = "连接成功"
        elif active["last_test_status"] == "failed":
            status = "failed"
            status_label = "连接失败"
        else:
            status = "configured"
            status_label = "模型已配置"
        return {
            "status": status,
            "status_label": status_label,
            "model_enabled": active is not None,
            "active_profile": active,
            "profiles": profiles,
            "credential_backend": "macos_keychain" if self.secrets.prefer_keychain else "protected_local_file",
            "usage": self.usage_summary(limit=30),
            "system_settings": self.get_system_settings(),
            "data_paths": data_paths or {},
            "software_version": "V1.0",
        }
