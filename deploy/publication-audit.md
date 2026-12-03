# 发布范围与第三方素材核查

核对日期为 2026-12-03。GitHub 返回本仓库已为 PUBLIC、仓库级 licenseInfo 为空。本次部署增量只交付源码、配置模板、测试与说明。完整案例、私有配置、运维密钥及可编辑软著交存包由管理员在 Git 之外管理。将仓库设为可见本身不产生软件再许可权。

## 真实道路案例

Motional 官网完整条款由浏览器渲染，页面列示最近更新为 2021-11-16。除数据或指标元数据另作标注，原数据及派生数据适用 CC BY-NC-SA 4.0 和 Motional 补充条款。逐项核查本机十份 dataset-meta.json 的来源、字段说明与产品清单，均标作 nuScenes mini 的传感器、位姿及标注，未列例外第三方素材。以下十例可用于本次非商业受限在线展示、操作与录屏，可安装其现有转换产物。[官方条款](https://www.nuscenes.org/terms-of-use) · [许可条文](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode.en)

| 产品 ID | 原场景 | 展示名称 |
|---|---|---|
| default | scene-0796 | 城市路口侧向超车 |
| scene-0061 | scene-0061 | 工区左转跟车 |
| scene-0103 | scene-0103 | 人车混流待转 |
| scene-0553 | scene-0553 | 斑马线母婴穿越 |
| scene-0655 | scene-0655 | 停车场行人横穿 |
| scene-0757 | scene-0757 | 繁忙路口公交博弈 |
| scene-0916 | scene-0916 | 停车区人车密集 |
| scene-1077 | scene-1077 | 夜间主干道施工 |
| scene-1094 | scene-1094 | 雨夜行人横穿 |
| scene-1100 | scene-1100 | 低照路口混行 |

展示及分享含此素材的录屏时保留 nuScenes / Motional、原作来源、许可链接和转换说明。CAM_FRONT 图像已编码为视频，点云、标注、位姿经选帧和对时，部分控制量、车道引导线与规划线由产品估算或生成。共享经过改编的数据或其派生素材时沿用相同许可，勿以标识暗示数据方背书。首页的原道路视频同样使用此来源。管理员无需提供原始数据包下载入口。[数据说明](https://www.nuscenes.org/nuscenes)

## Apollo 原始 Record、地图与历史规约

FL4ADS 的 DOI 登记为 Anonymous，档案级许可为 CC BY 4.0。本地下载校验记录中的 HINT.zip 长度为 8,689,239,451 字节，发布者 MD5 与当时验收 MD5 相符。冻结输入清单逐一映射 Record、地图与历史结果。作者框架 README 另有 MIT 声明。Apollo 的 Apache-2.0 适用于相应的 Apollo 代码，不能据此认定任何外部地图都获许可。[FL4ADS](https://doi.org/10.5281/zenodo.19235927) · [DataCite](https://api.datacite.org/dois/10.5281/zenodo.19235927) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · [Apollo 9.0 LICENSE](https://github.com/ApolloAuto/apollo/blob/v9.0.0/LICENSE)

下表依据本机实际冻结清单和解码后的地图头，而非案例名称。对于 Town01 和 Town04，CARLA 0.9.14 明示 CARLA 特有资产使用 CC-BY。五个案例可署名安装其对应道路几何及 FL4ADS 记录。对其他七个，FL4ADS 作者记录可按档案许可使用，独立核查仍缺少特定地图的原始授权出处；项目负责人后续确认的限定用途列于下表。地图头 vendor 字段可由制图工具生成，其值本身不能证明地图权利人。[CARLA 0.9.14 资产许可说明](https://github.com/carla-simulator/carla/blob/0.9.14/README.md#licenses)

| 案例 | 冻结地图 | 地图头 vendor | 完整案例状态 |
|---|---|---|---|
| scene01 | lanechange | ADSV | 负责人确认限导师展示与录屏，原地图许可待核 |
| scene02 | lanechange | ADSV | 同 scene01 |
| scene03 | lanechange | ADSV | 同 scene01 |
| scene04 | merging | MathWorks | 负责人确认限导师展示与录屏，原地图许可待核 |
| scene05 | crossing_yield | ADSV | 负责人确认限导师展示与录屏，原地图许可待核 |
| scene06 | traffic_light | ADSV | 负责人确认限导师展示与录屏，原地图许可待核 |
| scene07 | carla_town01 | VectorZero | 可按 FL4ADS / CARLA 许可安装 |
| scene08 | crossing_stop | ADSV | 负责人确认限导师展示与录屏，原地图许可待核 |
| scene09 | carla_town04 | VectorZero | 可按 FL4ADS / CARLA 许可安装 |
| scene10 | carla_town04 | VectorZero | 可按 FL4ADS / CARLA 许可安装 |
| scene11 | carla_town04 | VectorZero | 可按 FL4ADS / CARLA 许可安装 |
| scene12 | carla_town04 | VectorZero | 可按 FL4ADS / CARLA 许可安装 |

以上七例后经项目负责人明确确认可供本次指定导师非商业操作和录屏，完整 12 个 Apollo 案例均可按该限定范围安装。若扩展为公开下载、公开源码随附数据或公开传播录屏，须另核相应权利；可共用一份涵盖五张地图的既有许可、作者书面说明或发布出处，说明转换几何可供限人远程浏览与录屏。已确认案例保留 Anonymous / FL4ADS、相应 CARLA 署名、来源及“从 Record 建索引、地图投影、窗口监测重算，历史规约另标”说明。

## 上游与软著材料

演示 UI 运行时依赖 Melon1234123/Autodrive 固定提交 50de091。该提交的受控树中没有 LICENSE 或 NOTICE；当前仓库采用外部获取上游并叠加部署适配的方式。已有使用交流由项目负责人报告；仓库内未见明确覆盖首页美术、软件远程展演、界面录制和录屏传播、再分发源码、软著登记的书面范围。正式发布前集中确认这些用途，尤其是 GitHub 已有的界面截图、动画和录屏。Autodrive 的许可与两套案例的数据许可分开记录。[固定上游](https://github.com/Melon1234123/Autodrive/tree/50de09110f7636a1756923258289ee93bf5d4383) · [原始项目权属清单](../docs/权属核查.md)

d801e53 远程历史已经包含 docs/stability/scene03-replay.mp4、docs/assets/scene03-walkthrough.gif、截图和含图 Word 操作说明。这些文件没有由本次部署差异新增。转变用途或申请软著前应保留许可凭证，确定可对外展示的资料范围。历史提交不应随工作树整理被擅自重写。审计时原 docs/source-manifest.tsv 的 29 项中有 24 项与集成树文件摘要不同。须按最终选定版本重新生成鉴别清单，操作说明及验收须标明相应版本和真实验证环境。项目负责人现有 private-delivery/ 中的本地归档不属于本次 Git 推送。

## 待推送内容核查

在集成提交 fe97f03，对 d801e53 可达的 14 个提交、304 个唯一文件对象和当时待推的 10 个提交、68 个唯一新文件对象进行了离线内容检查，同时检查暂存区及 Git 可见工作树。检查涵盖密钥格式、私钥 PEM、令牌与密码赋值、带凭据的连接串、已知演示凭据上下文、DOCX 内部文件及敏感文件名。命中的字符串均经检查为测试哨兵或模拟模型输入。另对 40 项历史独立图像、视频或文档内嵌媒体提取可见文字，并对动画/视频抽帧识别。未发现格式匹配的真实凭据。OCR 为抽查，无法据此排除所有帧或所有未知格式。

现有历史中的 1.12 MB 稳定性录屏与原始实验 Record 有不同用途，但同样受视觉素材授权范围约束。新提交禁止添加案例视频、点云、数据库、备份或私钥。工作树私有目录继续忽略，实际推送前应基于最终暂存内容再检查。
