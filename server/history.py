"""Persistent product reports and a read-only projection of frozen HINT runs."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class Reports:
    def __init__(self, directory: Path):
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / "reports.sqlite3"
        with closing(self.connect()) as db, db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS report (id TEXT PRIMARY KEY, scene TEXT NOT NULL, created TEXT NOT NULL, mode TEXT NOT NULL, conclusion TEXT, payload TEXT NOT NULL)"
            )
            db.execute("CREATE INDEX IF NOT EXISTS by_scene ON report(scene,created DESC)")

    def connect(self):
        return sqlite3.connect(self.path, timeout=10)

    def save(self, report: dict):
        payload = json.dumps(report, ensure_ascii=False, allow_nan=False)
        with closing(self.connect()) as db, db:
            db.execute(
                "INSERT INTO report VALUES (?, ?, ?, ?, ?, ?)",
                (
                    report["id"],
                    report["scene_id"],
                    report["created_at"],
                    report["mode"],
                    report["conclusion"],
                    payload,
                ),
            )

    def list(self, scene: str) -> list[dict]:
        with closing(self.connect()) as db:
            rows = db.execute(
                "SELECT id,created,mode,conclusion FROM report WHERE scene=? ORDER BY created DESC,id DESC",
                (scene,),
            )
            return [
                dict(id=id_, created_at=created, mode=mode, conclusion=conclusion, origin="live")
                for id_, created, mode, conclusion in rows
            ]

    def get(self, report_id: str) -> dict | None:
        with closing(self.connect()) as db:
            row = db.execute("SELECT payload FROM report WHERE id=?", (report_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def summary_by_scene(self) -> dict[str, dict]:
        with closing(self.connect()) as db:
            rows = db.execute(
                """
                SELECT scene, COUNT(*) AS cnt, MAX(created) AS latest_at
                FROM report
                GROUP BY scene
                """
            ).fetchall()
            out = {}
            for scene, cnt, latest_at in rows:
                latest_row = db.execute(
                    "SELECT id, mode, conclusion FROM report WHERE scene=? ORDER BY created DESC, id DESC LIMIT 1",
                    (scene,),
                ).fetchone()
                out[scene] = {
                    "report_count": int(cnt),
                    "latest_at": latest_at,
                    "latest_id": latest_row[0] if latest_row else None,
                    "latest_mode": latest_row[1] if latest_row else None,
                    "latest_conclusion": latest_row[2] if latest_row else None,
                }
        return out


def historical(root: Path, scene: str) -> list[dict]:
    """Fetch the registered model output only. The evaluation labels are outside this path."""
    manifest = root / "experiments/hint_reproduction/baseline_runs.json"
    if not manifest.is_file():
        return []
    runs = json.loads(manifest.read_text())["runs"]
    if scene not in runs:
        return []
    item = runs[scene]
    archive = (root / item["result_path"]).resolve()
    if (
        not archive.is_relative_to((root / "reports/hint_reproduction").resolve())
        or not archive.is_file()
    ):
        return []
    stat = archive.stat()
    return _historical(
        archive, item["result_path"], item["result_sha256"], stat.st_size, stat.st_mtime_ns
    )


@lru_cache(maxsize=32)
def _historical(archive: Path, source: str, digest: str, size: int, mtime: int) -> list[dict]:
    raw = archive.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("历史诊断结果与冻结清单的 SHA-256 不一致。")
    result = json.loads(raw)
    state = result.get("author_state") or {}
    entry = state.get("localized_fault_entry") or {}
    chains = state.get("fault_chains") or []
    chain = chains[0] if len(chains) == 1 else {}
    selected = entry or chain
    chain_id = chain.get("chain_id")
    summary = selected.get("description")
    if chain_id == "best_effort_fallback_chain":
        summary = "历史模型报告标为证据不足，以下是保留的回退假设。" + (summary or "")
    return [
        dict(
            origin="historical",
            module=selected.get("module"),
            summary=summary,
            status=result.get("status"),
            verification_status=state.get("hypothesis_status"),
            chain_id=chain_id,
            source=source,
            sha256=digest,
        )
    ]

def projected_history(bundle: Path, scene: str, record_sha256: str) -> list[dict]:
    """Read only the public projection registered for this exact indexed Record."""
    if not bundle.is_file():
        return []
    row = json.loads(bundle.read_text(encoding="utf-8")).get(scene)
    if row is None:
        return []
    if row["record_sha256"] != record_sha256:
        raise ValueError("冻结历史与当前 Record 的 SHA-256 不一致。")
    return row["runs"]
