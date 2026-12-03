"""Run as root after library acceptance, with DriveGuard stopped. Default is read-only."""
import argparse
import hashlib
import json
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path

IMPORT = "import-a0798dc3de65da6811c6c96a9ffab4fe62b822ee3e44013093fc81147f8a3292"
BASE = Path("/var/lib/driveguard")
FILES = {
    "apollo/demo-offset.sqlite": "f9cb6ec4ff87c33be9b6bccef61fb2500386ef4bc3a56f32de55bd422ad5f2cd",
    "apollo/demo-straight.sqlite": "c805e27c531886bd6e2f629ee9aed951feb2305cd19bd2d92154642bc03b1d44",
    f"apollo/{IMPORT}.sqlite": "baeb16021bf50297e50cd036d1f94b674f9c6e80b6f703dc75502bc9b729ad1e",
    f"state/imports/{IMPORT}/导入验收-自制直道样本.record": IMPORT[7:],
    "apollo/env_v1/demo-offset-62258273bd3b9cd5.json": "d0de839c30e3dab00d23e143e0e07895abc1249cc84e36697936aa6629d7c7d7",
    "apollo/env_v1/demo-straight-9d7f57e9aca3833f.json": "6ae5adaac68fed1dbf62a809c84f5ad277611232732f05b8b6e15323634f5bd1",
    f"apollo/env_v1/{IMPORT}-7b64d1ddc3daa6d5.json": "dc09022aa2e274c20b83b133b07f9d4943714cc111972d51da2636ec9f116d31",
}
REPORTS = [
    ("ff5dc70d356f49998cf1a8afa46e2cd3", "demo-straight"),
    ("9ab2dab9be984d75a84b25d53c97cfcd", "demo-offset"),
    ("af1eff8162104fa7af1d44956d7f4b52", "demo-offset"),
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    for rel, expected in FILES.items():
        p = BASE / rel
        if p.resolve() != p or hashlib.sha256(p.read_bytes()).hexdigest() != expected:
            raise SystemExit("Asset changed: " + rel)
    uri = (BASE / "state/reports.sqlite3").as_uri()
    with sqlite3.connect(uri + ("?mode=rw" if args.apply else "?mode=ro"), uri=True) as db:
        for key in REPORTS:
            if not db.execute("select 1 from report where id=? and scene=?", key).fetchone():
                raise SystemExit("Expected report missing")
        if not args.apply:
            print("Verified 7 files and 3 reports; no changes")
            return
        active = Path("/srv/driveguard/libraries/current/manifest.json")
        if not json.loads(active.read_text())["scenes"]:
            raise SystemExit("An installed, accepted replacement library is required")
        if subprocess.check_output(["systemctl","show","driveguard","-p","ActiveState","--value"],text=True).strip() != "inactive":
            raise SystemExit("Stop only driveguard before cleanup")
        backup = Path(tempfile.mkdtemp(prefix="retired-fixtures.", dir="/srv/driveguard"))
        print("Recovery directory:", backup, flush=True)
        with sqlite3.connect(backup / "reports.sqlite3") as copy:
            db.backup(copy)
        for rel in FILES:
            dest = backup / rel
            dest.parent.mkdir(exist_ok=True, parents=True)
            shutil.copy2(BASE / rel, dest)
            shutil.chown(dest, user="driveguard", group="driveguard")
        try:
            for rel in FILES:
                (BASE / rel).unlink()
            db.executemany("delete from report where id=? and scene=?", REPORTS)
            db.commit()
        except BaseException:
            db.rollback()
            for rel in FILES:
                if not (BASE / rel).exists():
                    shutil.copy2(backup / rel, BASE / rel)
                    shutil.chown(BASE / rel, user="driveguard", group="driveguard")
            raise


if __name__ == "__main__":
    main()
