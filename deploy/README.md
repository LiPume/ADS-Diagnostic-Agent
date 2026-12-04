# DriveGuard 小范围演示部署

部署脚本针对已有 Caddy 的 Linux 单机。当前入口使用现有 IP 证书和 443 的 /driveguard/ 路径。Caddy 在该路径内验证身份，再去除前缀转发。原股票 API 使用其原路径。Mac 构建默认从相邻 product-v1/.local/frontend/public/sample.mp4 读取已核对摘要的原首页视频，可用 DG_SHOWCASE_VIDEO 指向同一文件。以下是运维命令，当前执行证据见 notes.md。

## 首次安装

1. 用已有 SSH 管理入口确认主机身份、剩余内存、磁盘、18766 和拟用公网端口占用、股票服务、Caddyfile 和安全组。实际可用余量应覆盖单 worker、发布前数据库快照、新版环境及一个可回退版本。初始 systemd 限额为 750 MiB 和 0.9 核，目标机实测后调整。
2. 将本目录的 bootstrap、activate、driveguard.service、server.env.example 和 Caddy.routes 复制到服务器专用暂存目录。设置 DG_PYTHON_ROOT 和 DG_UV 指向已核实的 Python 3.12 前缀与 uv 程序后，root 执行 bootstrap。脚本制作独立副本。若已指定演示密码，先私下用 caddy hash-password 生成 bcrypt 哈希，设置 DG_AUTH_HASH_FILE 指向该文件，并以相同密码通过标准输入运行 python3 server/demo_session.py，将输出私存至 DG_SESSION_HASH_FILE 指定的文件。它建立 driveguard 用户、独立状态目录、单元及密码文件，启用开机自启。既有安装会中止。
3. 用服务器上的 sudoedit 编辑 /etc/driveguard/server.env。配置 ADS_PUBLIC_ORIGIN、OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL，并显式设 ADS_ENABLE_MODEL=1。文件属于 root，权限 0600，由 systemd 载入。管理员更改后执行 systemctl restart driveguard。演示访问身份仅能读取配置状态、公开模型名。使用指定密码时，服务器仅保留哈希。使用自动生成的密码时，root 通过 SSH 读取 /etc/driveguard/demo-password。网页只要求输入访问密码。
4. 仅安装经确认可供导师访问及录屏的派生案例。Apollo 用 /var/lib/driveguard/apollo/sceneNN.sqlite、maps/sceneNN.json，并给 driveguard 读取权限。nuScenes 的授权素材、逐帧点云索引、视频和与授权列表匹配的 scenes.json 放在 /srv/driveguard/cases/public，供 Caddy 和后端读取。该目录专用于浏览器可读资产。原始 Record、历史调试数据、SQLite、API 配置及用户上传日志均应存放在静态根目录之外。
5. 在 Mac 设置 DG_SSH 为复用香港 SSH 身份及主机指纹的包装脚本绝对路径。执行下节更新命令。本地候选包使用 ./deploy/update --build HEAD，仅输出到 .local/releases。生产发布必须使用已进入远程正式分支的完整提交号或版本标签。程序健康后，root 执行 publish-edge。它先留存 /etc/caddy/Caddyfile 的带权限副本，校验候选配置，原子替换并 reload Caddy，再检查股票健康页和演示入口 401。备份路径由脚本输出。切换前要记录目标机 Caddyfile 的实际路径及 systemd 启动参数。
6. 从外网运行 browser-smoke.cjs，再对正式诊断版本进行有界付费验收。记录模型调用、Token 和结果，验证报告及回跳、重启和股票健康接口后交付网址。

## 更新与回滚

从项目工作树执行。指定的正式版本须含此生产适配。版本更新不合并分支。

```sh
export DG_SSH="$PWD/.local/hk-ssh"
./deploy/update <正式版本标签或完整提交号>
"$DG_SSH" 'systemctl status driveguard --no-pager'
"$DG_SSH" 'systemctl restart driveguard'
"$DG_SSH" 'journalctl -u driveguard -n 40 --no-pager'
"$DG_SSH" '/srv/driveguard/activate rollback'
```

更新脚本从 Git 解析版本，在 Mac 的独立临时目录安装锁定的前端依赖、生产构建，仅打包程序、锁文件、上游运行依赖与静态构建。服务端以 flock 排除并发更新，在新版专用环境安装依赖。切换前进入维护状态、停止本服务并备份状态库。失败后恢复上一版本和升级前状态，首次安装失败则保留维护状态。成功更新保留原案例、日志、报告、凭据和前一版。主动回退默认保留当前数据，跨不兼容数据库版本需要按升级前私有快照恢复。发布目录及状态备份保留在 /srv/driveguard，应按实际盘量检查；构建临时目录自动清理。

共享反代回退时，若配置在本次部署后又被修改，仅撤销本次增加的独立 import。若部署后无其他变更，以 publish-edge 输出的备份替换 /etc/caddy/Caddyfile，运行 caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile，再执行 systemctl reload caddy 并复查股票健康接口。可单独执行 systemctl disable --now driveguard 关闭演示服务。

