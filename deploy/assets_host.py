"""Verify and switch immutable DriveGuard case libraries. Runs with the Linux system Python."""
from __future__ import annotations

import argparse
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import urllib.request

LIBRARIES = Path("/srv/driveguard/libraries")


def sha256(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024*1024), b""):
            h.update(block)
    return h.hexdigest()


def save(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def verify(root):
    manifest = root / "manifest.json"
    if manifest.is_symlink():
        raise ValueError("Unexpected manifest symlink")
    data = json.loads(manifest.read_text())
    if data["format"] != 1:
        raise ValueError("Unknown case library format")
    allowed = data["files"]
    observed = set()
    for file in root.rglob("*"):
        if file.is_symlink():
            raise ValueError(f"Unexpected symlink: {file}")
        if file.is_dir() or file == manifest:
            continue
        rel = file.relative_to(root).as_posix()
        if not file.is_file() or rel not in allowed or Path(rel).parts[0] not in {"apollo", "research", "public"}:
            raise ValueError(f"Unexpected library file: {rel}")
        row = allowed[rel]
        if file.stat().st_size != row["bytes"] or sha256(file) != row["sha256"]:
            raise ValueError(f"Size/SHA-256 mismatch: {rel}")
        observed.add(rel)
    missing = set(allowed) - observed
    if missing:
        raise ValueError(f"Missing library files: {sorted(missing)[:8]}")
    return data


def selected(base, name):
    link = base / name
    if not link.is_symlink():
        return None
    path = link.resolve(strict=True)
    if path.parent != (base / "releases").resolve():
        raise ValueError(f"Invalid {name} library pointer")
    return path


def point(base, name, target):
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        link = Path(tmp) / "pointer"
        link.symlink_to(target.relative_to(base))
        # The relative target is interpreted from base after the atomic rename.
        os.replace(link, base / name)


def ids(data):
    return {s["id"] for s in data["scenes"]}


def removed_exactly(previous, target, removals):
    actual = (ids(previous) if previous else set()) - ids(target)
    if actual != set(removals):
        raise ValueError(f"Explicit --remove must match retired scene IDs: {sorted(actual)}")


def permissions(release):
    group = grp.getgrnam("driveguard").gr_gid
    # Caddy reads public only. Records, SQLite, history and manifest remain group-readable.
    release.chmod(0o751)
    for path in release.rglob("*"):
        public = path.relative_to(release).parts[0] == "public"
        if not public:
            os.chown(path, -1, group)
        path.chmod((0o755 if public else 0o750) if path.is_dir() else (0o644 if public else 0o640))


def health(expected, retired):
    env = Path("/etc/driveguard/server.env").read_text().splitlines()
    origin = next(line.split("=",1)[1] for line in env if line.startswith("ADS_PUBLIC_ORIGIN="))
    req = urllib.request.Request("http://127.0.0.1:18766/api/v1/scenes", headers={
        "Host": origin.removeprefix("https://"), "X-DriveGuard-User": "demo"})
    last = None
    for _ in range(20):
        try:
            with urllib.request.urlopen(req, timeout=10) as response:
                catalog = json.load(response)["scenes"]
            found = {s["id"] for s in catalog}
            missing, stale = ids(expected) - found, found & retired
            if missing or stale:
                raise ValueError(f"Service catalog mismatch: missing={sorted(missing)}, retired={sorted(stale)}")
            return
        except (OSError, ValueError, KeyError) as exc:
            last = exc
            time.sleep(1)
    raise RuntimeError("DriveGuard did not expose the intended library") from last


def activate(base, target, previous):
    expected = verify(target)
    subprocess.run(["systemctl", "stop", "driveguard"], check=True)
    try:
        point(base, "current", target)
        subprocess.run(["systemctl", "start", "driveguard"], check=True)
        previous_ids = ids(json.loads((previous/"manifest.json").read_text())) if previous else set()
        health(expected, previous_ids - ids(expected))
    except BaseException:
        if previous:
            point(base, "current", previous)
        else:
            (base / "current").unlink(missing_ok=True)
        subprocess.run(["systemctl", "restart", "driveguard"], check=True)
        raise
    if previous and previous != target:
        point(base, "previous", previous)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["list", "verify", "begin", "finish", "activate", "rollback"])
    parser.add_argument("revision", nargs="?")
    parser.add_argument("--remove", action="append", default=[])
    args = parser.parse_args()
    base = LIBRARIES
    if args.action == "list" and not base.exists():
        print("[]")
        return
    base.mkdir(mode=0o755, exist_ok=True)
    with (base / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = selected(base, "current")
        if args.action == "list":
            print(json.dumps(sorted(ids(json.loads((current/"manifest.json").read_text()))) if current else []))
            return
        if args.action == "verify":
            if not current:
                raise ValueError("No active library")
            if sha256(current / "manifest.json") != current.name.split("-")[0]:
                raise ValueError("Active manifest has changed")
            print(f"Verified {len(verify(current)['scenes'])} active scenes")
            return
        if args.action == "rollback":
            previous = selected(base, "previous")
            if not previous:
                raise ValueError("No previous library")
            activate(base, previous, current)
            return
        if not args.revision or not re.fullmatch(r"[0-9a-f]{64}", args.revision):
            raise ValueError("Expected SHA-256 of manifest")
        (base / "incoming").mkdir(mode=0o700, exist_ok=True)
        (base / "releases").mkdir(mode=0o755, exist_ok=True)
        incoming = base / "incoming" / args.revision
        if args.action == "begin":
            incoming.mkdir(mode=0o700, exist_ok=True)
            print(str(current or ""))
            return
        if args.action == "finish":
            if sha256(incoming/"manifest.json") != args.revision:
                raise ValueError("Wrong manifest identifier")
            data = verify(incoming)
            removed_exactly(json.loads((current/"manifest.json").read_text()) if current else None, data, args.remove)
            permissions(incoming)
            # Unique release even when repairing the same content-addressed manifest.
            target = base / "releases" / (args.revision + "-" + str(time.time_ns()))
            incoming.rename(target)
            print(target.name)
            return
        releases = sorted((base / "releases").glob(args.revision + "-*"))
        if not releases:
            raise ValueError("Library was not staged")
        target = releases[-1]
        if sha256(target / "manifest.json") != args.revision:
            raise ValueError("Staged manifest has changed")
        removed_exactly(json.loads((current/"manifest.json").read_text()) if current else None,
                        json.loads((target/"manifest.json").read_text()), args.remove)
        activate(base, target, current)


if __name__ == "__main__":
    main()
