"""Build a version-specific license-declaration inventory without downloading packages."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import tomllib
from collections import Counter
from importlib import metadata
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

ROOT = Path(__file__).resolve().parents[1]
FIELDS = [
    "生态",
    "名称",
    "版本",
    "依赖层级",
    "用途或平台",
    "许可声明",
    "声明出处",
    "随包许可文件",
    "可核验指纹",
    "核查状态或待办",
]
PRODUCT_IMPORTS = {"anyio", "cyber-record", "fastapi", "openai", "pydantic", "shapely", "starlette"}
TEST_IMPORTS = {"pytest", "httpx", "protobuf"}


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def python_rows(upstream: Path):
    lock = ROOT / "requirements.lock"
    deps = [
        Requirement(s) for s in lock.read_text().splitlines() if s.strip() and not s.startswith("#")
    ]
    upstream_direct = {
        canonicalize_name(Requirement(s).name)
        for s in (upstream / "backend/requirements.txt").read_text().splitlines()
        if s.strip() and not s.startswith(("-", "#"))
    }
    harness_path = upstream / "harness/pyproject.toml"
    harness = tomllib.loads(harness_path.read_text())["project"]
    upstream_direct.update(canonicalize_name(Requirement(s).name) for s in harness["dependencies"])
    by_name = {canonicalize_name(r.name): metadata.distribution(r.name) for r in deps}
    # Both Python and platform markers matter when categorizing installed transitive dependencies.
    transitive = set()
    for dist in by_name.values():
        for spec in dist.requires or []:
            dep = Requirement(spec)
            if dep.marker is None or dep.marker.evaluate():
                transitive.add(canonicalize_name(dep.name))
    for req in deps:
        name = canonicalize_name(req.name)
        dist = by_name[name]
        if not req.specifier.contains(dist.version):
            raise ValueError(f"{name} 已安装版本 {dist.version} 与 {lock.name} 不一致")
        meta = dist.metadata
        files = list(dist.files or [])
        locator = next(f for f in files if str(f).endswith(".dist-info/METADATA"))
        texts = [
            str(f)
            for f in files
            if f.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE"))
        ]
        declaration = ""
        field = ""
        classifiers = [
            v.split(" :: ")[-1]
            for v in meta.get_all("Classifier", [])
            if v.startswith("License :: ")
        ]
        for candidate in ("License-Expression", "License"):
            if meta.get(candidate):
                field = candidate
                declaration = meta.get(candidate)
                break
        if not declaration or len(declaration) > 220 or "\n" in declaration:
            declaration = " / ".join(classifiers) or "详见随包许可文本"
            field = "Classifier / License 全文" if meta.get("License") else "Classifier"
        task = "已记录随包声明"
        if not classifiers and not meta.get("License") and not meta.get("License-Expression"):
            task = "待核查，缺少机器可读许可声明"
        if name == "numpy":
            task = "待按交付架构复核 wheel 附带的 OpenBLAS、LAPACK、GCC 运行库及对应许可和例外；详见 LICENSE.txt"
        if name == "shapely":
            task = "待按交付架构复核 wheel 附带 GEOS 的 LICENSE_GEOS 与再分发条件"
        if name in {"certifi", "tqdm"}:
            task = "待按实际分发和修改范围复核 MPL 条款"
        if name in PRODUCT_IMPORTS:
            level, use = "直接", "产品后端或索引分析"
        elif name in TEST_IMPORTS:
            level, use = "直接", "测试；部分同时由运行包依赖"
        elif name in upstream_direct:
            level, use = "直接", "Autodrive 后端与 harness"
        elif name in transitive:
            level, use = "间接", "由环境内分发包 Requires-Dist 引入"
        else:
            level, use = "环境锁定", "未在当前产品入口或已安装依赖的运行声明中找到直接引用"
        yield [
            "Python",
            name,
            dist.version,
            level,
            use,
            declaration,
            f"{locator} [{field}]",
            " | ".join(texts),
            "METADATA SHA-256 " + sha(Path(dist.locate_file(locator))),
            task,
        ]
    yield [
        "Python 本地源码",
        harness["name"],
        harness["version"],
        "直接",
        "原驾驶舱诊断引擎",
        harness.get("license", "未声明"),
        "upstream/harness/pyproject.toml [project]",
        "",
        "pyproject SHA-256 " + sha(harness_path),
        "待 Autodrive 开发方确认授权",
    ]


def npm_rows(upstream: Path, frontend: Path):
    lock_path = upstream / "frontend/package-lock.json"
    entries = json.loads(lock_path.read_text())["packages"]
    manifest = entries[""]
    for location, package in sorted(entries.items()):
        if not location:
            continue
        name = package.get("name") or location.split("node_modules/")[-1]
        version = package["version"]
        prod = name in manifest["dependencies"]
        dev = name in manifest["devDependencies"]
        level = "直接" if (prod or dev) and location == f"node_modules/{name}" else "间接"
        scope = "测试与构建" if package.get("dev") or dev else "运行或共同依赖"
        platforms = package.get("os", []) + package.get("cpu", [])
        if platforms:
            scope += "，" + "/".join(platforms)
        found = package.get("license", "")
        source = f"upstream/frontend/package-lock.json # packages/{location}/license"
        task = "已记录锁文件声明"
        paths = []
        local = frontend / location
        manifest_path = local / "package.json"
        if manifest_path.is_file():
            installed = json.loads(manifest_path.read_text())
            if installed["version"] != version:
                raise ValueError(f"{location} 已安装版本与锁文件不一致")
            paths = [
                f"{location}/{p.name}"
                for p in sorted(local.iterdir())
                if p.is_file()
                and p.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE"))
            ]
            actual = installed.get("license")
            if actual and actual != found:
                task = f"待核查，安装包声明与锁文件不同（安装包 {actual}）"
                source += f"；{location}/package.json"
        else:
            task = "锁文件声明；当前平台未安装该条目"
        if not found:
            task = "待核查，锁文件缺少许可声明"
        if "gsap.com/" in found:
            task = "待按 GSAP Standard No Charge License 核对允许用途、禁止用途及权利声明保留；https://gsap.com/community/standard-license/"
        elif found == "CC-BY-4.0":
            task = "待核对使用的包内容、署名与许可说明"
        yield [
            "npm",
            name,
            version,
            level,
            scope,
            found or "未声明",
            source,
            " | ".join(paths),
            package.get("integrity", ""),
            task,
        ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--upstream", type=Path, default=Path(os.getenv("AUTODRIVE_ROOT", ROOT / "upstream"))
    )
    parser.add_argument("--frontend", type=Path, default=ROOT / ".local/frontend")
    parser.add_argument("--output", type=Path, default=ROOT / "docs/dependency-licenses.tsv")
    args = parser.parse_args()
    rows = [*python_rows(args.upstream), *npm_rows(args.upstream, args.frontend)]
    with args.output.open("w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f, delimiter="\t", lineterminator="\n")
        writer.writerow(FIELDS)
        writer.writerows(rows)
    print(dict(Counter(row[0] for row in rows)))


if __name__ == "__main__":
    main()
