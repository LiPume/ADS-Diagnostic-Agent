"""Build reproducible V1.0 registration drafts from the product source and actual screenshots."""
from __future__ import annotations

import hashlib
import html
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "private-delivery"
DOCS = ROOT / "docs"
NAME = "基于智能体的自动驾驶故障诊断与可视化分析平台"
FILES = [
    "start.sh",
    "tools/launch.py",
    "tools/nuscenes_assets.py",
    "web/prepare.py",
    "apollo_decode.py",
    "apollo_environment.py",
    "apollo_store.py",
    "apollo_views.py",
    "hint_stl.py",
    "hint_skills.py",
    "hint_agent.py",
    "server/__init__.py",
    "server/model_config.py",
    "server/nuscenes.py",
    "server/history.py",
    "server/cloud.py",
    "server/cloud_import.py",
    "server/demo_session.py",
    "web/src/CaseCredits.tsx",
    "deploy/assets.py",
    "deploy/assets_host.py",
    "server/diagnosis.py",
    "server/app.py",
    "web/src/ProductRoot.tsx",
    "web/src/data.ts",
    "web/src/ModelSettingsModal.tsx",
    "web/src/reportAdapter.ts",
    "web/src/ApolloThreeStage.tsx",
    "web/src/Plots.tsx",
    "web/src/UnifiedTimeline.tsx",
    "web/src/EvidenceChainGraph.tsx",
    "web/src/ApolloCockpitPanels.tsx",
    "web/src/UnifiedReportArchive.tsx",
    "web/src/RoadFrameDiagnosis.tsx",
    "web/src/product.css",
]
STYLE = """
@page { size:A4; margin:0; }
*{box-sizing:border-box}body{margin:0;background:#e5ebe7;color:#172f29;font-family:"PingFang SC","Microsoft YaHei",sans-serif}
.sheet{width:210mm;height:297mm;padding:13mm 15mm 12mm;background:white;break-after:page;position:relative;overflow:hidden}
.sheet:last-child{break-after:auto}.mast{font-size:9pt;border-bottom:1px solid #9aaea3;padding-bottom:2mm;color:#285c48}
footer{position:absolute;bottom:8mm;left:15mm;right:15mm;font-size:8pt;color:#536e64;display:flex;justify-content:space-between}
h1{font-size:20pt;margin:9mm 0 3mm}h2{font-size:18pt;margin:8mm 0 4mm;color:#18503f}p{font-size:10.5pt;line-height:1.65;margin:2mm 0;text-align:justify}
figure{margin:6mm 0 0}figure img{width:100%;height:auto;object-fit:contain;max-height:130mm}figcaption{font-size:9pt;color:#426758;margin-top:2mm}
.source .caption{font:8pt monospace;margin:2mm 0;color:#254740}.listing{font:7.5pt/1.27 "SFMono-Regular",Menlo,"PingFang SC",monospace;color:#15241f}
.row{display:flex;align-items:flex-start;min-height:1.1em}.num{color:#708578;text-align:right;flex:none;width:11mm;padding-right:2mm;font-size:.88em}
.code{white-space:pre-wrap;overflow-wrap:anywhere;flex:1;min-width:0}.row.blank{min-height:1em;line-height:1em}
@media screen{.sheet{margin:8px auto}}
"""
FIGURES = {
    1: ("06-nuscenes.png", "统一工作台「01 / 场景管理」：导入自有日志、示例体验与多源场景筛选库。"),
    2: ("07-model-settings.png", "可视化模型 API 配置中心：OpenAI 兼容接口管理、真实连接测试、本机安全凭据存储与调用记录。"),
    3: ("01-apollo-replay.png", "「02 / 分析工作台」：真实高精地图动态三维重建、目标 #428 预测偏差标尺与联动曲线。"),
    4: ("02-prediction.png", "模块证据分析面板：固定预测版本对比、可调提前量误差及四维时序曲线切换。"),
    5: ("03-receipts.png", "跨模块消费证据链：Prediction → Planning → Control 完整 Protobuf 输入头核实关系。"),
    6: ("05-report.png", "「04 / 诊断报告」：结论优先摘要卡片、实时 STL 安全规约、HINT 六项技能与智能体推理证据。"),
    7: ("04-source.png", "按需原始报文核查弹窗：Record 文件指纹、六话题对齐时钟与全量 Topic 通道计数。"),
}


