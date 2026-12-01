# 整合核对记录

- 项目 A 的研究入口为 README.md、docs/PROJECT_SPEC.md、docs/EXECUTION_PLAN.md；十二例选取由 experiments/hint_reproduction/canonical_inputs.json 固定。未更改论文计分和原研究结果。
- 项目 B 的 README、前后端、harness、转换器、锁文件和自动化测试均在固定提交核对。团队保有同一提交的十场景媒体，可按原清单逐项恢复。
- 仅索引六种 Apollo 话题；完整 Topic 计数用于检查输入覆盖。冻结研究输出独立于当前诊断。接口、规则与测量口径见 docs/APOLLO.md。
- 本机网络和回环监听需要执行环境授权；依赖安装和本地验收已获准。研究目录只读。当前包共十二套 Apollo 索引和十套道路资产。
- 上游导航固定数量测试和道路档案零值类型检查在开发中发现并修复；保留原测试断言。后端来源限制使用真实 localhost 复验。
- 逐项核对了 33 个 Python 分发包、1 个本地 Python 引擎及 npm 锁中的 230 项。原件、第三方资产、原始模型输出和私有案例包均不进入发布提交。
- GitHub 已接受首个产品提交并将 product-v1 设为默认分支。命令行 HTTPS 缺少凭据、GitHub App 无仓库写权限，发布使用本机已信任的 GitHub SSH 身份和官方 443 端口。未写入或转移任何凭据。
