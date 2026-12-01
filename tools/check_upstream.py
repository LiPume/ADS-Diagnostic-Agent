"""Run Autodrive's unmodified regressions against the assembled product assets."""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UP = Path(os.getenv("AUTODRIVE_ROOT", ROOT / "upstream"))
FRONT = ROOT / ".local/frontend"


def backend():
    work = ROOT / ".local/upstream-regression"
    for name in ("harness", "backend", "scripts", "tests"):
        shutil.copytree(UP / name, work / name, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("__pycache__", "*.egg-info", ".env", ".env.*", ".venv"))
    (work / "frontend").mkdir(exist_ok=True)
    public = work / "frontend/public"
    if not public.exists():
        public.symlink_to(FRONT / "public", target_is_directory=True)
    env = dict(os.environ, OPENAI_API_KEY="", RUN_MODEL_SMOKE="0", PYTHONPATH=str(work / "harness/src"))
    subprocess.run([sys.executable,"-m","pytest","-q","-p","no:cacheprovider","harness/tests","tests"],cwd=work,env=env,check=True)


def browser():
    config = FRONT / "product.e2e.config.ts"
    config.write_text('''import {defineConfig} from "@playwright/test";
export default defineConfig({
  testDir:"./e2e",outputDir:"../verification/e2e",workers:1,retries:0,timeout:100000,
  expect:{timeout:12000},use:{baseURL:"http://127.0.0.1:5173",channel:"chrome",viewport:{width:1440,height:900}},
});
''')
    subprocess.run([str(FRONT / "node_modules/.bin/playwright"),"test","-c",config.name,
                    "cockpit.spec.ts","diagnosis-report.spec.ts"],cwd=FRONT,check=True)


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite",choices=["backend","browser"])
    (backend if parser.parse_args().suite == "backend" else browser)()
