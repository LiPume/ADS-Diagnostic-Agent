# 基于智能体的自动驾驶故障诊断与可视化分析平台 V1.0

在同一套 React 驾驶舱里回放 nuScenes 道路场景，检查 Apollo 模拟驾驶记录中 Prediction、Planning、Control 三个模块的数据，以及它们实际使用的上游消息。默认在本机离线生成诊断报告。

## 启动

在本目录运行，保持终端打开。首次装配需要 Git、Node.js 22.13 或更高版本、npm，以及 uv 或 Python 3.12。本机验收使用 macOS arm64、Python 3.12 与 Node.js 26。首次下载依赖需要联网，后续使用已有环境和索引。按 Ctrl-C 可关闭该命令启动的两个服务。

```sh
./start.sh
```

[打开 Apollo 工作台](http://127.0.0.1:5173/?source=apollo&scene=scene03) · [打开 nuScenes 驾驶舱](http://127.0.0.1:5173/?source=nuscenes) · [本机接口文档](http://127.0.0.1:8080/docs)

Git 交付包含 V1.0 的完整整合层和锁定依赖。启动器检出 Autodrive 提交 `50de09110f7636a1756923258289ee93bf5d4383` 并在 `.local/frontend/` 装配驾驶舱。已有该版本时可设置 `AUTODRIVE_ROOT`。启动器将缺少资产的场景标记出来。全量验收使用本地案例缓存包或以下数据源。

## 在另一台获授权展机装入案例

在新克隆的软件根目录解压随本地交付提供的 `案例缓存-V1.0.zip`（包含隐藏的 `.local/`），然后运行 `./start.sh`。包包含十二个 Apollo 回放索引、十二条冻结历史结果摘要和十个 nuScenes 回放所引用的媒体。此包由团队按数据授权范围线下保管。重新生成命令为 `.venv/bin/python tools/case_pack.py`。

已有研究目录时，设置 `ADS_RESEARCH_ROOT` 指向含 `experiments/hint_reproduction/canonical_inputs.json` 的目录。目录紧邻本软件且为其上级时可省略。启动器自动构建或复用十二个库。也可以不准备案例包，从页面的「导入 Record」选择本地文件。对应关系、时间对齐、阈值和缺失字段见 [Apollo 案例库说明](docs/APOLLO.md)。

已有团队转换数据时，设置 `NUSCENES_PUBLIC` 指向包含场景视频、点云和遥测的 `frontend/public` 目录后启动。只有原始 nuScenes mini 时，在有授权的独立 Autodrive 工作副本按其 README 运行 `scripts/build_demo_assets.sh`，指定 `NUSCENES_DATAROOT`、`PYTHON_BIN` 并准备 ffmpeg，再设置 `NUSCENES_PUBLIC`。官网提供数据访问说明。[nuScenes](https://www.nuscenes.org/)

## 模型与报告

默认无需 Key。Apollo 窗口诊断使用本地测量规则；冻结 HINT 模型结果另行查询。使用 OpenAI 兼容服务时，在**后端启动进程**的环境中设置 `ADS_ENABLE_MODEL=1`、`OPENAI_API_KEY`、`OPENAI_BASE_URL` 和 `OPENAI_MODEL` 后重新启动。Apollo 页面需勾选「模型复核」。该选项会把窗口证据发送到所配置的服务，可能计费。nuScenes 在模型模式下也可以在原驾驶舱的实时分析及全场景报告中调用模型。模型未配置、超时或输出验证失败时，界面保留本地结果。测试记录区分模拟服务响应和实际付费调用。

- Apollo 的「诊断与报告」可选时窗和目标，启动或取消任务、查询历史，导出 JSON。点击证据返回回放。
- nuScenes 的「全域诊断」生成结构化报告；「报告档案」可打开已保存的报告或导出 JSON。
- 报告保存在 `.local/server/reports.sqlite3`，导入的文件位于 `.local/server/imports`；`ADS_STATE_DIR` 可指定独立状态目录。Apollo 缓存使用 `.local/apollo`，亦可设置 `ADS_CACHE_DIR`。不要把本地目录和模型环境文件提交到公共仓库。

## 安装验证与常见问题

```sh
./start.sh --prepare
ADS_TEST_INSTALLED=1 .venv/bin/python -m pytest -q tests server/tests
(cd .local/frontend && npm test -- --run && npm run build)
# 服务运行且22例数据齐备时，会新建22份离线验收报告
.venv/bin/python tools/acceptance.py --output .local/verification/acceptance.json
```

- 端口 5173、8080 需空闲。已有本软件在运行时直接打开页面；关闭原启动终端后即可重启。
- 首次安装出现包下载错误时检查 GitHub、npm 或 PyPI 网络连通性。换机时复制案例缓存，Python 和 Node 依赖在目标机重新安装。
- Apollo 视频、点云面板按适配能力隐藏。字段「缺失」表示记录无值、当前时刻没有足够新鲜的消息或无法建立严格匹配。新导入文件没有冻结 STL、历史模型结果或基准车身几何时，相应分析会留空。
- 本版本为 macOS / Linux 本地服务，索引使用 POSIX 文件锁。直接在 Windows 原生 Python 运行尚未验收。
- 生产静态前端生成于 `.local/frontend/dist`。一键脚本在本机回环地址启动 Vite 和 FastAPI，适用于项目演示与验收。

[软件操作说明](docs/操作说明.md) · [功能与项目验收](docs/项目验收.md) · [权属核查](docs/权属核查.md) · [申请表草稿](docs/申请表草稿.md) · [源文件版本清单](docs/source-manifest.tsv)

## 复验与生成材料

```sh
.venv/bin/python tools/check_upstream.py backend
# 先启动本机软件，再执行浏览器回归。需本机 Chrome
.venv/bin/python tools/check_upstream.py browser
.venv/bin/python tools/acceptance.py
node tools/capture.cjs
.venv/bin/python tools/registration.py
node tools/print.cjs
```

生成的带图说明书、普通交存的源程序样稿和截图保存在 private-delivery/。[实测结果与已知限制](docs/验证记录.md)
