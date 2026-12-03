# Task Plan: ADS-Diagnostic-Agent V1.0 产品化整改 (feat/product-hardening-v1)

## Goal
在独立分支 `feat/product-hardening-v1` 完成面向真实用户的产品化整改：
1. 新增可视化 OpenAI Compatible API 配置中心（安全凭据存储、连接测试、多模型切换、真实用量/Token 记录，零硬编码与零密钥泄漏）。
2. 集成可执行的 HINT 故障诊断核心算法（实时 STL 规约监测 + 6 项可执行诊断 Skills + 真实 Tool-Calling 智能体推理），彻底区分离线诊断与智能体诊断，严禁静默降级冒充。
3. 消除所有案例/Scene ID 硬编码依赖，支持任意未知 Apollo `.record` 完整解析、可视化、可选地图/几何补充与独立诊断。
4. 遵循 `frontend-design` 原则重构五大核心界面（场景管理、日志分析工作台、智能体诊断、诊断报告、模型与系统设置），删除冗余科研文案与过小字号，突出核心入口与结论先行体验。
5. 完成 A–F 六大真实验收（含隔离内置缓存导入未知真实 Record、DeepSeek 真实智能体诊断、反硬编码、HINT 对比、异常全覆盖、1440×900 & 1920×1080 视觉验收）并生成更新后的软著 Word 文档。

## Phases
- [x] Phase 0: 全面审计 `product-v1` 代码与本地 HINT 复现代码、6 项 Skills、STL 规约、额外 `.record` 资产及 `frontend-design` 原则
- [ ] Phase 1: 实现 `server/model_config.py`（macOS Keychain + 受保护 `0600` 本地文件降级、多配置 CRUD、真实连接测试、实时用量表、系统诊断参数）及全部 `/api/v1/model-config*` 接口
- [ ] Phase 2: 升级 `apollo_decode.py` & `apollo_store.py`（提取 `priority`、`estop`、`speed_error`/`lateral_error`、可选交通灯与可选用户地图/几何配置，保持 v4/v5 兼容）
- [ ] Phase 3: 实现可执行 HINT 诊断引擎 `hint_stl.py`（实时定量 STL 规约监测）、`hint_skills.py`（6 项可执行 Skills：`prediction-fidelity` / `prediction-output-integrity` / `prediction-timeliness` / `planning-feasibility` / `control-compliance` / `attribution-gating`）与 `hint_agent.py`（真实 OpenAI Compatible Tool-Calling Agent + 实时步骤进度追踪），接入 `server/diagnosis.py` 与 `server/app.py`
- [ ] Phase 4: 消除案例硬编码（支持任意未知日志动态计算 STL/Skills/净空，区分示例案例与用户导入，历史 HINT 严格隔离为只读档案）
- [ ] Phase 5: 遵循 Frontend Design Skill 重构前端五大页面与排版层级（顶部「模型配置」入口、模型配置与系统设置弹窗、场景管理主推「导入我的日志」与「体验示例案例」、分析工作台三维核心与精简文案、智能体诊断真实阶段进度与工具调用展开、结论先行诊断报告）
- [ ] Phase 6: 执行端到端测试 A–F（含真实未知 Record、DeepSeek 真实 API 连接测试与智能体诊断、反硬编码、HINT 对比、全异常覆盖、1440×900 & 1920×1080 Chrome 截图审查）
- [ ] Phase 7: 更新 README、部署指南、操作说明、软著源码清单及生成新版软著 Word（`docs/界面操作与验收说明.docx` / `private-delivery/软件操作说明书.docx`），安全审计确认零 API Key 泄漏后在 `feat/product-hardening-v1` 完成本地提交

## Key Decisions
- **安全凭据边界**：API Key 优先写入 macOS Keychain（`security add-generic-password`），降级时写入 `.local/server/.secrets.json`（权限 `0600`）；GET 接口永不返回明文 Key，仅返回脱敏提示；禁止将测试用 DeepSeek Key 写入任何 Git 追踪文件、日志或截图。
- **算法归属与可执行性**：基于本地 HINT 复现研究（`law.txt`、`inspect_prediction_output_record.py`、6 项 `SKILL.md`、`hint_baselines/rules.py`、`hint_receipt_pilot/tools.py`）编写完全独立可执行的纯 Python + NumPy + Shapely 实时算法模块，不依赖 `.venv-hint` 或冻结 JSON，保留原作者署名并清楚标注第三方算法与本项目新增实现边界。
- **失败诚实原则**：用户选择「智能体诊断」且模型调用失败（无效 Key/额度不足/超时/模型不存在/非法输出）时，任务必须如实失败并给出具体原因与修复指引，绝不拿离线规则结果冒充智能体报告。

## Status
**Currently in Phase 1** - 构建安全模型 API 配置中心与调用记录模块 `server/model_config.py`。

## 2026-12-03 V1.0 稳定性整改

- [x] 从远端 product-v1 的 3389786 创建 fix/product-stability-v1，核对工作区。
- [x] 固定实时控件和链路状态布局，核对展示单位，稳定视口、车辆和相机。
- [x] 核验历史 STL 定义，实现缺失值判定、证据注册与归因约束、API 配置和用量保护。
- [x] 启动本机产品，执行自动化、导入、浏览器布局/连续回放检查，保存实测材料。
- [x] 更新说明书及验收清单，在独立分支提交；按实测结果判定可否冻结。

- [x] 已完成六项后端修复及对应回归、12+10 场景离线流程、真实 Record 导入和两项官方 API 探测。
- [x] 真实模型一次诊断已按证据约束拒收；用户确认保留该结果。Safari 已按用户决定改以 Chrome 验收。
- [x] 完成长播放、尺寸/溢出复查和内存表，核对软著说明书、冻结条件及分支提交。

## HINT 报告恢复

- [x] 核对作者图、Phase I 冻结结果、两个产品基线与稳定性版本。
- [x] 拆分日志分析、候选与根因核验，恢复报告归档与旧 JSON 提交入口。
- [x] 三个产品版本在 13 个相同窗口执行离线回放，核对 3 份真实历史提交。
- [x] 授权范围内 13 例实际诊断共用 48 次请求，记录归档结果及失败原因。
- [x] 引用上限与截断 JSON 用离线响应复核，完成产品测试和 [验收表](docs/hint-recovery/诊断回归.md)。

## Scene 07 规约结果可读性

- [x] 从归档报告及原始索引核对定位、感知起止时间和各规约可判数量。
- [x] 区分部分时段已查与全段无法判定，使历史报告也能显示已有覆盖计数。
- [x] 对照真实窗口、边界测试及报告页面，确认违规与全窗判定仍可追溯。
