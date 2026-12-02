# 复验命令与交付材料

以下命令均从软件根目录执行。整套案例验收需要 12 个 Apollo 案例、10 个 nuScenes 场景及其媒体，请先按[部署指南](deployment.md)准备。关闭模型联网后再执行整套验收。

## 安装、测试和构建

```sh
./start.sh --prepare
ADS_TEST_INSTALLED=1 .venv/bin/python -m pytest -q tests server/tests
(cd .local/frontend && npm test -- --run && npm run build)
.venv/bin/python tools/check_upstream.py backend
```

最后一项在隔离目录运行固定版本 Autodrive 的后端和 harness 测试。前端由 `web/prepare.py` 将 `upstream/frontend` 与 `web/src` 确定性合并构建至 `.local/frontend/dist/`。

## 运行中验收

在一个终端运行 `./start.sh`，保持服务在线。在第二个终端逐项运行检查，浏览器测试需要本机 Chrome。

- `ui_smoke.cjs` 在运行中的统一驾驶舱操作 nuScenes 四屏、WebSocket 当前帧诊断、报告档案、Apollo 高精地图三维回放、目标 `#428` 预测固定与偏差核验、跨模块消费链、原始报文详情、时序曲线定位、全域诊断、证据回跳及缺障碍物场景切换。
- `acceptance.py` 通过真实接口逐例创建、重开和导出 22 份报告，并核验当前帧 WebSocket 响应。（注：上游原件 `cockpit.spec.ts` 硬编码断言下拉框仅含 10 个纯点云场景，本分支统一接入 22 个场景后改由 `ui_smoke.cjs` 与 `CockpitExperience.test.tsx` 覆盖统一场景库回归。）

```sh
node tools/ui_smoke.cjs --screenshots
.venv/bin/python tools/acceptance.py --output .local/verification/acceptance.json
```

现场演示可从 Scene 03 的目标 `#428` 入手，完成十步纵向闭环：统一场景库选择 Scene 03 → 观看三维运动 → 点击 `#428` → 固定 `Prediction #10081` 对照事后观测与 46.38m 偏差 → 核验 `Planning #3838` 与 `Control #48969` 消费链 → 启动诊断 → 在报告中点击 15.01 秒预测偏差证据回到对应三维场景。演示顺序见[项目验收](项目验收.md)。

## 登记材料与本地交付样稿

核查文件包括[申请表草稿](申请表草稿.md)、[源文件版本清单](source-manifest.tsv)、[权属核查](权属核查.md)及[逐依赖核查表](dependency-licenses.tsv)。登记范围、署名和校方权属由项目负责人和相关权利人确认。

以下命令依次从运行中的统一驾驶舱截图、从源文件与说明书生成样稿，再输出 PDF，写入 `private-delivery/` 并同步更新 `docs/source-manifest.tsv` 与 `docs/申请表草稿.md`：

```sh
node tools/capture.cjs
.venv/bin/python tools/registration.py
node tools/print.cjs
```

## 本分支 (`feat/unified-cockpit-v2`) 实测结果

在 Apple Silicon Mac 上连接真实 22 场景资产与纯离线服务运行 Chrome 验收（`paid_model_calls = 0`）：

| 检查 | 实测结果 |
| --- | --- |
| 统一驾驶舱交互 (`ui_smoke.cjs`) | 9 大步端到端全通过。覆盖首页进入统一驾驶舱、22 场景分类筛选、nuScenes 视频与点云同步、WebSocket 当前帧诊断、全域诊断重跑、报告档案导出重开、Apollo 高精地图三维回放、三维目标点选、预测固定与误差标尺、跨模块输入头消费链、原始报文与 Topic 计数弹窗、曲线点击跳转、证据回跳及缺障碍物场景诚实展示。浏览器控制台错误、未捕获异常、HTTP 4xx/5xx 均为 0。 |
| Scene 03 十步纵向闭环 | 全流程基于真实 Record 日志与 API 完成并录制完整操作视频与 GIF：14.99s `Prediction #10081 → Planning #3838 → Control #48969` 完整输入头核实，+3.0s 偏差 46.38 m；全域报告标记 15.006s `Prediction #10082`（46.56 m），点击证据精准回到 15.01s 三维现场。 |
| 前端单测与构建 | Vitest 37 个测试文件、300 项测试全部通过（含新增 ENU 右手系坐标映射、预测提前量严格插值、空值断线分段、60fps 姿态缺口拒绝及 `ReportV2` 适配器单测）；`tsc -b && vite build` 零错误通过。 |
| 后端与 22 场景验收 | `pytest tests server/tests` 11 项全部通过（含 `/environment` 高精地图与轨迹接口、局部导入缺外形时净空 `computable=False` 断言）；`acceptance.py` 全部 22 个场景（10 nuScenes + 12 Apollo）及 WebSocket 核验通过。 |
