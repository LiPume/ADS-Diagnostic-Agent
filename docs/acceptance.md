# 端到端产品化验收记录与复验命令

本文档记录 `feat/product-hardening-v1` 分支在本地 Apple Silicon Mac 环境下的全链路真实验收结果，覆盖自动单元测试、未见外部 `.record` 孤立导入（测试 A）、纯离线 HINT 诊断（测试 B）、用户可视化配置 DeepSeek API 与真实智能体诊断（测试 C）、防硬编码校验（测试 D）、HINT 历史复现基线算法对照（测试 E）、异常与容错测试（测试 F）以及 `1440×900` / `1920×1080` 双分辨率视觉审查。

> **安全说明**：验收过程使用的 DeepSeek API Key 仅在本地运行时通过界面录入系统钥匙串或临时环境变量注入测试，**未写入任何 Git 跟踪文件、日志、文档或截图**。

---

## 一、自动化测试与构建复验命令

```sh
# 1. 后端单元测试 + 产品化专项测试（14 项）
ADS_TEST_INSTALLED=1 .venv/bin/python -m pytest -q tests server/tests

# 2. 前端装配、TypeScript 构建与全部 37 个 Vitest 套件（300 项）
.venv/bin/python web/prepare.py
(cd .local/frontend && npm run build && npm test -- --run)

# 3. 启动本地服务（无需设置 OPENAI_API_KEY）
OPENAI_API_KEY="" ./start.sh

# 4. 真实 Chrome 端到端冒烟回归（9 大步）与交付截图采集
node tools/ui_smoke.cjs
node tools/capture.cjs
```

---

## 二、测试 A–F 实测结果总览

| 测试项 | 验证场景与条件 | 实测结果 | 关键量化证据 |
| --- | --- | --- | --- |
| **测试 A：未见外部日志端到端导入** | 彻底隔离目录（`ADS_RESEARCH_ROOT` 指向空目录、0 内置案例、0 历史报告、0 缓存），流式导入未在 `canonical_inputs.json` 中出现过的真实 Apollo 日志 `scene12_3.record`（`208.1 MiB`） | **通过** | 上传并建库耗时 `0.48s`；解码 `158` 帧自车运动、`13.49s` 时长、障碍物 `#152`；实时 STL 检出 `NO_STUCK` 违反；离线 HINT 6 项技能耗时 `0.28s`；真实 DeepSeek 智能体耗时 `11.92s` 调用 7 次工具精准定位根因 **`Planning`**（置信度 `0.86`），指出 `4.02s` 起 `PLANNING_ERROR` 导致下游 `Control` 制动停车。 |
| **测试 B：纯离线模式诊断** | 未配置任何大模型 API（`model-config.status == "unconfigured"`），分别在未见日志 `scene12_3.record` 与内置 `scene03` 执行离线诊断 | **通过** | 完整执行实时定量 STL + 6 项 HINT 诊断技能并生成 `apollo-report-2.0` 报告；用量台账确认外部 API 调用次数严格为 **`0`**。 |
| **测试 C：真实 DeepSeek API 联调与重启持久化** | 零终端环境变量启动 `./start.sh`；在 Chrome 顶栏点击「配置模型」填写 DeepSeek Base URL、API Key（密码框全程掩码）与 `deepseek-chat`，测试连接并启动智能体诊断；随后重启 `./start.sh` 复检 | **通过** | 密钥安全写入本机 `macos_keychain`，界面全程脱敏 `sk-••••••73c`；测试连接实测返回 `连接成功`（`3658ms`，Token `10/1`）；Scene 03 真实智能体完成 3 轮 LLM 调用与 6 次工具调用（总 Token `18,272`：输入 `16,617` / 输出 `1,655`），精准定位根因 **`Prediction`**；重启服务后模型配置、调用台账与智能体报告 `c61cf4b2204d455e8db0737f1280a21e` 完整保留。 |
| **测试 D：反硬编码与边界校验** | 在 `server/tests/test_hint_productization.py` 构造健康合成日志、随机改名日志、`priority=IGNORE` 预测污染、`PLANNING_ERROR/E-STOP` 故障、控制跟踪偏差及证据剥离场景 | **通过** | 健康日志不误报（0 候选故障）；仅改文件名结论完全不变；针对性注入 `IGNORE` / `E-STOP` / 控制偏差分别精准触发对应 HINT 技能；无证据场景拒绝编造根因。 |
| **测试 E：HINT 算法与历史基线对照** | 在 5 组代表性基准场景（`scene01`、`scene03`、`scene04`、`scene09`、`scene10`）并行对比冻结历史 HINT 归档、产品版离线 HINT 与产品版 DeepSeek 智能体 | **通过** | 详见下方第三节逐场景对照表与差异分析。 |
| **测试 F：异常与容错验证** | 覆盖无效 API Key（真实 401）、不存在模型（真实 400→`model_not_found`）、余额不足（402 分类单测）、超时、损坏非 Record 文件（422 拦截）、缺少部分话题、模型非法 JSON/虚构证据 ID 拒收、用户取消及服务重启 | **通过** | 损坏文件同步返回 `422 无法识别 Record 文件头。`；无效 Key 返回 `API Key 无效或未授权`；非法模型导致智能体任务诚实标记 `stage="failed"` 且 `report=None`（绝不拿离线规则冒充智能体结论）。 |

