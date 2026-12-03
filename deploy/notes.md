# 香港公网部署验收 · 2026-12-03

公开介绍页为 https://8.217.211.34/driveguard/ 。点击「进入工作台」后触发 HTTPS Basic Auth。用户名和用户指定的密码单独存放于本机 .local/演示访问凭据.txt（0600，未纳入 Git）。模型配置需通过服务器管理员访问。

## 版本、来源与范围

- 本机分支 feat/cloud-deployment-v1，独立目录 cloud-deployment。开发基准 c7eb7e8，依用户确认集成 3531ad9，稳定诊断首次上线 c431d80。真实模型验收运行在含偏移案例的 4fd05c1。最终运行版本 a9194a4fd1cfc5c221a03d0090391aba4bbc690f，最后一次升级增加受限上传。运行提交通过服务器 /srv/driveguard/current/REVISION 读取。部署分支保留在本地。
- 自制合成案例 2 个，分别为正常直道跟车和预测横向偏移。每个 Record 由代码写出六个话题、1206 条消息、20.005 秒，经正常导入器生成索引。公网验收另用浏览器导入一份正常样本，保留为导入记录。生成器见 make-demo-case.py。
- 待核展示及录屏授权的 HINT/Apollo 原始基准和 nuScenes 转换媒体未传至服务器。生产前端排除了上游图片。当地权属记录还列出 Autodrive 界面的具体录屏范围待确认。当前部署面向已约定的导师操作测试；对外传播视频还需对应授权。nuScenes 官方非商业说明见 https://www.nuscenes.org/data-format 。
- 运行时仅在已有代理入口的 /driveguard/ 路径内提供服务。共享 Caddyfile 的原始备份位于 /etc/driveguard/caddy-backup.HX06wznN/Caddyfile。上传配置切换前的 DriveGuard 专用反代片段和环境备份位于 /etc/driveguard/upload-backup.lpr2Dd7A/，仅 root 可读取。

## 服务器现场

| 项目 | 实测 |
|---|---|
| 主机 | 香港 ECS，Ubuntu 22.04.5，2 vCPU，内核可见内存 1736 MiB，无 swap |
| 最终剩余 | 可用内存 974 MiB；40 GiB 根卷可用 34 GiB |
| DriveGuard | 单 Uvicorn worker，仅 127.0.0.1:18766。服务内存约 60–75 MiB（时点值）；MemoryHigh=550M、MemoryMax=750M、CPUQuota=90% |
| 数据与程序 | 发布目录 144 MiB，独立 Python 副本 109 MiB，Apollo 索引目录 1.2 MiB，运行状态目录 664 KiB（含导入样本） |
| 股票与代理 | stock-radar.service 始终是 PID 33761；Caddy 始终是 PID 3231；股票 API 保持 127.0.0.1:8765。股票 TLS 检查页及真实健康 API 均为 HTTPS 200 |
| 接入 | Caddy 2.11.9，现有公网 IP 证书；UFW 未启用、iptables INPUT ACCEPT。未改 DNS、防火墙、安全组或购买资源。Workbench CLI v1.0.6 已校验安装，本机无 RAM 配置，未取得云控制面完整安全组清单 |
| SSH | 已固定主机指纹和香港专用密钥，默认隧道在握手前断开。仅本次 SSH 通过 nc 绑定 en0 后成功；远端 SSH_CONNECTION 证实来源为 112.17.100.35。后续使用本机 .local/hk-ssh 包装脚本 |

## 实际公网检查

