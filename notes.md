# Notes: DriveGuard 统一驾驶舱重构调研与验收记录

## 1. 上游 Autodrive 前端结构复用核对（固定提交 `50de09110f7636a1756923258289ee93bf5d4383`）
- 官网与驾驶舱转场：复用 `TerrainBackdrop` + `ViewTransitionStage` 在 `ProjectSite` 与 `CockpitExperience` 间水平滑屏切换。
- 四屏统一容器：复用 `CockpitExperience`、`CockpitNav`、`SceneEntryScreen`、`LiveAnalysisScreen`、`GlobalDiagnosisScreen`、`ReportScreen`；废除独立 `ApolloWorkspace.tsx`、`ReportPanel.tsx`、`ModuleInspector.tsx`、`RoadArchive.tsx`。
- 跨四屏持久化舞台：
  - nuScenes 继续由 `PersistentScenePlayer` 驱动前视视频与感知框 + `LidarBev` 点云 + 俯视轨迹。
  - Apollo 由 `PersistentApolloStage` 维护单一 Three.js WebGL 实例，随 `activeScreen` 在 `entry/live/diagnosis/report` 四个 `videoSlotRef` 间无损重挂载，零上下文销毁、零闪烁。
- 字体可读性继承：完整保留 `chore/ui-polish-v1` 的驾驶舱字号底线（标签 `12px`、正文 `14px`、报告结论 `18px`）与左右双栏独立滚动策略。

## 2. 12 个 Apollo 场景与真实高精地图核验
- 所有 12 个内置场景在 `experiments/hint_reproduction/canonical_inputs.json` 中均绑定带 SHA-256 校验的高精地图 JSON，并缓存在 `.local/apollo/maps/`：
  - `scene01`、`scene02`、`scene03`: `lanechange.json`（双车道直道，`y ∈ [-3.5, 3.5]`，含 `CURB` 与 `DOTTED_WHITE` 边界）
  - `scene04`: `merging.json`（5 车道合流区）
  - `scene05`: `crossing_yield.json`（20 车道让行交叉口，含 `yield` 停止线与 `junction` 多边形）
  - `scene06`: `traffic_light.json`（20 车道信号灯交叉口，含 4 组 `signal` 停止线与 `junction`）
  - `scene07`: `carla_town01.json`（300 车道城区路网，116 个感知目标）
  - `scene08`: `crossing_stop.json`（20 车道停牌交叉口；无感知障碍物，诚实展示空目标状态）
  - `scene09`–`scene12`: `carla_town04.json`（924 车道多车道高速/环路）
- 外部导入 `.record` 无高精地图时，自动回退至清晰标注的 10m 尺度三维网格；缺外形或时钟时净空明确标记 `computable: false`（「不可计算」）。

## 3. Scene 03 十步纵向闭环实测数据链
- 时长 `25.440 s`，首次自车定位 `7.661 s`，3 个目标：`#426`（本道静止车，`LEFT_NUDGE`）、`#427`（邻道静止车，`RIGHT_NUDGE`）、`#428`（邻道动态车，实测速度约 `8.51–8.59 m/s`）。
- 顺向消费与预测偏差验证：
  - `14.98731 s` `Prediction #10081`：目标 `#428` +3.0s 预测中心误差 **`46.38 m`**；被 `Planning #3838` (`15.079 s`, 155 轨迹点) 唯一消费（`matched`），随后 `Control #48969..#48974` 共 6 条控制指令唯一引用 `Planning #3838`（`matched`）。
  - 全窗离线诊断报告标记 `15.006302194 s` `Prediction #10082`（+3.0s 误差 **`46.56 m`**）；在 `04 / 诊断报告` 点击该证据并点「回到场景解析 (02)」，游标精确恢复至 `15.006303 s`、锁定目标 `#428` 并在三维视口聚焦展示 `46.56 m` 偏差连接带。

## 4. 全量自动化与真机浏览器验收结果
- `ADS_TEST_INSTALLED=1 .venv/bin/python -m pytest -q tests server/tests`：**11 passed**
- `(cd .local/frontend && npm test -- --run && npm run build)`：**37 test files, 300 tests passed**，`tsc -b && vite build` **0 errors**
- `.venv/bin/python tools/acceptance.py`：**22/22 场景（10 nuScenes + 12 Apollo）+ WebSocket 全部 OK**
- `node tools/ui_smoke.cjs --screenshots`：**9/9 项全通过，`browserErrors: 0`**
- `node tools/capture.cjs` & `.venv/bin/python tools/registration.py` & `node tools/print.cjs`：**6 张实机图、7 页操作说明书、60 页源程序鉴别材料（24 个源文件，12,119 物理行）生成通过**
- 全程 `OPENAI_API_KEY="" ADS_ENABLE_MODEL=0`，**付费外部模型调用次数 = 0**。

## 2026-12-03 整改证据
实际 Git 根目录为本文件所在目录。远端 product-v1 已获取并核对为 3389786。外层项目的 research_plan.md 缺失，已读取 PROJECT_SPEC.md 与 EXECUTION_PLAN.md。产品整改按本轮用户给出的现行版本与验收范围执行。

本轮 Chrome 在 1440×900、1920×1080、1280×800 的 Scene 03 工作台与诊断页均已记录位置与尺寸，第一次完整测量的固定组件最大差 0 CSS px；目视发现工作台时间轴的窗口按钮仍有裁切，需额外检查内容边界。原生 Safari 27.2 的 WebDriver 明确要求手动启用远程自动化，用户改为接受 Chrome。真实 DeepSeek 两项探测成功，一次 Scene 03 10–18 s、目标 428 诊断的 5 次日志工具调用完成，因果链首与根因冲突，后端拒收，用户指定保留首次结果。12 个内置 Apollo、10 个 nuScenes 均通过无密钥 HTTP 诊断、存档和导出。真实外部 scene12_7.record 从上传进入独立缓存，SHA-256 与场景标识核对一致。

最终复验涵盖 Chrome 控件零位移、按容器重排后的时间轴边界、外部 Record、精准回跳、长播 GC/RSS 对照和 13.08 s 的 Scene 03 录屏。G​C 后堆约 19–20 MiB；关闭网络观测的独立 Chrome 进程 RSS 经 8 段回放自行回落。正式判断见 docs/项目验收.md。

## HINT 报告回归核查

三个历史产品提交重放定位到报告归档前的校验异常。真实请求 13 例均出报告，12 个有注入标签的案例中首选候选命中 5 个，没有通过完整根因核验的案例。输入、分母与旧版并排结果见 [逐例记录](docs/hint-recovery/诊断回归.md)。

Scene 07 全窗含首次定位前 8.10 秒。实际窗口复核及五项可判计数见 [STL 规约核验](docs/STL规约核验.md)。Chrome 已从现有档案打开该报告并核对五项部分已查、红灯区间计数及 13.13 秒违规，产品后端 66 项与前端 304 项测试通过。
