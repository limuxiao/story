"""文档解析插件位（v2.0 3.3 / v1.0 6.1）。

内置解析：md / html / json / txt / csv。
可选插件：pdf（PyMuPDF）、docx（python-docx）、xlsx（openpyxl）。
可选依赖缺失时抛 ParserNotAvailable 明确报错，绝不返回伪造内容。

统一输出：Markdown 正文 + 结构化标题树 + 元数据 + 页码映射（如适用）。
"""
from __future__ import annotations

import csv
import io
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .chunking import _HEADING_RE

BUILTIN_FORMATS = frozenset({"md", "markdown", "html", "htm", "json", "txt", "csv"})
PLUGIN_FORMATS = {
    "pdf": ("PyMuPDF", "fitz", "pymupdf"),
    "docx": ("python-docx", "docx", "python-docx"),
    "xlsx": ("openpyxl", "openpyxl", "openpyxl"),
    "xls": ("openpyxl", "openpyxl", "openpyxl"),
}


class ParserNotAvailable(RuntimeError):
    """可选解析库未安装。"""


class UnsupportedFormat(RuntimeError):
    """不支持的文件类型。"""


@dataclass
class ParsedDocument:
    markdown: str
    headings: list[dict[str, Any]] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)
    pages: list[int] = field(default_factory=list)  # 每页起始字符偏移
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "markdown": self.markdown, "headings": self.headings,
            "metadata": self.metadata, "pages": self.pages,
            "warnings": self.warnings,
        }


def build_heading_tree(markdown: str) -> list[dict[str, Any]]:
    """从 Markdown 构建嵌套标题树（level/title/char_start/children）。"""
    root: list[dict[str, Any]] = []
    stack: list[dict[str, Any]] = []
    for m in re.finditer(r"^(#{1,6})\s+(.+?)\s*#*\s*$", markdown, re.MULTILINE):
        node = {
            "level": len(m.group(1)), "title": m.group(2).strip(),
            "char_start": m.start(), "children": [],
        }
        while stack and stack[-1]["level"] >= node["level"]:
            stack.pop()
        (stack[-1]["children"] if stack else root).append(node)
        stack.append(node)
    return root


def _frontmatter(markdown: str) -> tuple[dict[str, Any], str]:
    m = re.match(r"\A---\s*\n(.*?)\n---\s*\n", markdown, re.DOTALL)
    if not m:
        return {}, markdown
    meta: dict[str, Any] = {}
    block = m.group(1).strip()
    if block.startswith("{"):
        try:
            loaded = json.loads(block)
            if isinstance(loaded, dict):
                meta = loaded
        except ValueError:
            pass
    if not meta:
        for line in block.splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                meta[k.strip()] = v.strip().strip('"\'')
    return meta, markdown[m.end():]


def _decode(data: bytes, filename: str) -> tuple[str, list[str]]:
    warnings: list[str] = []
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return data.decode(enc), warnings
        except UnicodeDecodeError:
            continue
    warnings.append(f"{filename} 非 UTF-8/GB18030 编码，以 utf-8 errors=replace 解码")
    return data.decode("utf-8", errors="replace"), warnings


def _parse_md(data: bytes, filename: str) -> ParsedDocument:
    md, warnings = _decode(data, filename)
    meta, body = _frontmatter(md)
    meta.setdefault("sourceFormat", "md")
    return ParsedDocument(markdown=body.strip() + "\n", headings=build_heading_tree(body),
                          metadata=meta, warnings=warnings)


def _parse_txt(data: bytes, filename: str) -> ParsedDocument:
    text, warnings = _decode(data, filename)
    return ParsedDocument(markdown=text.strip() + "\n", headings=build_heading_tree(text),
                          metadata={"sourceFormat": "txt", "charCount": len(text)}, warnings=warnings)


