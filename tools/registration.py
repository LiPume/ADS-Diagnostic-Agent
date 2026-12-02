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
    "start.sh", "tools/launch.py", "tools/nuscenes_assets.py", "web/prepare.py",
    "apollo_decode.py", "apollo_environment.py", "apollo_store.py", "apollo_views.py",
    "server/__init__.py", "server/nuscenes.py", "server/history.py", "server/diagnosis.py", "server/app.py",
    "web/src/ProductRoot.tsx", "web/src/data.ts", "web/src/reportAdapter.ts", "web/src/ApolloThreeStage.tsx",
    "web/src/Plots.tsx", "web/src/UnifiedTimeline.tsx", "web/src/EvidenceChainGraph.tsx",
    "web/src/ApolloCockpitPanels.tsx", "web/src/UnifiedReportArchive.tsx", "web/src/RoadFrameDiagnosis.tsx",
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
    1: ("06-nuscenes.png", "统一驾驶舱「01 / 场景入口」：真实道路前视视频预览与 22 场景分类筛选库。"),
    2: ("04-source.png", "Scene 03 按需核查面板：文件 SHA-256 指纹、六话题对齐时钟与全量 Topic 计数。"),
    3: ("01-apollo-replay.png", "Scene 03「02 / 实时解析」：真实高精地图动态三维重建、目标 #428 偏差标尺与联动图表。"),
    4: ("02-prediction.png", "目标 #428 固定预测版本对比、可调提前量误差及多序列联动测量曲线。"),
    5: ("03-receipts.png", "Prediction → Planning → Control 可交互消费证据链与报文输入头核实状态。"),
    6: ("05-report.png", "统一驾驶舱「04 / 诊断报告」：本地规则结论、冻结 HINT 对照与可回跳三维证据。"),
}


def write_html(name, body):
    (OUT / name).write_text('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>'+NAME+
                            ' V1.0</title><style>'+STYLE+'</style><body>'+body+'</body></html>',encoding="utf-8")


def sheet(body, kind, page, total, section=""):
    return (f'<section class="sheet {section}"><div class="mast">{NAME} V1.0</div>'+body+
            f'<footer><span>{kind}</span><span>{page} / {total}</span></footer></section>')


def manual():
    text = (DOCS / "操作说明.md").read_text()
    sections = text.split("\n## ")[1:]
    pages = []
    for n, chunk in enumerate(sections,1):
        heading, paragraphs = chunk.split("\n",1)
        body = '<h2>'+html.escape(heading)+'</h2>'
        body += ''.join('<p>'+html.escape(p.strip())+'</p>' for p in paragraphs.strip().split("\n\n"))
        if n in FIGURES:
            image, caption = FIGURES[n]
            if not (OUT / "screens" / image).is_file():
                raise FileNotFoundError(f"缺少真实截图 {image}，请先运行 node tools/capture.cjs")
            body += f'<figure><img src="screens/{image}"><figcaption>图 {n}　{caption}</figcaption></figure>'
        pages.append(sheet(body, "软件操作说明书 · 验收版", n, len(sections)))
    write_html("软件操作说明书.html",''.join(pages))


def source_pages():
    lines, table = [], []
    for file in FILES:
        data = (ROOT / file).read_bytes()
        source = data.decode("utf-8").splitlines()
        start = len(lines) + 1
        lines += [(file, i, text) for i,text in enumerate(source,1)]
        table.append((file, len(source), sum(bool(x.strip()) for x in source), start, len(lines), hashlib.sha256(data).hexdigest()))
    header = "文件\t物理行\t非空行\t全程序起始行\t全程序结束行\tSHA256\n"
    (DOCS/"source-manifest.tsv").write_text(header + ''.join('\t'.join(map(str,row))+'\n' for row in table))
    signature = hashlib.sha256((DOCS/"source-manifest.tsv").read_bytes()).hexdigest()
    nonblank = sum(row[2] for row in table)
    count = max(1, nonblank // 50)
    cut_points = [i+1 for i, row in enumerate(lines) if row[2].strip()]
    cuts = [0]+[cut_points[nonblank*n//count-1] for n in range(1,count)]+[len(lines)]
    selected = list(range(min(count,30))) + list(range(max(30,count-30),count))
    bodies = []
    for n in selected:
        start,end = cuts[n:n+2]
        a, b = lines[start], lines[end-1]
        body = f'<div class="caption">原程序第 {n+1} 页　{a[0]}:{a[1]} ～ {b[0]}:{b[1]}</div><div class="listing">'
        for i,(_,_,line) in enumerate(lines[start:end],start+1):
            body += ('<div class="row'+(' blank' if not line.strip() else '')+'"><span class="num">'+
                     str(i)+'</span><span class="code">'+html.escape(line.expandtabs(4))+'</span></div>')
        bodies.append(sheet(body+'</div>', "新增源程序鉴别材料草稿 · 原始连续行",len(bodies)+1,len(selected),"source"))
    write_html("源程序鉴别材料.html",''.join(bodies))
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
|开发环境|本机 macOS arm64，Python 3.12、Node.js、npm、Git、uv、TypeScript、Vite|
|运行环境|验收使用 Apple Silicon Mac、Chrome，FastAPI、React、SQLite，两个本机 TCP 端口。离线模式无需模型服务|
|编程语言及样式|Python、TypeScript / TSX、Shell、CSS|
|源代码量|本次新增运行程序 {len(FILES)} 个文件，{physical:,} 个物理行，其中 {nonempty:,} 个非空行。未计上游、第三方、测试、登记工具、数据、截图与生成文件。最终申报口径由权利人确认|
|开发目的|在同一套四阶段驾驶舱中统一复核真实道路驾驶风险与自动驾驶多模块日志故障，保留从报告直达三维场景与原始消息的可验证证据链|
|主要功能|统一场景库与 Record 导入、真实高精地图动态三维回放、解释性轨迹与净空卡尺、跨模块消费证据链、异步全域诊断、三维证据回跳及报告档案导出|
|技术特点|单一驾驶舱复用四阶段视图与持久 WebGL 三维舞台，核实完整消息输入头消费关系，支持固定预测版本与事后观测对照，严格区分本地规则与历史实验|
|所属应用领域|自动驾驶软件测试、运行日志分析和故障复核|
|签章、联系人、证件、开发硬件明细|待项目负责人按学校审批和登记表要求填写|

源文件顺序、每文件 SHA-256 和联合行号见 [源文件清单](source-manifest.tsv)。清单指纹为 `{signature}`。按至少 50 个非空源程序行分页，共 {pages} 页，普通交存样稿取 {selected} 页。页码映射保留原连续行，文档与程序草稿均需在权利范围确定后定稿。

登记材料包括申请表、程序和文档鉴别材料，以及适用的权属证明。软件改编许可、学校排序、文档图页版式及实际申报范围仍须复核。[登记办法](https://www.ncac.gov.cn/xxfb/flfg/bmgz/202410/t20241015_869486.html)
"""
    (DOCS/"申请表草稿.md").write_text(draft)
    print(json.dumps(dict(files=len(FILES), physical=physical, nonempty=nonempty, source_pages=pages, selected=selected)))


if __name__=="__main__":
    main()