---

## 三、测试 E：HINT 历史复现基线 vs 产品版实时诊断对照表

| 场景 | 历史冻结归档 (`baseline_runs`) | 产品版实时 STL 违反 | 产品版离线 HINT 首选（6 技能） | 产品版 DeepSeek 智能体根因（实测） | 工具调用数 / 真实总 Token | 一致性与差异说明 |
| --- | --- | --- | --- | --- | --- | --- |
| `scene01` (46.2s) | `Control` (`INSUFFICIENT_DATA`) | `NO_COLLISION` | `Prediction` | **`Prediction`** (0.82) | 6 次 / `20,564` | 历史模型标为证据不足回退 `Control`；产品版预测保真度技能捕获目标 `#100` +3s 误差 82.6–90.6 m 导致 43.20s 提前撤销 STOP，智能体完整串联至 43.35s 碰撞。 |
| `scene03` (25.4s) | `Planning` (`CONFIRMED`) | 无违反（4 项通过） | `Prediction` | **`Prediction`** (0.78) | 6 次 / `18,540` | 产品版实时扫描捕捉 `#428` 预测中心偏差 **49.23 m** 及概率和 **1.24**，并经完整消费链核实被 Planning 消费，修正了历史基线的过早归因；`Control` 横向误差经核查归为瞬态次级项。 |
| `scene04` (16.9s) | `Planning` (`CONFIRMED`) | `SAFE_MERGE`, `NO_COLLISION` | `Prediction` | **`Prediction`** (0.88) | 6 次 / `18,849` | 产品版预测技能直接检出高速目标 `#130`（13.8–15.2 m/s）被误标 `is_static=true` 且 0 轨迹，解释了 10.97s 汇入碰撞根因。 |
| `scene09` (41.2s) | `Planning` (`CONFIRMED`) | `SAFE_MERGE`, `NO_COLLISION` | `Control` | **`Planning`** (0.72) | 7 次 / `22,437` | **智能体价值显著体现**：离线规则仅见下游 `Control` 无轨迹盲行；智能体调用 `inspect_module_window` 查明 0–20.2s 规划未发布任何消息，将根因从下游 `Control` 修正为上游 `Planning`，与历史基线一致。 |
| `scene10` (33.7s) | `Planning` (`CONFIRMED`) | `NO_STUCK`, `SAFE_LANE_CHANGE`, `NO_COLLISION`, `SAFE_MERGE` | `Prediction` | **`Prediction`** (0.82) | 8 次 / `23,871` | 产品版检出目标 `#152` 预测误标静态与 +3s 偏差 38.95–44.45 m 引发 23.1s `PLANNING_ERROR` 碰撞冲突与四项 STL 违反，给出完整上游传播链。 |

### 诚实说明：产品版实时 HINT 与历史实验结果的差异来源

1. **输入数据路径差异**：历史离线复现依赖手工准备的 `prepared_scene` 静态导出包与外部 C++/rtamt 管线；产品版为支持任意未知 `.record` 零预处理导入，直接从 Cyber RT Protobuf 实时解码至 SQLite 并用纯 Python + Shapely 实时计算定量 STL 与 6 项 HINT 技能。
2. **定位粒度与修正效应**：由于产品版实现了更直接的预测中心误差（1s/3s 全帧扫描）、概率归一化与静态标志矛盾核验，在 `scene01`/`scene03`/`scene04`/`scene10` 上更敏锐地捕获了上游 `Prediction` 缺陷；而在 `scene09` 和未见日志 `scene12_3.record` 上，离线规则容易先命中下游 `Control` 症状，开启真实智能体工具推理后能通过跨模块窗口核查回溯到真正根因 `Planning`。
3. **无地图/无信号灯日志的诚实退化**：当用户导入日志未附带高精地图或 `/apollo/perception/traffic_light` 时，`SAFE_MERGE`、`NO_STOP_IN_JUNCTION`、`RED_LIGHT_COMPLIANCE`、`STOP_LINE_COMPLIANCE` 显式标记为「不适用」，不会伪造规则通过或失败。

---

## 四、双分辨率视觉验收（`1440×900` & `1920×1080`）

在真实 Chrome 浏览器对 5 个核心视图（`01 场景管理`、`02 分析工作台`、`03 智能体诊断`、`04 诊断报告`、`模型与系统设置`）分别以 `1440×900` 与 `1920×1080` 采集并逐张目视复查：

- **字号层级达标**：主标题实测 `29.5px`（1440p）/ `33px`（1920p），正文与主要交互控件 `14px`，次级标注 `12.5–13px`，全页面 `< 11.5px` 交互按钮数量为 **`0`**。
- **零横向溢出与零裁切**：所有页面 `scrollWidth - clientWidth == 0`；复查并修复了初次截图中发现的场景列表行高重叠、页签折行、`03 智能体诊断` 右栏挤压以及 `1920×1080` 下入场动画遮罩裁切二级标题的问题。
- **全流程零报错与零密钥泄漏**：浏览器控制台错误 `0`、未捕获异常 `0`、HTTP 4xx/5xx `0`，DOM 文本与全部截图中无任何明文 API Key。

以上内容归档自上一轮产品化验收。2026-12-03 整改版的测试分母、运行环境、真实 DeepSeek 拒收结果及冻结判断见[本轮项目验收](项目验收.md)。
