"""Assemble and run the two local services. Ctrl-C reaps only these children."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / ".local"
FRONT = LOCAL / "frontend"
REV = "50de09110f7636a1756923258289ee93bf5d4383"
UP = Path(os.environ.get("AUTODRIVE_ROOT", ROOT / "upstream")).expanduser().resolve()
PY = ROOT / ".venv/bin/python"


def run(args, cwd=ROOT, **kwargs):
    subprocess.run([str(a) for a in args], cwd=cwd, check=True, **kwargs)


def checked_revision():
    if not UP.exists():
        if UP != ROOT / "upstream":
            raise SystemExit("AUTODRIVE_ROOT 目录不存在。")
        run(["git", "clone", "--no-checkout", "--filter=blob:none", "https://github.com/Melon1234123/Autodrive.git", UP])
        run(["git", "checkout", "--detach", REV], cwd=UP)
    head = subprocess.check_output(["git", "-C", str(UP), "rev-parse", "HEAD"], text=True).strip()
    if head != REV:
        raise SystemExit(f"Autodrive 版本不符。请提供提交 {REV} 的独立副本。")


def install_once(lock, marker, command, cwd, **kwargs):
    digest = hashlib.sha256(lock.read_bytes()).hexdigest()
    if not marker.is_file() or marker.read_text() != digest:
        run(command, cwd, **kwargs)
        marker.write_text(digest)


def main():
    if sys.argv[1:] not in ([], ["--prepare"]):
        raise SystemExit("用法：./start.sh [--prepare]")
    LOCAL.mkdir(exist_ok=True)
    checked_revision()
    if not shutil.which("npm"):
        raise SystemExit("安装 Node.js 22.13+ 和 npm 后重试。")
    if not PY.exists():
        if shutil.which("uv"):
            run(["uv", "--cache-dir", LOCAL / "uv-cache", "venv", "--python", "3.12", ROOT / ".venv"])
        else:
            python = shutil.which("python3.12")
            if not python:
                raise SystemExit("请先安装 Python 3.12 或 uv。")
            run([python, "-m", "venv", ROOT / ".venv"])
    if shutil.which("uv"):
        installer = ["uv", "pip", "install", "--cache-dir", LOCAL / "uv-cache", "--python", PY]
    else:
        installer = [PY, "-m", "pip", "install"]
    install_once(ROOT / "requirements.lock", ROOT / ".venv/.product-deps", installer + ["-r", ROOT / "requirements.lock"], ROOT)
    run([PY, ROOT / "web/prepare.py", "--upstream", UP])
    assets = os.environ.get("NUSCENES_PUBLIC")
    if assets:
        run([PY, ROOT / "tools/nuscenes_assets.py", Path(assets).expanduser()])
    elif not (FRONT / "public/sample.mp4").is_file():
        print("尚未装入 nuScenes 媒体。可设置 NUSCENES_PUBLIC 指向已转换的 frontend/public。", flush=True)
    env = dict(os.environ, AUTODRIVE_ROOT=str(UP), PYTHONPATH=str(UP / "harness/src"),
               AUTODRIVE_PUBLIC_ROOT=str(FRONT / "public"), PYTHONNOUSERSITE="1")
    front_env = {k: os.environ[k] for k in ["PATH", "HOME", "TMPDIR", "LANG"] if k in os.environ}
    front_env.update(VITE_API_URL="http://127.0.0.1:8080", VITE_WS_URL="ws://127.0.0.1:8080/ws")
    install_once(FRONT / "package-lock.json", FRONT / "node_modules/.product-deps",
                 ["npm", "ci", "--no-audit", "--no-fund"], FRONT, env=front_env)
    research = Path(os.environ.get("ADS_RESEARCH_ROOT", ROOT.parent)).expanduser().resolve()
    env["ADS_RESEARCH_ROOT"] = str(research)
    if (research / "experiments/hint_reproduction/canonical_inputs.json").is_file():
        run([PY, ROOT / "apollo_store.py", "build-all"], env=env)
    if sys.argv[1:] == ["--prepare"]:
        return
    processes = []
    def stop(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, stop)
    try:
        processes.append(subprocess.Popen([str(PY), "-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "8080"], cwd=ROOT, env=env))
        processes.append(subprocess.Popen([str(FRONT / "node_modules/.bin/vite"), "--host", "127.0.0.1", "--port", "5173", "--strictPort"], cwd=FRONT, env=front_env))
        print("访问 http://127.0.0.1:5173/ （统一驾驶舱直达 http://127.0.0.1:5173/?cockpit=1） | Ctrl-C 结束本次服务", flush=True)
        while all(p.poll() is None for p in processes):
            time.sleep(.3)
        raise SystemExit(next((p.returncode for p in processes if p.returncode), 0))
    except KeyboardInterrupt:
        pass
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
        for process in processes:
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    main()
