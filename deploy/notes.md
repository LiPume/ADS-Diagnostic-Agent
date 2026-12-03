# 部署记录
产品仓库为 product-v1。研究根目录缺少 research_plan.md。已找到相邻 stock-radar 的 Caddy 配置，记录使用 IP 证书和本机 8765 后端。实际主机状态待核查。

12 月 3 日实测股票 /tls-check 和 /api/v1/health 均为 HTTPS 200。香港正式 hk-ssh 在认证前关闭。迁移报告记载 11 月 21 日实例为 2 vCPU / 1.7 GiB / 40 GiB；当前可用量未知。演示访客禁用上传。仅从指定 Git 提交组装程序发布包，案例和配置分别预置。
