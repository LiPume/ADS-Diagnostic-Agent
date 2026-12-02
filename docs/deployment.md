# 本机部署与配置指南

## 一、环境要求与一键启动

本软件面向本机 macOS / Linux 运行环境（Apollo 索引用到 POSIX 文件锁；Windows 原生 Python 尚未验收）：

- **基础工具**：Git、Node.js 22.13+（含 npm）、Python 3.12（或 `uv`）、Chrome 浏览器。
- **启动方式**（无需设置任何终端大模型环境变量）：

```sh
./start.sh
```

启动器自动安装或复用 `.venv` 与 `.local/frontend` 依赖，并在本机回环地址拉起两个服务：

| 服务 / 页面 | 访问地址 |
| --- | --- |
| 统一工作台直达入口 | `http://127.0.0.1:5173/?cockpit=1` |
| 产品展示首页 | `http://127.0.0.1:5173/` |
| FastAPI 接口文档 | `http://127.0.0.1:8080/docs` |

仅装配环境与构建索引而不常驻运行，可执行 `./start.sh --prepare`。按 `Ctrl-C` 优雅停止本次启动的前后端服务。

## 二、可视化配置大模型 API（替代终端环境变量）

软件内置「模型与系统设置」可视化配置中心，普通用户无需编辑 `.env` 或在终端配置环境变量：

1. 点击页面右上角顶栏 **「配置模型」**（或在 `03 智能体诊断` 控制台点击 **「配置模型」**）。
2. 填写 **服务提供商名称**、**Base URL**（如 `https://api.deepseek.com/v1`、`https://api.openai.com/v1` 或本机 Ollama / vLLM 地址）、**API Key** 和 **Model Name**，高级选项（超时秒数、最大输出 Token）默认折叠。
3. 点击 **「保存配置」** 与 **「测试连接」**。连接测试通过本机后端向所填接口发起真实最小探测请求并回报实测延迟与 Token；连接失败时按错误类型（Key 无效、额度不足、模型不存在、超时、网络不可达）明确提示。
4. 切换至 **「调用记录」** 页签可查看每次真实 API 调用时间、模型名、用途、服务商实际返回的输入/输出 Token、耗时及成败状态。

### 密钥安全存储策略

- **macOS**：优先写入当前登录用户的系统钥匙串（macOS Keychain，通过 `/usr/bin/security` 访问），服务重启后自动恢复。
- **Linux / 无钥匙串环境**：降级写入 `.local/server/.secrets.json`（权限强制设为 `0600`），该目录位于 `.gitignore`，不进入 Git 仓库或前端构建产物。
- **前端脱敏**：保存后所有查询接口仅返回脱敏摘要（如 `sk-••••••73c`），前端不会读取明文 API Key。所有模型请求均仅从本机后端直接发往用户所配置的 Base URL，不经过项目作者服务器。

## 三、导入自有日志与可选资产准备

### 1. 直接导入未知 Apollo `.record` 日志（零前置依赖）

无需预装任何内置案例包。启动 `./start.sh` 后，在 `01 场景管理` 点击 **「导入我的日志」** 上传任意 Apollo Cyber RT `.record` 文件即可：

- 系统流式保存文件、校验 Cyber RT 头并异步建立 SQLite 索引（默认单文件上限 8 GiB，可通过 `ADS_MAX_RECORD_BYTES` 调整）。
- 缺少高精地图时自动以 10m 尺度三维网格重建车辆与轨迹，并跳过地图依赖类 STL 规则（如 `SAFE_MERGE`、`NO_STOP_IN_JUNCTION`），不阻断 `NO_COLLISION`、`NO_STUCK` 及预测/规划/控制诊断。
- 若需在用户导入日志上启用高精地图与精确车身净空计算，可在 `02 分析工作台` 的「模块证据分析」点击 **「地图 / 车体」** 上传高精地图 JSON 或填写自车长/宽/后轴偏置，也可在「模型与系统设置 → 诊断与系统设置」配置默认导入车体外形。

### 2. 可选：装入内置示例案例包

- **内置 12 个 Apollo 仿真示例 + 10 个 nuScenes 场景**：在软件根目录解压授权分发的 `案例缓存-V1.0.zip`（保留 `.local/`），或将 `ADS_RESEARCH_ROOT` 指向研究目录后运行 `./start.sh`。
- **nuScenes 媒体**：设置 `NUSCENES_PUBLIC` 指向已转换的 `frontend/public` 目录后重新启动。

## 四、本机数据目录与持久化

| 数据类别 | 默认存储路径 | 环境变量覆盖 |
| --- | --- | --- |
| Apollo 回放 SQLite 索引与自定义地图/几何 | `.local/apollo/` | `ADS_CACHE_DIR` |
| 模型配置元数据、调用台账与系统参数 | `.local/server/model_config.sqlite3` | `ADS_STATE_DIR` |
| 诊断报告持久化档案库 | `.local/server/reports.sqlite3` | `ADS_STATE_DIR` |
| 用户导入的原始 `.record` 文件 | `.local/server/imports/` | `ADS_STATE_DIR` |
| 降级凭据文件（非 Keychain 环境，`0600`） | `.local/server/.secrets.json` | `ADS_CREDENTIAL_BACKEND=file` |

## 五、常见问题排查

- **端口 5173 或 8080 已被占用**：请先停止先前运行的 `./start.sh` 进程，再重新启动。
- **测试连接提示「API Key 无效」或「模型不存在」**：核对对应服务商后台的密钥、Base URL 结尾路径（通常含 `/v1`）以及该账户可用的精确 Model Name。
- **界面部分指标显示「不可计算」或 STL 显示「不适用」**：这是软件的诚实性保护机制——当外部日志缺少自车外形参数、高精地图、红绿灯话题或预测未覆盖所选提前量时，系统拒绝伪造估算值，并在说明栏给出缺失原因。