## 演示边界与费用

- /driveguard/ 为公开介绍页，直接显示原项目的滚动介绍与道路背景。点「进入工作台」时通过同源 HTTPS 提交密码，服务端校验后签发有效期 12 小时的 Secure、HttpOnly、SameSite=Strict 会话 Cookie。Caddy 在每次工作台、API 和 WebSocket 请求前校验会话。工作台、案例资产、接口和 WebSocket Upgrade 均需认证。代理覆盖上游访客身份头，并移除 Basic 密码。后端仅监听 127.0.0.1:18766，逐项允许公开方法及路径，校验 Host 和浏览器 Origin。生产管理通过 SSH 和 root 环境文件。
- 单进程最多运行一个付费任务，两个诊断入口共享限制。运行中的相同请求取得原任务。普通回放、逐帧诊断和离线 HINT 使用本地数据。仅主动启动的智能体诊断或整段道路诊断使用外部模型。
- 默认每任务最多 6 次请求、每请求 2048 输出 Token、每任务合计 8192 输出 Token、每日 40 次。外发前在 SQLite 事务中占用每日调用次数。错误或响应缺失也计入已发送预算，服务商返回的实际 Token 单独登记。无 usage 的字段保留 NULL。北京时间零点切换每日额度，重启沿用账本。管理员可在服务器查看两张独立账本。

```sh
sqlite3 /var/lib/driveguard/state/demo_usage.sqlite3 'select day,count(*),count(total_tokens),sum(input_tokens),sum(output_tokens) from calls group by day;'
```

- 服务器可设 ADS_DEMO_UPLOADS=1 开放小文件上传。界面提示共享可见及数据许可要求，单文件最多 8 MiB。最多保留 8 个上传目录，导入前按 256 MiB 存储预算预留输入和索引空间，磁盘可用低于 2 GiB 时拒绝。一次只接收或解析一个 Record。Linux 子进程有 256 MiB 地址空间、32 MiB 单索引、30 秒 CPU 和 45 秒墙钟限制。解析结束删除暂存目录，启动时清理遗留暂存。访客没有原始文件下载、地图写入和系统管理权限。
- 生产浏览器烟测采用 DG_TEST_ORIGIN、DG_TEST_PASSWORD_FILE 两个环境变量，在已安装前端依赖的 Mac 执行 node deploy/browser-smoke.cjs。默认验证公开证书链。本机 127.0.0.1:18443 的夹具使用独立内部 CA。公网测试地址包含 /driveguard/。

既有 Basic 登录站点首次切换时，先将匹配的 ADS_DEMO_PASSWORD_HASH 添加到服务器环境文件并备份，再更新版本，执行 deploy/switch-showcase-edge。回退到旧封面版本时将该命令输出的 Caddy.routes 备份恢复到 /etc/driveguard/Caddy.routes，验证并 reload Caddy，随后执行 activate rollback。

## 独立案例库与首发顺序

在 Mac 使用项目 Python 3.12。以下命令从实际 Record、冻结清单、索引和转换资产构建私有库。--only 后填写完整目标集合，省略时包含本机完整库。权限文件在 Git 外保存，每个场景 ID 对应一条许可依据。

```sh
python3 deploy/assets.py .local/library --only scene07 default
export DG_SSH="$PWD/.local/hk-ssh"
deploy/assets check .local/library
deploy/assets stage .local/library --approved .local/permissions.json
# 正式合并后发布指定正式版本，更新 DriveGuard 专属反代
./deploy/update <完整正式提交号>
"$DG_SSH" 'bash -s' < deploy/switch-showcase-edge
deploy/assets activate <stage输出的清单SHA256>
deploy/assets verify
deploy/assets list
```

增量安装与修复采用同一份完整目标清单，分别运行 deploy/assets install 或 repair，参数同 stage。精确移除案例需用减去目标 ID 的新清单并传 --remove ID。资产回退用 deploy/assets rollback，程序回退用 "$DG_SSH" '/srv/driveguard/activate rollback'。首次发布前应记录旧 Caddy.routes 备份并在跨版本回退时恢复。真实用户上传、报告与用量保存在独立状态目录。已识别的合成夹具用 deploy/retire-demo-fixtures.py 先只读核验；仅在替换库验收后停 DriveGuard 执行 --apply，保留脚本输出的可恢复备份，再启动服务。

## 香港正式提交与版本复现

首个统一部署提交为 e7318d7f54b1aea27f12ba2644acc412c6e28a16，来自 product-v1 的 PR #3。固定提交命令为 `./deploy/update e7318d7f54b1aea27f12ba2644acc412c6e28a16`。发布前应先验证 `deploy/assets verify`，记录当前程序提交、活动案例清单摘要以及上一可用版本。发布后核对程序健康、认证工作台与服务器共用的股票健康接口。更新程序与切换案例库分别管理；二者均变更且需回退时，恢复与前一程序兼容的案例清单并复验。[实际案例与离线验证记录](../docs/正式版本验收.md)