def write_html(name, body):
    (OUT / name).write_text(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>'
        + NAME
        + " V1.0</title><style>"
        + STYLE
        + "</style><body>"
        + body
        + "</body></html>",
        encoding="utf-8",
    )


def sheet(body, kind, page, total, section=""):
    return (
        f'<section class="sheet {section}"><div class="mast">{NAME} V1.0</div>'
        + body
        + f"<footer><span>{kind}</span><span>{page} / {total}</span></footer></section>"
    )


def manual():
    text = (DOCS / "操作说明.md").read_text(encoding="utf-8")
    sections = text.split("\n## ")[1:]
    pages = []
    for n, chunk in enumerate(sections, 1):
        heading, paragraphs = chunk.split("\n", 1)
        body = "<h2>" + html.escape(heading) + "</h2>"
        body += "".join(
            "<p>" + html.escape(p.strip()) + "</p>"
            for p in paragraphs.strip().split("\n\n")
            if p.strip()
        )
        if n in FIGURES:
            image, caption = FIGURES[n]
            if not (OUT / "screens" / image).is_file():
                raise FileNotFoundError(f"缺少真实截图 {image}，请先运行 node tools/capture.cjs")
            body += f'<figure><img src="screens/{image}"><figcaption>图 {n}　{caption}</figcaption></figure>'
        pages.append(sheet(body, "软件操作说明书 · 产品化验收版", n, len(sections)))
    write_html("软件操作说明书.html", "".join(pages))


