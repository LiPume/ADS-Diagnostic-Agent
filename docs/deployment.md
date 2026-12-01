# 本机部署与数据准备

## 安装与启动

准备 Git、Node.js 22.13 或更高版本、npm、可运行的 `python3`，以及 uv 或 Python 3.12。原验收环境为 macOS arm64、Python 3.12、Node.js 26 和 Chrome。软件支持本机 macOS / Linux 环境，Apollo 索引用到 POSIX 文件锁。Windows 原生 Python 环境尚未验收。

在软件根目录运行。首次启动从 GitHub 下载固定版本的 Autodrive，从 npm 和 Python 软件源安装依赖。启动器复用已安装的依赖和已建立的场景索引。

```sh
./start.sh
```

保持终端打开，在同一台电脑的浏览器访问相应地址。按 Ctrl-C 结束本次启动的前后端服务。

| 用途 | 启动后访问的地址 |
| --- | --- |
| Apollo Scene 03 | `http://127.0.0.1:5173/?source=apollo&scene=scene03` |
| nuScenes 驾驶舱 | `http://127.0.0.1:5173/?source=nuscenes` |
| FastAPI 接口文档 | `http://127.0.0.1:8080/docs` |

如仅需装配环境和构建场景索引，运行 `./start.sh --prepare`。启动器按 [Python 依赖清单](../requirements.lock) 安装后端环境，在 `.local/frontend/` 装配前端，并使用上游的 npm 锁文件。已有 Autodrive 副本时可设置 `AUTODRIVE_ROOT` 指向提交 `50de09110f7636a1756923258289ee93bf5d4383` 的检出目录。

## 在另一台电脑装入案例

**已有案例缓存包。** 在新克隆的软件根目录解压线下提供的 `案例缓存-V1.0.zip`，保留包内的隐藏目录 `.local/`，然后运行 `./start.sh`。包中有 12 个 Apollo 回放索引、12 条冻结历史摘要和 10 个 nuScenes 场景使用的媒体。在已装全案例且可读取历史结果的机器上，可用 `.venv/bin/python tools/case_pack.py` 生成该包。项目组按数据授权范围分发。

**已有 Apollo 研究目录。** 设置 `ADS_RESEARCH_ROOT` 指向含 `experiments/hint_reproduction/canonical_inputs.json` 的目录。如果该目录就是软件的上级目录，可省略设置。启动器会为 12 个案例建立或复用索引。只有新日志时，在 Apollo 工作台点击「导入 Record」选择文件，等待后台解析完成。[Apollo 案例库说明](APOLLO.md)

**已有 nuScenes 数据。** 设置 `NUSCENES_PUBLIC` 指向含场景视频、点云和遥测的已转换 `frontend/public` 目录，重新启动。如果只有 nuScenes mini 原始数据，在独立的 Autodrive 副本中按其说明配置 `NUSCENES_DATAROOT`、`PYTHON_BIN` 和 ffmpeg，运行 `scripts/build_demo_assets.sh` 后再指定 `NUSCENES_PUBLIC`。自车位姿和前视帧来自采集数据，油门、制动和转向由车辆运动估算，规划路径由转换工具生成。[nuScenes 官网](https://www.nuscenes.org/)

## 离线诊断与可选模型

Apollo 默认按所选目标和时窗执行本地测量与诊断，冻结的 HINT 结果在历史档案中单独查询。nuScenes 提供当前帧分析和全场景报告。回放和本地诊断都可以在无模型凭据的情况下运行。

如需调用 OpenAI 兼容服务，在**后端启动进程**的环境中设置 `ADS_ENABLE_MODEL=1`、`OPENAI_API_KEY`、`OPENAI_BASE_URL` 和 `OPENAI_MODEL` 后重新启动。Apollo 还需在页面勾选「模型复核」。该操作会将窗口证据发送给配置的服务，可能计费。nuScenes 实时分析及全场景诊断也可在此模式下调用模型。模型未配置、超时或输出校验失败时，页面保留本地结果。API Key 仅保存在后端环境变量中。

## 数据与报告放在哪里

| 内容 | 默认位置或用途 |
| --- | --- |
| Apollo 回放索引 | `.local/apollo/`，可用 `ADS_CACHE_DIR` 更改 |
| 诊断报告 | `.local/server/reports.sqlite3`，可从界面查询和导出 JSON |
| 用户导入的文件 | `.local/server/imports/` |
| 服务状态目录 | 默认为 `.local/server/`，可用 `ADS_STATE_DIR` 更改 |
| 前端构建产物 | 在 `.local/frontend/` 执行 `npm run build` 后生成 `.local/frontend/dist/` |

本地缓存、原始日志、模型环境文件和案例包按各自授权范围保管。Git 交付包含整合代码、依赖清单和装配工具。

## 常见问题

- **端口已被占用。** 启动器在本机回环地址使用 5173 和 8080 端口。若已有本软件在运行，可以直接打开浏览器访问。需要重启时，先在原启动终端按 Ctrl-C。
- **首次启动无法下载。** 检查本机到 GitHub、npm 和 PyPI 的连接。换机时可复制已授权的案例缓存，Python 和 Node 依赖仍需在目标机安装。
- **只看到目录，没有回放。** 按上面的数据准备步骤导入 Apollo Record 或补齐道路场景媒体，再检查场景的数据完整性。
- **界面显示「缺失」。** 可能是字段无记录、游标附近缺少有效消息，或输入头不能唯一匹配。新导入的日志也可能缺少冻结 STL 监测、历史模型输出或车身几何。以场景数据详情列出的话题和消息数为准。
- **Apollo 场景没有前视视频或点云。** 回放页按场景能力显示可用视图。可以在俯视图核对车辆运动、障碍物和各模块轨迹。