- Chrome 真实外网访问，公开入口 200。未经认证访问工作台、案例、API，以及真正的 WSS Upgrade 均为 401。已认证访客调用模型管理测试接口为 403。刷新后的工作台可继续加载。公开模型状态只含配置状态、提供者和模型名。
- 1440×900、1920×1080 均无页面横向溢出。3 秒采样、2 倍速，回放分别前进 5.85 秒；浏览器绘制回调 P95 分别约 16.7 和 16.8 ms。两种尺寸实际操作播放、暂停、时间轴及原始报文弹窗。已校验合成日志的模块消费回执。
- 公网单次抽样（离线偏移报告时）：目录 126 ms；帧查询 123 ms、解码后 12576 字节；4 秒模块分析 185 ms、42239 字节；场景环境 112 ms、37282 字节。数值受网络路径和缓存影响。
- 正常合成案例实时生成、查看、导出离线报告，0 条异常证据。偏移案例离线报告约 3.5 秒完成浏览器生成、导出和回跳检查，2 条证据。真实 Agent 报告 ID 为 af1eff8162104fa7af1d44956d7f4b52，约 20.2 秒内完成浏览器检查，17 条证据，候选 Prediction、状态 pending_verification。证据点击后核对了回放秒数。报告支持查看和 JSON 导出。
- 公网浏览器只提交 1 次付费任务。报告与服务端出站账本均为 4 次 DeepSeek 调用，输入 27119、输出 3115，共 30234 Token，4 条响应均有 usage。无服务商货币账单资料。普通回放、刷新、报文分析、离线诊断与重启未增加调用数。
- 管理员在服务器内用实际密钥逐项比对最终发布的介绍页和静态包、3 份报告以及 DriveGuard 服务日志，匹配均为 0。/etc/driveguard/server.env 为 root:root 0600。
- 公网 Chrome 通过文件选择器接受共享环境提示后上传 419172 字节的自制 Record，成功解析并读取帧，子进程解析 364 ms，峰值 RSS 96048 KiB。8 MiB 超限声明被 413 拦截。普通访客无法下载服务器的原始 Record。上传与解析同时限 1 个，存储预算 256 MiB，最多 8 个上传目录，CPU、内存、文件上限及清理规则见 README.md。
- 已运行真实一键更新。首次健康检查因空清单继承 0600 被中止；修正清单读取权限后通过。演练过从 c431d80 回滚至 558d7fd 并恢复 c431d80。最终版本当前回滚目标是 4fd05c1。对 DriveGuard 主进程单独发 SIGKILL，systemd 自动重启（NRestarts=1），外网两份导出报告与重启前逐字段相同。未重启整台共享主机。
- 最终本机回归用 ADS_TEST_INSTALLED=1 并指定已安装的本地案例根目录运行 python -m pytest -q tests server/tests，68 passed，1 条 Starlette/AnyIO 弃用提示。生产发布实际执行 tsc -b 和 vite build。Vite 提示主包超过 500 kB，公网回放性能见上。真实付费测试只在诊断版本上执行一次，后续上传适配保留同一诊断代码，避免重复计费。

## 原首页与密码入口修正

公网程序提交 32826c503e56b02c43ed8ed4d537289b5515f108，替换早先的独立封面。介绍页采用原 ProjectSite、品牌图片及道路视频。服务器视频与 Mac 文件 SHA-256 一致，为 3c1ca5b440d717d94fb6cb9a6ec849c759baa7c62b2f85ccfb9634c181464cdd。公开变更仅针对原介绍页使用的素材。

- 全新 Chrome 会话验证匿名首屏、原视频实际播放（1600×900）、滚轮下滑和上滑。浏览介绍时记录到的 8 个响应均成功，未访问工作台 API 或会话接口。
- 1440×900 与 1920×1080 均验证导航跳转、错码提示、正确密码、工作台刷新、三维画布、HTTP 数据与 WebSocket 回放。未登录 API 和 WebSocket 握手返回 401，已登录访客管理接口返回 403。第一轮发现 WebSocket 校验子请求继承 Upgrade，修正后两种尺寸均通过。
- 新登录方式仅需密码，HTTPS 会话有效 12 小时。本次验收未提交付费作业，既有账本为 4 次、30234 Token。回归测试 68 项通过。
- 股票健康接口为 200，股票进程 PID 33761。切换前独立配置备份为 /etc/driveguard/showcase-backup.rLhar6ih/Caddy.routes，服务环境备份为 /etc/driveguard/password-backup.tQf2NkuF/server.env。第二次路由切换备份为 /etc/driveguard/showcase-backup.ubyHXHU9/Caddy.routes。

2026-12-03 最终集成候选基于正式 d801e53。原生产仍为 32826c5。15 例资产清单 5c72f33f8004d4f54c1f7a338e66119160d2067b2f02d044b530f5d59f656ea7 已在香港服务器暂存并完成逐文件校验，2421 个运行文件共 3628815556 字节。完整本地库 22 例在 Mac 本地模式与独立资产模式的语义摘要逐项一致。外网双分辨率检查针对当前生产版本。合成夹具 7 个文件及 3 份验收报告已核对，实际清理等待替换库公网验收。