def source_pages():
    lines, table = [], []
    for file in FILES:
        data = (ROOT / file).read_bytes()
        source = data.decode("utf-8").splitlines()
        start = len(lines) + 1
        lines += [(file, i, text) for i, text in enumerate(source, 1)]
        table.append(
            (
                file,
                len(source),
                sum(bool(x.strip()) for x in source),
                start,
                len(lines),
                hashlib.sha256(data).hexdigest(),
            )
        )
    header = "文件\t物理行\t非空行\t全程序起始行\t全程序结束行\tSHA256\n"
    (DOCS / "source-manifest.tsv").write_text(
        header + "".join("\t".join(map(str, row)) + "\n" for row in table),
        encoding="utf-8",
    )
    signature = hashlib.sha256((DOCS / "source-manifest.tsv").read_bytes()).hexdigest()
    nonblank = sum(row[2] for row in table)
    count = max(1, nonblank // 50)
    cut_points = [i + 1 for i, row in enumerate(lines) if row[2].strip()]
    cuts = [0] + [cut_points[nonblank * n // count - 1] for n in range(1, count)] + [len(lines)]
    selected = list(range(min(count, 30))) + list(range(max(30, count - 30), count))
    bodies = []
    for n in selected:
        start, end = cuts[n : n + 2]
        a, b = lines[start], lines[end - 1]
        body = (
            f'<div class="caption">原程序第 {n + 1} 页　{a[0]}:{a[1]} ～ {b[0]}:{b[1]}</div>'
            '<div class="listing">'
        )
        for i, (_, _, line) in enumerate(lines[start:end], start + 1):
            body += (
                '<div class="row'
                + (" blank" if not line.strip() else "")
                + '"><span class="num">'
                + str(i)
                + '</span><span class="code">'
                + html.escape(line.expandtabs(4))
                + "</span></div>"
            )
        bodies.append(
            sheet(
                body + "</div>",
                "新增源程序鉴别材料草稿 · 原始连续行",
                len(bodies) + 1,
                len(selected),
                "source",
            )
        )
    write_html("源程序鉴别材料.html", "".join(bodies))
    return len(lines), nonblank, count, len(selected), signature


def main():
    OUT.mkdir(exist_ok=True)
    manual()
    physical, nonempty, pages, selected, signature = source_pages()
    draft = f"""# 软件著作权登记申请表信息草稿

|字段|拟填内容或待核实事项|
|---|---|
|软件全称|{NAME}|
|简称、版本|ADS 故障诊断平台（拟用简称），V1.0|
|拟列第一申请人|杭州电子科技大学，待学校和相关权利人确认|
|其他著作权人、开发方式、权利取得方式|待负责人据职务开发、合作协议、许可与实际贡献填报|
|开发完成日期、首次发表状态及日期、发表地点|待负责人核实。版本号、测试日和 Git 提交时间不能替代这些认定|
|开发环境|本机 macOS arm64，Python 3.12、Node.js 22+、npm、Git、uv、TypeScript、Vite|
|运行环境|macOS / Linux 本地环境与 Chrome 浏览器，FastAPI、React、Three.js、SQLite，本机回环 TCP 端口（5173/8080）。离线模式无需模型服务，智能体模式支持用户自主配置任意 OpenAI 兼容 API|
|编程语言及样式|Python、TypeScript / TSX、Shell、CSS|
|源代码量|本次新增运行程序 {len(FILES)} 个文件，{physical:,} 个物理行，其中 {nonempty:,} 个非空行。未计上游、第三方、测试、登记工具、数据、截图与生成文件。最终申报口径由权利人确认|
|开发目的|构建面向真实自动驾驶工程师的一体化故障诊断工作台，支持自主导入未知 Apollo Record 日志、界面可视化配置大模型 API、执行实时 STL 安全规约与 HINT 多技能推理并生成可回跳三维现场的证据化诊断报告|
|主要功能|统一场景管理与未知 Record 日志导入、可选高精地图与自车尺寸补充、可视化 OpenAI 兼容模型 API 配置中心与真实 Token 用量台账、高精地图动态三维重建与可解释轨迹对比、Prediction→Planning→Control 输入头消费链核实、离线 HINT（实时 STL + 6 项诊断技能）与多轮工具调用智能体诊断、结论优先诊断报告与 JSON 导出|
|技术特点|单一统一四阶段工作台复用持久化 Three.js 场景；API 密钥经由操作系统钥匙串或 0600 本地受保护文件保管，后端代理调用且前端不回显明文；实时定量 STL 监测、6 项可执行 HINT 诊断技能与严格引用校验的工具调用智能体解耦运行，离线与智能体模式界限分明、失败诚实报错不冒充|
|所属应用领域|自动驾驶软件测试、运行日志分析、安全规约监测与智能故障根因定位|
|签章、联系人、证件、开发硬件明细|待项目负责人按学校审批和登记表要求填写|

源文件顺序、每文件 SHA-256 和联合行号见 [源文件清单](source-manifest.tsv)。清单指纹为 `{signature}`。按至少 50 个非空源程序行分页，共 {pages} 页，普通交存样稿取 {selected} 页。页码映射保留原连续行，文档与程序草稿均需在权利范围确定后定稿。

登记材料包括申请表、程序和文档鉴别材料，以及适用的权属证明。软件改编许可、学校排序、文档图页版式及实际申报范围仍须复核。[登记办法](https://www.ncac.gov.cn/xxfb/flfg/bmgz/202410/t20241015_869486.html)
"""
    (DOCS / "申请表草稿.md").write_text(draft, encoding="utf-8")
    print(
        json.dumps(
            dict(
                files=len(FILES),
                physical=physical,
                nonempty=nonempty,
                source_pages=pages,
                selected=selected,
            )
        )
    )


if __name__ == "__main__":
    main()
