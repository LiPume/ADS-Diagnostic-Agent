"""Single-flight public uploads and a disposable, resource-limited Record indexer."""
import json
import os
from pathlib import Path
import resource
import shutil
import subprocess
import sys
import tempfile
import threading
import time

from fastapi import HTTPException

MIB = 1024 * 1024
FILE_LIMIT = 8 * MIB
INDEX_LIMIT = 32 * MIB
MAX_FILES = 8
UPLOAD_QUOTA = 256 * MIB
gate = threading.Lock()


def admit(raw, cache):
    if not gate.acquire(blocking=False):
        raise HTTPException(429, "已有日志正在上传或解析，请稍后再试。")
    try:
        used = sum(p.stat().st_size for directory in (raw, cache)
                   for p in directory.rglob("*") if p.is_file())
        if (sum(1 for p in raw.glob("import-*") if p.is_dir()) >= MAX_FILES
                or used + FILE_LIMIT + INDEX_LIMIT > UPLOAD_QUOTA):
            raise HTTPException(507, "共享演示存储已满，请联系管理员清理后重试。")
        if shutil.disk_usage(cache).free < 2 * 1024**3:
            raise HTTPException(507, "服务器可用空间不足，已暂停导入。")
    except BaseException:
        gate.release()
        raise


def build(record, scene, cache, cancelled):
    final = cache / (scene + ".sqlite")
    if final.exists():
        return {"reused": True}
    # Each parse has a private staging directory; publish only a complete index.
    with tempfile.TemporaryDirectory(prefix=".cloud-parse-", dir=cache) as temp:
        args = [sys.executable, "-m", "server.cloud_import", str(record), scene, temp]
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
            deadline = time.monotonic() + 45
            try:
                while child.poll() is None:
                    if cancelled():
                        raise InterruptedError("用户取消导入")
                    if time.monotonic() >= deadline:
                        raise ValueError("解析超过演示环境 45 秒上限。")
                    time.sleep(.1)
                if child.returncode:
                    raise ValueError("日志格式不支持或超出小文件解析资源上限。")
                metrics = json.loads(child.stdout.read(1024))
                os.replace(Path(temp) / (scene + ".sqlite"), final)
                return metrics
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()


def prune_staging(raw, cache):
    # At single-worker startup no active upload can own these internal temp directories.
    for directory, prefix in ((raw, ".upload-"), (cache, ".cloud-parse-")):
        for p in directory.iterdir():
            if p.name.startswith(prefix) and p.is_dir() and not p.is_symlink():
                shutil.rmtree(p)


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_AS, (256 * MIB, 256 * MIB))
    resource.setrlimit(resource.RLIMIT_FSIZE, (INDEX_LIMIT, INDEX_LIMIT))
    resource.setrlimit(resource.RLIMIT_CPU, (30, 32))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    from apollo_store import ApolloStore
    record_name, scene_id, staging = sys.argv[1:]
    started = time.monotonic()
    ApolloStore(cache_dir=staging, research_root=staging).build(Path(record_name), scene_id)
    print(json.dumps({"parse_ms": round(1000*(time.monotonic()-started)),
                      "peak_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}))
