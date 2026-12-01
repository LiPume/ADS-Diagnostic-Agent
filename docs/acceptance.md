# 复验命令与交付材料

以下命令均从软件根目录执行。整套案例验收需要 12 个 Apollo 案例、10 个 nuScenes 场景及其媒体，请先按[部署指南](deployment.md)准备。关闭模型联网后再执行整套验收。

## 安装、测试和构建

```sh
./start.sh --prepare
ADS_TEST_INSTALLED=1 .venv/bin/python -m pytest -q tests server/tests
(cd .local/frontend && npm test -- --run && npm run build)
.venv/bin/python tools/check_upstream.py backend
```

最后一项在隔离目录运行固定版本 Autodrive 的后端和 harness 测试。前端生产构建输出到 `.local/frontend/dist/`。

## 运行中验收

在一个终端运行 `./start.sh`，保持服务在线。在第二个终端逐项运行检查，浏览器测试需要本机 Chrome。

- `ui_smoke.cjs` 在运行中的工作台操作时间轴、模块分析和报告，用真实界面复验本分支的核心交互。
- `check_upstream.py browser` 运行 Autodrive 原驾驶舱及报告用例，其中部分报告场景使用上游测试桩。
- `acceptance.py` 通过真实接口逐例创建、重开和导出报告，核验当前帧 WebSocket 响应，并将本轮结果写入本地文件。运行一次会新增 22 份离线验收报告。

```sh
node tools/ui_smoke.cjs
.venv/bin/python tools/check_upstream.py browser
.venv/bin/python tools/acceptance.py --output .local/verification/acceptance.json
```

现场演示可从 Scene 03 的目标 428 入手，在报告中点击预测误差证据，再到回放页核对消息和时刻。案例演示顺序和原产品验收记录分别见[项目验收](项目验收.md)与[验证记录](验证记录.md)。

## 登记材料与原版样稿

`product-v1` 提交 `1a10817` 对应的材料保留了源文件顺序、行号、指纹及版本统计。核查文件包括[申请表草稿](申请表草稿.md)、[源文件版本清单](source-manifest.tsv)、[权属核查](权属核查.md)及[逐依赖核查表](dependency-licenses.tsv)。登记范围、署名和校方权属由项目负责人和相关权利人确认。

如需重建该版样稿，在该提交的独立工作副本中准备案例资产，启动服务并保存道路报告。以下命令依次从运行界面截图、从源文件与说明书生成样稿，再输出 PDF。截图与本地交付材料写入 `private-delivery/`。`registration.py` 也会按当前工作副本的源码更新 `docs/source-manifest.tsv`。

```sh
node tools/capture.cjs
.venv/bin/python tools/registration.py
node tools/print.cjs
```

## 本分支实测结果

2026 年 12 月 1 日在 macOS arm64 上运行本地前后端。Chrome 连接实际案例和离线服务，未启用模型联网。

| 检查 | 实测结果 |
| --- | --- |
| 产品交互 | 11 组通过。覆盖道路视频切换与播放、当前帧 WebSocket 诊断、全域诊断与重跑、报告档案，以及 Apollo 时间轴拖动、模块切换、曲线定位、证据跳转和下载。浏览器控制台错误、未捕获异常、HTTP 4xx/5xx 和后端 WebSocket 错误均为 0。 |
| 证据定位 | Scene 03 全窗报告含 3 条证据。将分析窗口改为 0–2 秒并切换目标后，点击预测偏差证据，页面恢复报告的 0–25.44 秒窗口、目标 428，以及约 15.006 秒的对应回放帧。 |
| 驾驶舱回归 | 原 Playwright 驾驶舱及报告用例 11 项通过。Apollo 另检查了 390、768、1024 与 1440 像素宽度下的回放、诊断和数据页，均无整页横向溢出。 |
| 前端 | Vitest 36 个文件、295 项测试通过。TypeScript 与 Vite 生产构建通过。道路应用的延迟加载分块约 809 kB，触发 Vite 的体积提示。Apollo 直达页不加载该分块。 |
| 后端与场景 | 产品测试 11 项通过，原后端及 harness 198 项通过，1 项真实模型测试跳过。22 个案例逐例通过诊断、归档、查询和 JSON 导出。 |
| 文档与截图 | 三张中文界面截图来自同一次浏览器操作，可用 `node tools/ui_smoke.cjs --screenshots` 重新生成。逐一核验 11 份 Markdown 的 22 处本地引用。 |

排查时发现，nuScenes 当前帧诊断缺少可点击入口，开发模式首次挂载会中断 WebSocket 握手，在报告档案中按 Esc 会同时离开驾驶舱。修复过程中，前端回归还检出恢复连接时会清除遥测文件读取错误，现已分别保存两类状态。Apollo 修正了带留白的 SVG 曲线点击定位，并在从已存报告回放证据时恢复报告窗口。

独立复跑还发现，报告进场与滚动重叠时，「重新诊断」可能没有发出请求。现在由按钮单独记录重跑意图，页面进入诊断状态后提交。修复后在两个全新的 Chrome 上下文连续完成全部 11 组检查。两次均捕获到 `force: true` 的新任务请求，并按返回的任务编号从档案导出本轮报告。验收脚本也会等待驾驶舱入场动画完成，再发送第一个滚轮事件。

另在 1366×768 的真实道路场景逐屏核对文字。场景入口、实时解析、全域诊断和报告中，参与布局的可见文字均达到 12px。报告正文为 14px，诊断结论为 18px，指标名称为 12px。左右两栏可分别滚动，均无横向溢出。
