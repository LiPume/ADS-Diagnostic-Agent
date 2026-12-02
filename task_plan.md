# Task Plan: DriveGuard 统一驾驶舱前端架构重构 (feat/unified-cockpit-v2)

## Goal
废除 `ProductRoot.tsx` 的双应用分叉架构与独立 `ApolloWorkspace`，以 Autodrive 原版四屏驾驶舱（`01 场景入口 → 02 实时解析 → 03 全域诊断 → 04 诊断报告`）为唯一产品界面，将 10 个 nuScenes 场景、12 个 Apollo 故障案例及导入日志统一接入同一套驾驶舱，并基于 Three.js + 真实高精地图实现 Apollo 动态三维场景重建、解释性轨迹对比、跨模块证据链与联动图表闭环。

## Phases
- [x] Phase 0: 深入阅读 Autodrive 原版前端、现有后端/SQLite 索引、高精地图资产及测试套件
- [x] Phase 1: 创建独立分支 `feat/unified-cockpit-v2`，扩展后端高精地图裁剪、下游消息顺查、任意提前量观测轨迹与净空最近点几何接口（保持现有 API 与测试 100% 兼容）
- [x] Phase 2: 建立统一的 `SceneProvider`、`PlaybackController` 与 `VisualizationCapabilities` 抽象，删除旧双应用入口与 `ApolloWorkspace.tsx`
- [x] Phase 3: 构建 Three.js 动态三维场景重建引擎（真实高精地图道路/车道线/路口/信号灯 + 无地图局部三维尺度网格回退 + 三维自车/障碍物动态运动 + 跟随/斜视/BEV/自由轨道相机 + 点击选目标 + 自动取景 + 跨四屏持久化复用）
- [x] Phase 4: 实现解释性轨迹、预测版本固定（Pin）与误差标尺（可调提前量 Δt、多候选概率、预测点与事后观测连接线及距离）以及车身外形净空最近点卡尺
- [x] Phase 5: 重构联动时间轴与 Foxglove 级交互时序图表（倍速、事件筛选、分析窗口设定、十字光标、悬停数值、区间缩放、严格空值断线、点击跳回放）
- [x] Phase 6: 完整复用并接入原版四屏（`SceneEntryScreen` 统一场景库与真实预览、`LiveAnalysisScreen` 模块与按需详情抽屉、`GlobalDiagnosisScreen` 可交互 `Prediction → Planning → Control` 证据链、`ReportScreen` 报告适配器与证据三维回放、统一报告档案）
- [x] Phase 7: 打通 Scene 03 十步纵向产品闭环，推广并验证全部 12 个 Apollo 场景、10 个 nuScenes 场景与外部 Record 导入
- [x] Phase 8: 运行 pytest / vitest / npm build，启动真实服务进行浏览器交互验收，截取 nuScenes 与 Apollo 四屏并排对比图，录制 Scene 03 完整操作视频与 GIF
- [x] Phase 9: 更新 `README.md`、`docs/操作说明.md`、`tools/registration.py` 及软著材料清单，在独立分支完成干净提交

## Key Decisions
- **上游权属与可复现构建**：保持 `upstream/` 固定在 `50de09110f7636a1756923258289ee93bf5d4383` 不变且不提交第三方源码；所有新增产品代码位于 `web/src/`、`apollo_*.py`、`server/*.py`，由 `web/prepare.py` 确定性地组装至 `.local/frontend` 并直接复用原版 `CockpitExperience`、`SceneEntryScreen`、`LiveAnalysisScreen`、`GlobalDiagnosisScreen`、`ReportScreen`、`CockpitNav`、`PersistentScenePlayer`、`LidarBev`、`ProjectSite`、`ViewTransitionStage`、`TerrainBackdrop`。
- **高精地图真实接入与诚实回退**：12 个内置 Apollo 场景加载 `canonical_inputs.json` 中经 SHA-256 校验的真实高精地图（`lanechange`、`merging`、`crossing_yield`、`traffic_light`、`carla_town01`、`crossing_stop`、`carla_town04`），缓存在 `.local/apollo/maps/` 支持离线便携运行；外部导入无地图时使用明确标注的局部三维尺度网格，绝不伪造车道。
- **跨四屏持久化 WebGL 舞台**：参考原版 `PersistentScenePlayer` 与 `PersistentEvidenceLayer`，`PersistentApolloStage` 采用单一持久 WebGL 实例，在 `01/02/03/04` 四个屏幕的 `videoSlotRef` 之间无缝挂载切换，杜绝播放或切屏时重建 Three.js 场景与闪烁。
- **科研诚实边界**：预测事后观测明确标注“事后观测对照”；消息消费链严格区分 `matched`（已核实完整输入头）与 `missing_header` / `unmatched` / `not_sampled`；报告严格区分本地规则诊断、可选模型复核与冻结历史 HINT 运行；场景标题与简介仅由地图与实测运动特征生成，绝不泄漏隐藏故障真值标签。

## Errors Encountered & Resolved
- `test_cancellation_cannot_archive_a_report` 桩对象缺 `id` 键：为 `scene_catalog_profile` 增加 `fallback_id` 参数兼容。
- `CockpitExperience` 在 `report` 生成后因 `navigateRequest` 依赖项重触发退回 `03`：在 `web/prepare.py` 中增加 `handledNavVersionRef` 版本幂等保护。
- 暂停寻址时 `toFixed(6)` 截断纳秒导致落在前一条 50Hz 报文：升级为 `toFixed(9)` 并在离散报文跳转加 `+1e-6s` 对齐。
- 跨场景从 `scene03`（选中目标 `#428`）切换至无障碍物 `scene08` 时首帧携带旧 `target_id=428` 触发 `422`：在 `handleUnifiedSceneSelect` 同步清空选中目标并在 `analysisQuery` 校验 `apolloScene.targets?.includes(selectedTargetId)`。

## Status
**Completed** - 全部重构、双源四屏对比、Scene 03 十步闭环录屏、全套单测/冒烟回归及文档清单更新均已完成。
