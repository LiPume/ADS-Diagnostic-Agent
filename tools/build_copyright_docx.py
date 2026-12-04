"""Generate submission-ready Software Copyright Word Manual (.docx) using pure Python stdlib OOXML."""
from __future__ import annotations

import struct
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "docs/assets"
STABILITY = ROOT / "docs/stability"
OUT_DELIVERY = ROOT / "private-delivery/软件操作说明书.docx"

SOFTWARE_NAME = "基于智能体的自动驾驶故障诊断与可视化分析平台"
SOFTWARE_SHORT = "智驾卫士（DriveGuard）V1.0"

# EMU constants: 1 cm = 360000 EMU; A4 width = 21 cm, margins = 2.4 cm -> usable width = 16.2 cm
EMU_PER_CM = 360000
MAX_IMG_W_CM = 15.8
MAX_IMG_H_CM = 10.6


def png_dimensions(path: Path) -> tuple[int, int]:
    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"Not a valid PNG file: {path}")
    w, h = struct.unpack(">II", data[16:24])
    return int(w), int(h)


class DocxBuilder:
    def __init__(self) -> None:
        self.body_parts: list[str] = []
        self.images: list[tuple[str, Path]] = []  # (rId, path)
        self._docpr_id = 1

    def _next_rid(self, path: Path) -> str:
        rid = f"rIdImg{len(self.images) + 1}"
        self.images.append((rid, path))
        return rid

    def page_break(self) -> None:
        self.body_parts.append('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')

    def spacer(self, pts: int = 12) -> None:
        self.body_parts.append(
            f'<w:p><w:pPr><w:spacing w:before="{pts * 20}" w:after="0"/></w:pPr></w:p>'
        )

    def cover(self) -> None:
        self.spacer(54)
        self.body_parts.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="160"/></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:b/><w:color w:val="135D4E"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>'
            '<w:t>计算机软件著作权登记鉴别材料</w:t></w:r></w:p>'
        )
        self.body_parts.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="240"/>'
            '<w:pBdr><w:bottom w:val="single" w:sz="18" w:space="12" w:color="135D4E"/></w:pBdr></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:b/><w:color w:val="102420"/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr>'
            f"<w:t>{escape(SOFTWARE_NAME)}</w:t></w:r></w:p>"
        )
        self.body_parts.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="180" w:after="120"/></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:b/><w:color w:val="285C48"/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr>'
            "<w:t>软件操作说明书（V1.0 产品化版）</w:t></w:r></w:p>"
        )
        self.body_parts.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="420"/></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="456159"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>'
            f"<w:t>软件简称：{escape(SOFTWARE_SHORT)}</w:t></w:r></w:p>"
        )
        self.table(
            ["登记信息项", "内容说明"],
            [
                ["软件全称", SOFTWARE_NAME],
                ["版本号", "V1.0（支持本地开发与香港演示）"],
                ["软件定位", "供自动驾驶研发人员在本机实验、导师在浏览器内操作的故障诊断与三维可视化工作台"],
                ["核心算法与能力", "未知 Apollo Record 流式解析、高精地图 Three.js 动态三维重建、实时定量 STL 安全规约（8 项）、可执行 HINT 诊断技能（6 项）、可视化 OpenAI 兼容 API 配置中心及多轮工具调用智能体"],
                ["运行环境", "macOS / Linux 本地运行环境与香港 HTTPS 演示环境，Python 3.12（FastAPI + SQLite + Shapely）、Node.js 22+（React + TypeScript + Three.js）、Chrome 浏览器"],
                ["安全与诚实性设计", "本机系统钥匙串 / 0600 文件保护 API 密钥；离线诊断与智能体诊断严格分离；无地图、缺外形或 API 失败时按证据覆盖范围提示缺失或失败"],
            ],
            col_widths=(3200, 6000),
        )
        self.page_break()

    def h1(self, text: str) -> None:
        self.body_parts.append(
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:keepNext/>'
            '<w:spacing w:before="280" w:after="140"/>'
            '<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="4" w:color="B9D2C7"/></w:pBdr></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:b/><w:color w:val="135D4E"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr>'
            f"<w:t>{escape(text)}</w:t></w:r></w:p>"
        )

    def h2(self, text: str) -> None:
        self.body_parts.append(
            '<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:keepNext/>'
            '<w:spacing w:before="200" w:after="100"/></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:b/><w:color w:val="1A4239"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>'
            f"<w:t>{escape(text)}</w:t></w:r></w:p>"
        )

    def p(self, text: str, *, bold_prefix: str = "", indent: bool = True) -> None:
        ind = '<w:ind w:firstLineChars="200" w:firstLine="420"/>' if indent else ""
        runs = []
        if bold_prefix:
            runs.append(
                '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
                '<w:b/><w:color w:val="102420"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>'
                f'<w:t xml:space="preserve">{escape(bold_prefix)}</w:t></w:r>'
            )
        runs.append(
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="1E352F"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>'
            f'<w:t xml:space="preserve">{escape(text)}</w:t></w:r>'
        )
        self.body_parts.append(
            f'<w:p><w:pPr><w:jc w:val="both"/><w:spacing w:before="40" w:after="100" w:line="320" w:lineRule="auto"/>{ind}</w:pPr>'
            + "".join(runs)
            + "</w:p>"
        )

    def bullet(self, lead: str, text: str) -> None:
        self.body_parts.append(
            '<w:p><w:pPr><w:jc w:val="both"/><w:ind w:left="360" w:hanging="240"/>'
            '<w:spacing w:before="30" w:after="70" w:line="300" w:lineRule="auto"/></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:b/><w:color w:val="135D4E"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>'
            f'<w:t xml:space="preserve">•  {escape(lead)}</w:t></w:r>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="1E352F"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>'
            f'<w:t xml:space="preserve">{escape(text)}</w:t></w:r></w:p>'
        )

    def figure(self, img_path: Path, caption: str) -> None:
        if not img_path.is_file():
            raise FileNotFoundError(f"Missing figure image: {img_path}")
        w_px, h_px = png_dimensions(img_path)
        aspect = h_px / max(1, w_px)
        w_cm = MAX_IMG_W_CM
        h_cm = w_cm * aspect
        if h_cm > MAX_IMG_H_CM:
            h_cm = MAX_IMG_H_CM
            w_cm = h_cm / max(0.01, aspect)
        cx = int(round(w_cm * EMU_PER_CM))
        cy = int(round(h_cm * EMU_PER_CM))
        rid = self._next_rid(img_path)
        docpr_id = self._docpr_id
        self._docpr_id += 1
        img_name = escape(img_path.name)

        self.body_parts.append(
            f'<w:p><w:pPr><w:jc w:val="center"/><w:keepNext/><w:spacing w:before="120" w:after="60"/></w:pPr>'
            "<w:r><w:drawing>"
            '<wp:inline distT="0" distB="0" distL="0" distR="0">'
            f'<wp:extent cx="{cx}" cy="{cy}"/>'
            '<wp:effectExtent l="0" t="0" r="0" b="0"/>'
            f'<wp:docPr id="{docpr_id}" name="{img_name}"/>'
            "<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect=\"1\"/></wp:cNvGraphicFramePr>"
            '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            "<pic:pic>"
            f'<pic:nvPicPr><pic:cNvPr id="{docpr_id + 1000}" name="{img_name}"/><pic:cNvPicPr/></pic:nvPicPr>'
            f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
            f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
            '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
            '<a:ln w="6350"><a:solidFill><a:srgbClr val="C5D8CF"/></a:solidFill></a:ln>'
            "</pic:spPr>"
            "</pic:pic></a:graphicData></a:graphic>"
            "</wp:inline></w:drawing></w:r></w:p>"
        )
        self.body_parts.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="20" w:after="160"/></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="456159"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>'
            f"<w:t>{escape(caption)}</w:t></w:r></w:p>"
        )

    def table(self, headers: list[str], rows: list[list[str]], col_widths: tuple[int, ...] | None = None) -> None:
        ncols = len(headers)
        if col_widths is None:
            w = int(9200 / ncols)
            col_widths = tuple([w] * ncols)
        grid = "".join(f'<w:gridCol w:w="{w}"/>' for w in col_widths)

        def cell(text: str, width: int, is_header: bool = False) -> str:
            shd = '<w:shd w:val="clear" w:color="auto" w:fill="E8F3EE"/>' if is_header else ""
            bold = "<w:b/>" if is_header else ""
            color = "135D4E" if is_header else "1E352F"
            return (
                f'<w:tc><w:tcPr><w:tcW w:w="{width}" w:type="dxa"/>{shd}'
                '<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/>'
                '<w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar>'
                "<w:vAlign w:val=\"center\"/></w:tcPr>"
                '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="260" w:lineRule="auto"/></w:pPr>'
                '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
                f'{bold}<w:color w:val="{color}"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr>'
                f"<w:t>{escape(text)}</w:t></w:r></w:p></w:tc>"
            )

        trs = [
            "<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>"
            + "".join(cell(h, col_widths[i], True) for i, h in enumerate(headers))
            + "</w:tr>"
        ]
        for row in rows:
            trs.append(
                "<w:tr><w:trPr><w:cantSplit/></w:trPr>"
                + "".join(cell(val, col_widths[i], False) for i, val in enumerate(row))
                + "</w:tr>"
            )

        self.body_parts.append(
            "<w:tbl><w:tblPr>"
            '<w:tblW w:w="9200" w:type="dxa"/>'
            '<w:jc w:val="center"/>'
            "<w:tblBorders>"
            '<w:top w:val="single" w:sz="6" w:space="0" w:color="9AB7A8"/>'
            '<w:bottom w:val="single" w:sz="6" w:space="0" w:color="9AB7A8"/>'
            '<w:left w:val="single" w:sz="4" w:space="0" w:color="C5D8CF"/>'
            '<w:right w:val="single" w:sz="4" w:space="0" w:color="C5D8CF"/>'
            '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="D5E3DB"/>'
            '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="D5E3DB"/>'
            "</w:tblBorders>"
            "</w:tblPr>"
            f"<w:tblGrid>{grid}</w:tblGrid>"
            + "".join(trs)
            + "</w:tbl>"
        )
        self.spacer(6)

    def write(self, target: Path) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        content_types = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Default Extension="png" ContentType="image/png"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
            '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
            "</Types>"
        )
        root_rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            "</Relationships>"
        )
        doc_rels_items = [
            '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
            '<Relationship Id="rIdHdr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>',
            '<Relationship Id="rIdFtr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>',
        ]
        for idx, (rid, _) in enumerate(self.images, 1):
            doc_rels_items.append(
                f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image{idx}.png"/>'
            )
        doc_rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + "".join(doc_rels_items)
            + "</Relationships>"
        )
        styles_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
            '<w:name w:val="Normal"/>'
            '<w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:sz w:val="21"/><w:szCs w:val="21"/><w:color w:val="1E352F"/></w:rPr>'
            "</w:style>"
            '<w:style w:type="paragraph" w:styleId="Heading1">'
            '<w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'
            '<w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr>'
            '<w:rPr><w:b/><w:sz w:val="30"/><w:color w:val="135D4E"/></w:rPr>'
            "</w:style>"
            '<w:style w:type="paragraph" w:styleId="Heading2">'
            '<w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'
            '<w:pPr><w:keepNext/><w:outlineLvl w:val="1"/></w:pPr>'
            '<w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="1A4239"/></w:rPr>'
            "</w:style>"
            "</w:styles>"
        )
        header_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:p><w:pPr><w:jc w:val="right"/>'
            '<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="B9D2C7"/></w:pBdr></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="4F6B63"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr>'
            f"<w:t>{escape(SOFTWARE_NAME)} V1.0 — 软件操作说明书</w:t></w:r></w:p></w:hdr>"
        )
        footer_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:p><w:pPr><w:jc w:val="center"/>'
            '<w:pBdr><w:top w:val="single" w:sz="4" w:space="4" w:color="D5E3DB"/></w:pBdr></w:pPr>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="4F6B63"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t xml:space="preserve">第 </w:t></w:r>'
            '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
            '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
            '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
            '<w:r><w:t>1</w:t></w:r>'
            '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="4F6B63"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t xml:space="preserve"> 页 / 共 </w:t></w:r>'
            '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
            '<w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r>'
            '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
            '<w:r><w:t>1</w:t></w:r>'
            '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
            '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="HarmonyOS Sans SC" w:hAnsi="Calibri"/>'
            '<w:color w:val="4F6B63"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr><w:t xml:space="preserve"> 页</w:t></w:r>'
            "</w:p></w:ftr>"
        )
        document_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
            'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            "<w:body>"
            + "".join(self.body_parts)
            + "<w:sectPr>"
            '<w:headerReference w:type="default" r:id="rIdHdr1"/>'
            '<w:footerReference w:type="default" r:id="rIdFtr1"/>'
            '<w:pgSz w:w="11906" w:h="16838"/>'
            '<w:pgMar w:top="1360" w:right="1360" w:bottom="1360" w:left="1360" w:header="720" w:footer="720" w:gutter="0"/>'
            "<w:titlePg/>"
            "</w:sectPr>"
            "</w:body></w:document>"
        )

        with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("[Content_Types].xml", content_types)
            zf.writestr("_rels/.rels", root_rels)
            zf.writestr("word/_rels/document.xml.rels", doc_rels)
            zf.writestr("word/styles.xml", styles_xml)
            zf.writestr("word/header1.xml", header_xml)
            zf.writestr("word/footer1.xml", footer_xml)
            zf.writestr("word/document.xml", document_xml)
            for idx, (_, img_path) in enumerate(self.images, 1):
                zf.write(img_path, f"word/media/image{idx}.png")