def _md_table(headers: list[str], rows: list[list[Any]]) -> str:
    esc = lambda v: str(v if v is not None else "").replace("|", "\\|").replace("\n", " ")
    lines = ["| " + " | ".join(esc(h) for h in headers) + " |",
             "| " + " | ".join(["---"] * len(headers)) + " |"]
    for row in rows:
        lines.append("| " + " | ".join(esc(v) for v in row) + " |")
    return "\n".join(lines)


def _parse_csv(data: bytes, filename: str) -> ParsedDocument:
    text, warnings = _decode(data, filename)
    reader = csv.DictReader(io.StringIO(text))
    headers = reader.fieldnames or []
    rows = [list(r.values()) for r in reader]
    md = (f"# {Path(filename).stem}\n\n" + _md_table(headers, rows)) if headers else text
    return ParsedDocument(markdown=md + "\n", headings=build_heading_tree(md),
                          metadata={"sourceFormat": "csv", "columns": headers, "rowCount": len(rows)},
                          warnings=warnings)


def _parse_json(data: bytes, filename: str) -> ParsedDocument:
    text, warnings = _decode(data, filename)
    obj = json.loads(text)
    metadata: dict[str, Any] = {"sourceFormat": "json"}
    if isinstance(obj, dict):
        metadata.update({k: v for k, v in obj.items() if not isinstance(v, (dict, list))})
    lines: list[str] = [f"# {Path(filename).stem}\n"]
    if isinstance(obj, list) and obj and all(isinstance(x, dict) for x in obj):
        headers: list[str] = []
        for item in obj:
            for k in item:
                if k not in headers:
                    headers.append(k)
        lines.append(_md_table(headers, [[item.get(k) for k in headers] for item in obj]))
    else:
        lines.extend(_json_to_md(obj, 1))
    md = "\n\n".join(lines)
    return ParsedDocument(markdown=md + "\n", headings=build_heading_tree(md),
                          metadata=metadata, warnings=warnings)


def _json_to_md(obj: Any, depth: int) -> list[str]:
    if isinstance(obj, dict):
        out: list[str] = []
        for k, v in obj.items():
            if isinstance(v, (dict, list)):
                out.append(f"{'#' * min(6, depth + 1)} {k}")
                out.extend(_json_to_md(v, depth + 1))
            else:
                out.append(f"- **{k}**: {v}")
        return out
    if isinstance(obj, list):
        if obj and all(isinstance(x, dict) for x in obj):
            headers: list[str] = []
            for item in obj:
                for k in item:
                    if k not in headers:
                        headers.append(k)
            return [_md_table(headers, [[item.get(k) for k in headers] for item in obj])]
        return ["- " + (json.dumps(x, ensure_ascii=False) if isinstance(x, (dict, list)) else str(x))
                for x in obj]
    return [str(obj)]


def _parse_html(data: bytes, filename: str) -> ParsedDocument:
    try:
        from bs4 import BeautifulSoup
    except ImportError as exc:
        raise ParserNotAvailable("解析 html 需要安装 beautifulsoup4: pip install beautifulsoup4") from exc
    text, warnings = _decode(data, filename)
    soup = BeautifulSoup(text, "html.parser")
    metadata: dict[str, Any] = {"sourceFormat": "html"}
    if soup.title and soup.title.string:
        metadata["title"] = soup.title.string.strip()
    for tag in soup.find_all("meta"):
        key = tag.get("name") or tag.get("property")
        if key and tag.get("content"):
            metadata[key] = tag["content"]
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    lines: list[str] = []
    for el in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "tr", "pre"]):
        name = el.name
        content = el.get_text(" ", strip=True)
        if not content:
            continue
        if name and name.startswith("h"):
            lines.append(f"{'#' * int(name[1])} {content}")
        elif name == "li":
            lines.append(f"- {content}")
        elif name == "tr":
            cells = [c.get_text(" ", strip=True) for c in el.find_all(["th", "td"])]
            if cells:
                lines.append("| " + " | ".join(cells) + " |")
        elif name == "pre":
            lines.append("```\n" + el.get_text() + "\n```")
        else:
            lines.append(content)
    md = "\n\n".join(lines).strip() + "\n"
    return ParsedDocument(markdown=md, headings=build_heading_tree(md),
                          metadata=metadata, warnings=warnings)


def _require_plugin(ext: str) -> Any:
    label, module, pkg = PLUGIN_FORMATS[ext]
    try:
        return __import__(module)
    except ImportError as exc:
        raise ParserNotAvailable(
            f"解析 {ext} 需要安装可选依赖 {label}（pip install {pkg}），未安装时拒绝生成替代内容"
        ) from exc


def _parse_pdf(data: bytes, filename: str) -> ParsedDocument:
    fitz = _require_plugin("pdf")
    doc = fitz.open(stream=data, filetype="pdf")
    parts: list[str] = []
    pages: list[int] = []
    for page_no, page in enumerate(doc, start=1):
        pages.append(sum(len(p) + 2 for p in parts))
        parts.append(f"<!-- page: {page_no} -->\n" + page.get_text("text").strip())
    doc.close()
    md = "\n\n".join(parts).strip() + "\n"
    return ParsedDocument(markdown=md, headings=build_heading_tree(md),
                          metadata={"sourceFormat": "pdf", "pageCount": len(pages)},
                          pages=pages)


def _parse_docx(data: bytes, filename: str) -> ParsedDocument:
    docx = _require_plugin("docx")
    doc = docx.Document(io.BytesIO(data))
    lines: list[str] = []
    for p in doc.paragraphs:
        style = (p.style.name or "").lower()
        m = re.search(r"heading\s*(\d)", style)
        if m:
            lines.append(f"{'#' * min(6, int(m.group(1)))} {p.text.strip()}")
        elif p.text.strip():
            lines.append(p.text.strip())
    for table in doc.tables:
        rows = [[c.text.strip() for c in row.cells] for row in table.rows]
        if rows:
            lines.append(_md_table(rows[0], rows[1:]))
    md = "\n\n".join(lines).strip() + "\n"
    return ParsedDocument(markdown=md, headings=build_heading_tree(md),
                          metadata={"sourceFormat": "docx", "paragraphCount": len(doc.paragraphs)})


def _parse_xlsx(data: bytes, filename: str) -> ParsedDocument:
    openpyxl = _require_plugin("xlsx")
    wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    sheet_titles = [s.title for s in wb.worksheets]
    lines: list[str] = []
    for sheet in wb.worksheets:
        lines.append(f"## {sheet.title}")
        rows = [list(r) for r in sheet.iter_rows(values_only=True)]
        if rows:
            lines.append(_md_table([str(v or "") for v in rows[0]], rows[1:]))
    wb.close()
    md = "\n\n".join(lines).strip() + "\n"
    return ParsedDocument(markdown=md, headings=build_heading_tree(md),
                          metadata={"sourceFormat": "xlsx", "sheets": sheet_titles})


_PARSERS = {
    "md": _parse_md, "markdown": _parse_md,
    "html": _parse_html, "htm": _parse_html,
    "json": _parse_json, "txt": _parse_txt, "csv": _parse_csv,
    "pdf": _parse_pdf, "docx": _parse_docx, "xlsx": _parse_xlsx, "xls": _parse_xlsx,
}


def parse_document(data: bytes, filename: str, *, doc_id: str = "") -> ParsedDocument:
    """按扩展名解析原始字节；输出 Markdown + 标题树 + 元数据。"""
    ext = Path(filename).suffix.lstrip(".").lower()
    parser = _PARSERS.get(ext)
    if parser is None:
        raise UnsupportedFormat(f"不支持的文件格式 .{ext}；支持: {', '.join(sorted(_PARSERS))}")
    result = parser(data, filename)
    result.metadata.setdefault("filename", filename)
    if doc_id:
        result.metadata.setdefault("docId", doc_id)
    return result


def parse_file(path: str | Path) -> ParsedDocument:
    p = Path(path)
    return parse_document(p.read_bytes(), p.name)