def build_manual() -> DocxBuilder:
    doc = DocxBuilder()
    doc.cover()

    # Chapter 1
    doc.h1("第 1 章　软件概述与体系架构")
    doc.h2("1.1 编写目的与适用对象")
    doc.p(
        "本操作说明书面向自动驾驶算法工程师、系统测试与故障分析人员，以及软件著作权登记审查专家，详细阐述"
        "「基于智能体的自动驾驶故障诊断与可视化分析平台 V1.0（智驾卫士 DriveGuard）」的设计架构、安装部署流程、"
        "可视化大模型配置方式、未知运行日志导入分析、HINT 故障诊断算法执行机制及端到端实测验收结果。"
    )
    doc.h2("1.2 总体架构与核心功能模块")
    doc.p(
        "平台采用前后端分离的本地化单机服务架构，以统一四阶段工作台（01 场景管理 → 02 分析工作台 → 03 智能体诊断 → 04 诊断报告）"
        "加全局「模型与系统设置」配置中心作为唯一用户界面。同一套工作台兼容用户导入的支持话题的外部 Apollo Cyber RT .record 日志、"
        "内置 Apollo 仿真故障示例与 nuScenes 真实道路多模态场景，消除多套割裂工具间的切换成本。"
    )
    doc.table(
        ["核心子系统", "主要技术组件", "核心功能与产品价值"],
        [
            ["01 场景管理与日志导入", "apollo_decode.py、apollo_store.py、SceneEntryScreen", "支持流式上传并异步解码支持话题的外部 Apollo .record 日志，提供用户导入/仿真示例/真实道路分类筛选、场景预览与诊断计数。"],
            ["02 三维分析与证据工作台", "ApolloThreeStage.tsx、apollo_environment.py、apollo_views.py、EvidenceChainGraph.tsx", "基于持久化 Three.js 场景回放定位与感知记录，支持四类语义轨迹、预测版本固定对比、两车安全车距标尺与完整跨模块消费链核实。"],
            ["03 HINT 故障诊断引擎", "hint_stl.py、hint_skills.py、hint_agent.py、server/diagnosis.py", "实时定量 STL 安全规约监测（8 项规则）+ 6 项可执行 HINT 诊断技能 + 多轮工具调用大模型智能体，支持离线与智能体严格分流。"],
            ["04 结论优先诊断报告与档案", "reportAdapter.ts、ApolloCockpitPanels.tsx、server/history.py", "首屏直观呈现疑似根因、模型自评和规约 状态与可回放证据，折叠收纳技术明细，支持点击证据一键跳回三维现场与 JSON 导出。"],
            ["可视化模型 API 配置中心", "server/model_config.py、ModelSettingsModal.tsx", "图形界面自主配置任意 OpenAI 兼容 API（多配置 CRUD、真实连接测试、macOS 钥匙串/0600 凭据存储与真实 Token 用量台账）。"],
        ],
        col_widths=(2100, 2600, 4500),
    )

    doc.page_break()
    doc.h2("1.3 运行软硬件环境")
    doc.table(
        ["环境维度", "推荐与实测验收配置"],
        [
            ["操作系统", "macOS arm64 / x86_64 或主流 Linux（支持 POSIX 文件锁）"],
            ["硬件要求", "8 GB 及以上内存，支持 WebGL 的常规集成或独立显卡，预留 ≥ 2 GB 磁盘缓存空间"],
            ["后端运行环境", "Python 3.12（FastAPI、Uvicorn、Pydantic、SQLite、Shapely、NumPy、cyber-record、openai SDK）"],
            ["前端与浏览器", "Node.js 22.13+、React 19、TypeScript 5、Vite 7、Three.js；Chrome 浏览器（推荐 1440×900 或 1920×1080 分辨率）"],
            ["网络与凭据依赖", "离线诊断全程零外部网络依赖；启用智能体诊断时仅由本机后端直连用户自行配置的 OpenAI 兼容服务地址"],
        ],
        col_widths=(2400, 6800),
    )

    # Chapter 2
    doc.h1("第 2 章　安装启动与本机数据管理")
    doc.h2("2.1 一键启动服务")
    doc.p(
        "在软件根目录执行启动脚本 ./start.sh 即可自动装配或复用 Python 虚拟环境与前端依赖，并在本机回环地址拉起后端 API 服务"
        "（默认端口 8080）与前端工作台服务（默认端口 5173）。本版本彻底移除了必须在终端配置 OPENAI_API_KEY 环境变量的前置门槛，"
        "用户无需打开配置文件即可直接启动使用。"
    )
    doc.bullet("直达工作台地址：", "http://127.0.0.1:5173/?cockpit=1（产品展示首页为 http://127.0.0.1:5173/）。")
    doc.bullet("后台接口文档：", "http://127.0.0.1:8080/docs（OpenAPI / Swagger 交互文档）。")
    doc.bullet("优雅停止服务：", "在启动终端按 Ctrl-C 即可同步回收前后端子进程，不影响本机已保存的模型配置与诊断报告。")

    doc.h2("2.2 本机持久化目录说明")
    doc.table(
        ["数据内容", "默认本机路径", "持久化与隔离特性"],
        [
            ["Apollo SQLite 索引与自定义地图", ".local/apollo/", "按场景 ID 独立缓存，支持导入后跨重启复用"],
            ["模型配置、调用台账与系统设置", ".local/server/model_config.sqlite3", "仅存元数据与脱敏密钥提示，绝不写入明文 API Key"],
            ["API 密钥安全存储", "macOS 系统钥匙串（或 .local/server/.secrets.json，权限 0600）", "仅限当前本机读取，位于 .gitignore，不随仓库分发"],
            ["诊断报告历史档案库", ".local/server/reports.sqlite3", "每次完成离线或智能体诊断自动归档，支持随时重开与导出 JSON"],
            ["用户上传的原始日志", ".local/server/imports/", "流式落盘校验 Cyber RT 头，默认支持最大 8 GiB 单文件"],
        ],
        col_widths=(2400, 3200, 3600),
    )

    doc.h2("2.3 香港演示与录屏")
    doc.p("访问 https://8.217.211.34/driveguard/。首页介绍可直接滚动浏览；点击「进入工作台」后输入项目负责人单独提供的密码。浏览器登录有效期为 12 小时。录屏可在登录后开始，推荐分辨率为 1440×900 或 1920×1080。")
    doc.p("香港工作台使用服务器预配置模型。每次允许 1 个付费任务，每任务最多 6 次模型调用、合计 8,192 输出 Token，每日最多 40 次。浏览场景、拖动时间轴、运行 HINT 离线诊断或刷新页面均不消耗模型调用额度。以下本机的自定义模型设置仅供本地开发使用。")
    doc.p("在线上传单文件上限为 8 MiB，预装案例由管理员独立安装。请选择获准展示的资料；共享工作台内的报告和上传内容由同一批演示人员访问。录制含第三方素材的视频时保留工作台内的数据来源和许可说明。")

    # Chapter 3
    doc.h1("第 3 章　场景管理与未知自动驾驶日志导入")
    doc.h2("3.1 主入口布局与多源筛选")
    doc.p(
        "进入「01 / 场景管理」后，左侧为高清交互式三维场景预览（或真实道路前视视频），右侧为统一场景库面板。"
        "顶部以主次分明的双操作按钮突出「导入我的日志」与「体验示例案例」，其下方提供「全部」「用户导入」「仿真示例」「真实道路」"
        "四类筛选标签。每条场景列表项清晰展示来源徽章、时长及历史已诊断次数，用户导入的日志自动置顶以便快速定位。"
    )
    doc.figure(
        ASSETS / "cockpit-entry.png",
        "图 1　「01 / 场景管理」主界面：左侧实时三维预览，右侧突出「导入我的日志」与「体验示例案例」及多源场景库",
    )

    doc.h2("3.2 未知 Apollo .record 日志导入与零硬编码处理")
    doc.p(
        "用户点击「导入我的日志」后选择本机任意 .record 文件，前端以二进制流方式上传至 POST /api/v1/imports。"
        "后端首先校验 Cyber RT 容器文件头（损坏或非 Record 格式文件立即返回 422 错误提示，防止崩溃），随后异步解码定位、底盘、"
        "感知障碍物、预测轨迹、规划轨迹、控制指令及可选红绿灯信号并建立 SQLite 索引。整个解码、重建与诊断过程零场景名硬编码，"
        "即便完全不装入内置示例案例包，未知外部日志也可独立完成三维回放、STL 规约监测与智能体故障诊断。"
    )

    # Chapter 4
    doc.h1("第 4 章　可视化模型 API 配置中心与调用台账")
    doc.h2("4.1 全局入口与多配置管理")
    doc.p(
        "页面顶部全局导航栏右侧常驻「模型配置」状态胶囊：未配置时醒目显示琥珀色「配置模型」入口，配置连通后切换为绿色指示灯与当前生效模型名"
        "（如 deepseek-chat）。点击即可打开「模型与系统设置」弹窗。系统支持用户自由添加、修改、切换与删除任意 OpenAI 兼容服务商配置"
        "（内置 DeepSeek、OpenAI 与本地 OpenAI 兼容服务地址快捷模板，不绑定任何单一供应商），并将超时时间与最大输出 Token 收纳于折叠高级区。"
    )
    doc.figure(
        ASSETS / "model-settings.png",
        "图 2　模型配置界面的历史示例，整改版新增独立的工具调用核验按钮",
    )

    doc.h2("4.2 真实连接测试与密钥安全策略")
    doc.p(
        "保存配置时，macOS 优先使用本机钥匙串。文件降级采用仅当前用户可读写的权限。非回环服务地址使用 HTTPS。"
        "点击「测试连接」可验证常规响应，再点「测试工具调用」验证模型是否返回约定的函数及参数。两项实测分别显示耗时与用量。"
        "外部模型会收到所选诊断窗口的摘要和工具结果。已启动的任务继续使用其启动时的模型配置。"
    )

    doc.h2("4.3 真实调用记录台账与系统参数设置")
    doc.p(
        "切换至「调用记录」页签，可查阅累计调用次数、成败统计、输入/输出 Token 总量及逐次请求耗时与状态，服务商缺报用量时，该项显示未知。切换至「诊断与系统设置」页签，可自定义预测误差阈值、控制速度差阈值、智能体最大推理步数，以及外部导入日志"
        "可选的默认自车外形尺寸（长、宽、后轴偏置），并核对本机数据存储目录。"
    )
    doc.figure(
        ASSETS / "model-usage.png",
        "图 3　「调用记录」页签：真实统计连接测试与多轮智能体诊断的调用次数、输入/输出 Token 与毫秒级耗时",
    )
    doc.figure(
        ASSETS / "model-system-settings.png",
        "图 4　「诊断与系统设置」页签：可视化配置诊断阈值、导入日志默认车体外形与查看本机存储路径",
    )

    # Chapter 5
    doc.h1("第 5 章　三维分析工作台与跨模块证据链核验")
    doc.h2("5.1 高精地图动态三维重建与可解释轨迹")
    doc.p(
        "切换至「02 / 分析工作台」后，左侧由持久化 Three.js 引擎逐帧渲染真实高精地图道路拓扑与自车、周边障碍物三维运动"
        "（无地图外部日志诚实显示 10m 尺度网格，并可在模块面板点击「地图 / 车体」按需上传 HD Map JSON 或补充自车尺寸）。"
        "视口支持跟随、斜视 3D、正上 BEV 视角切换，自由拖拽缩放与一键聚焦目标，并将四类轨迹清晰区分：自车历史轨迹（青蓝渐隐带）、"
        "自车规划轨迹（高亮青色走廊）、目标预测轨迹（琥珀色概率丝带）与目标事后实测轨迹（翠绿色虚线并标注「事后观测对照」）。"
    )
    doc.p(
        "车辆旁保留识别编号和测量线，固定信息栏显示目标状态、车距及决策。速度统一显示 km/h，距离保留两位小数。暂停或拖动时按所选时刻核对。"
        "在右侧中部「模块证据分析」面板中，通过单行页签「预测」「规划」「控制」「证据链」快速切换核查维度。以 Scene 03 目标 #428 为例，"
        "点击「固定当前预测版本」并设定提前量 +3.0s，三维画面将在同一未来时刻同步绘出预测线框车、事后实测线框车与红色偏差连接带"
        "（+3.0s 误差 46.38 m），下方「时序曲线」面板同步支持预测误差、车距、车速与二维车距图联动查看，对空值严格断线不补零。"
    )
    doc.figure(
        STABILITY / "chrome-1440-live.png",
        "图 5　整改版分析工作台，三维视口与固定位置的实时控件",
    )

    doc.h2("5.2 跨模块输入头消费链与按需原始报文核查")
    doc.p(
        "切至「证据链」页签后，系统展示 Prediction → Planning → Control 三节点可交互拓扑，支持「预测顺向消费链」与「当前控制反查链」"
        "两种追溯方向。三个模块与连线常驻，状态文字和操作按钮各占一行。正常采样间隙、缺失引用、证据不足与已核实异常分别提示。"
        "有完整匹配项时可跳到对应时刻，暂停后逐条查看实际发送与消费的消息。"
        "点击任意节点上的「原始报文」按钮，可按需打开技术核查弹窗查阅文件 SHA-256 指纹、结构化 JSON 字段、六话题对齐时钟与全量 Topic 计数。"
    )
    doc.figure(
        ASSETS / "apollo-evidence.png",
        "图 6　历史版本的消息引用示例， Prediction #10081 → Planning #3838 → Control #48969 完整输入头消费关系",
    )
    doc.figure(
        ASSETS / "apollo-raw-modal.png",
        "图 7　按需「原始报文与场景数据详情」弹窗：核对文件 SHA-256 指纹、当前游标 JSON 字段与全量 Topic 计数",
    )

    # Chapter 6
    doc.h1("第 6 章　HINT 故障诊断引擎与智能体诊断控制台")
    doc.h2("6.1 模式分离与实时步骤进度监控")
    doc.p(
        "进入「03 / 智能体诊断」后，左侧保持同源三维核验视口与联动时间轴，右上方呈现跨模块消费证据链，右下方为「故障诊断控制台」。"
        "控制台提供清晰的分段开关切换「离线诊断」与「智能体诊断」，直接展示当前模型连接状态（未配置 / 已配置 / 连接成功 / 连接失败）"
        "与快捷管理按钮。启动诊断后，界面实时轮询展示后端 6 阶段真实执行步骤（数据检查 → 规约监测 → 异常检测 → 证据分析 → 根因推理 → 报告生成）"
        "及可折叠工具调用明细。"
    )
    doc.p(
        "工具读取当前场景原始记录后，后端为新观测分配证据编号。报告可回跳至对应时间与消息。"
        "根因判断及主要传播环节须引用适用场景、时间窗、目标和模块的证据。证据不足可返回未知；调用失败时，控制台显示失败原因。"
    )
    doc.figure(
        STABILITY / "chrome-1440-diagnosis.png",
        "图 8　整改版智能体诊断，右侧为模块消息链、状态栏及诊断控制台",
    )

    doc.h2("6.2 可执行实时 STL 安全规约与 HINT 六项诊断技能")
    doc.p(
        "8 项实时规约读取当前 Record；19 项历史规约另存于研究档案。通过、违反、未知与不适用分别列出。"
        "缺失速度、过期目标或不完整的未来时域可导致未知。红灯检查依据同一信号灯及实际越线运动，定义见《STL规约核验》。"
        "6 项 HINT 技能分别检查预测保真度、输出完整性、预警时效性、规划可行性、控制一致性和跨模块归因。"
    )
    doc.table(
        ["算法层级", "模块 / 规则标识", "实时可执行核验逻辑与门控条件"],
        [
            ["实时 STL 规约", "NO_COLLISION / NO_STUCK", "以车体外形核验最近净空，以有效速度和未来恢复窗口核验停滞。"],
            ["实时 STL 规约", "SAFE_LANE_CHANGE / OBSTACLE_NUDGE", "以定位横移近似变道，结合目标净空、前方目标与未来车速检查避让。"],
            ["实时 STL 规约", "SAFE_MERGE / NO_STOP_IN_JUNCTION / 红灯与停牌合规", "结合路口/汇入区/停止线几何与可选 /apollo/perception/traffic_light 话题实时评估（缺对应信号或地图时标为不适用）。"],
            ["HINT 技能 1–3", "prediction-fidelity / output-integrity / timeliness", "全帧扫描 +1s/+3s 预测中心误差、静态标志与实测车速矛盾、概率和异常、priority=IGNORE 轨迹污染以及规约违反前预警提前量。"],
            ["HINT 技能 4–5", "planning-feasibility / control-compliance", "核查 PLANNING_ERROR 空轨迹、E-STOP 急停、STOP 决策高频抖动、控制参考速度/横向误差及低速/空轨迹门控。"],
            ["HINT 技能 6", "attribution-gating", "综合上游消费链核实状态与各模块异常门控，区分源头性缺陷与下游传播症状；智能体模式下进一步通过多轮工具调用复核。"],
        ],
        col_widths=(1700, 2900, 4600),
    )

    # Chapter 7
    doc.h1("第 7 章　结论优先诊断报告、证据回跳与报告档案")
    doc.h2("7.1 结论优先布局与按需展开技术明细")
    doc.p(
        "诊断完成后界面自动平滑跳转至「04 / 诊断报告」。首屏顶部采用四张高对比度核心摘要卡片，一眼呈现「疑似排查模块与模型自评」、"
        "「诊断模式与所用模型」、「实时 STL 安全规约状态（若存在违反则提供一键跳至首次违反时刻按钮）」与「可回放日志证据数量」，"
        "紧接简洁执行结论、多维风险评分与优先发现。全部详细技术数据默认收纳在四个折叠面板中按需展开：实时 STL 逐条鲁棒度表、"
        "HINT 六项诊断技能判定卡片、智能体多轮推理轨迹与真实 Token 用量，以及只读参考的历史研究档案对照（绝不参与本次实时诊断）。"
    )
    doc.figure(
        ASSETS / "apollo-report.png",
        "图 9　历史报告界面示例，结论优先核心摘要卡片、执行结论、优先发现与右侧联动三维证据预览",
    )
    doc.figure(
        ASSETS / "apollo-report-details.png",
        "图 10　历史报告明细示例，呈现 HINT 六项技能逐项判定卡片、智能体推理过程、工具调用耗时与真实 Token 消耗",
    )

    doc.h2("7.2 证据一键回跳三维现场与报告持久化档案")
    doc.p(
        "点击报告右侧证据列表中的任意证据（例如 Scene 03 在 15.47s 检出的目标 #428 预测中心偏离 49.23 m 证据），内嵌三维预览窗立即跳至"
        "对应时刻并框入偏差矢量；点击顶栏「返回分析工作台」即可携带完整时间窗、焦点目标与误差图层返回「02 / 分析工作台」深度核验。"
        "顶栏「导出 JSON」可下载含完整 STL、HINT 技能、工具调用轨迹与证据时间戳的机器可读报告，点击「报告档案」可在重启后随时重开历史报告。"
    )

    # Chapter 8
    doc.h1("第 8 章　异常处理、客观边界与实测验收汇总")
    doc.h2("8.1 常见异常与系统保护机制")
    doc.table(
        ["异常场景", "系统处理策略与用户提示"],
        [
            ["上传非 Cyber RT 或损坏文件", "导入接口在校验文件头阶段同步拦截并返回 HTTP 422「无法识别 Record 文件头」，不污染场景库。"],
            ["API Key 无效或权限不足", "测试连接与智能体诊断均准确分类为 auth_error，提示「API Key 无效或未授权，请在模型配置中核对密钥」。"],
            ["模型名称不存在或账户余额不足", "分类为 model_not_found / quota_exceeded 并明确展示具体中文提示；智能体任务诚实标记失败且绝不伪装规则输出。"],
            ["外部日志缺少高精地图 / 外形 / 信号灯", "自动降级为 10m 尺度三维网格；车距与地图/红绿灯类安全规约显式标注「暂不可算」或「不适用」，其余模块诊断正常完成。"],
            ["模型返回非法 JSON 或虚构证据 ID", "后端验证输出结构、证据编号、场景、窗口及模块支持关系。拒收无依据归因，并保留实际工具调用记录。"],
        ],
        col_widths=(3000, 6200),
    )

    doc.h2("8.2 整改版实测与历史记录")
    doc.p(
        "本轮的规约结果按实际索引和当前时间窗重算。测试输入、浏览器实测与未完成项以随附《项目验收》为准。"
        "图 5 与图 8 来自本轮浏览器运行，其他图保留原手册的界面操作示例。"
    )
    doc.table(
        ["核验内容", "实测记录"],
        [
            ["12 个内置 Apollo 场景", "逐一执行全窗 8 项检查并核对各场景 19 项历史名称。Scene 04 保留安全汇入、防碰撞两条不同违反。"],
            ["数据与时间边界", "本轮测试覆盖缺失及过期消息、显式零、已观测空目标列表、窗口边界、同灯红灯越线及两个采样间的换灯。"],
            ["模型能力探测", "本轮 deepseek-chat 常规连接与工具探测分别收到有效响应。服务商分别报告 11 与 282 个总 Token。该结果只衡量这两次请求。"],
            ["本轮模型诊断", "Scene 03 的真实模型发起五次日志工具调用。返回结果的因果链起点与所报根因不一致，后端拒收，未生成报告。"],
            ["本轮浏览器布局", "Chrome 在三个窗口尺寸的自动采样中，所测固定控件最大位移为 0 CSS px。按场景和浏览器的完整范围见《项目验收》。"],
            ["历史运行记录", "前一版本另有外部日志导入、五例模型对照与双分辨率目视记录。模型给出的模块和自评分作为历史输出保存。"],
        ],
        col_widths=(2700, 6500),
    )

    doc.h2("8.3 客观局限与使用声明")
    doc.p(
        "平台当前版本主要验证于 macOS / Linux 本机环境下的 Apollo Cyber RT 日志与 nuScenes 预处理场景，尚未覆盖 Windows 原生环境或"
        "实车在线闭环控制介入；对于缺少高精地图或红绿灯话题的外部日志，相关地图/信号类 STL 规约会诚实标记为不适用，建议用户按需补充对应"
        "高精地图 JSON 与自车尺寸参数以解锁完整几何评估。诊断报告旨在为研发与测试人员提供可复现、可追溯的跨模块证据链，最终责任判定仍需"
        "结合工程实测与闭环仿真复现确认。"
    )

    doc.h2("8.3 安全规约、实际检查样本和报告回跳")
    doc.p("选择同一场景、目标与时间窗运行离线诊断。在报告规约表逐项核对四态判定、实际检查样本数量及覆盖信息。覆盖不足的时段可结合原报文查询确定缺失来源。")
    doc.p("如有候选根因，选择其证据行跳回对应目标与原时间，核对预测或规划轨迹、模块消费回执和原报文。将报告导出 JSON 时同时记录软件版本、场景 ID、目标与时间窗，供后续复核。")
    return doc


def main() -> None:
    doc = build_manual()
    OUT_DELIVERY.parent.mkdir(parents=True, exist_ok=True)
    doc.write(OUT_DELIVERY)
    print(f"Wrote {OUT_DELIVERY} ({len(doc.images)} figures)")


if __name__ == "__main__":
    main()
