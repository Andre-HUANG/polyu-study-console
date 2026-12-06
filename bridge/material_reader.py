#!/usr/bin/env python3
"""Extract structured, readable content from Canvas course files and pages.

Supports PDF (via pdftotext, pypdf, or pure-stdlib stream fallback), Word (.docx),
PowerPoint (.pptx), HTML/Canvas Wiki Pages, CSV, plain text/Markdown, and ZIP listings.
"""

from __future__ import annotations

import csv
from html.parser import HTMLParser
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
import zlib


MAX_XML_BYTES = 16 * 1024 * 1024
MAX_TEXT_CHARS = 120_000
MAX_PAGES = 160


def clean_line(text: str) -> str:
    return re.sub(r"[ \t\u00a0]+", " ", text or "").strip()


def clip_text(text: str, limit: int = MAX_TEXT_CHARS) -> str:
    text = re.sub(r"\r\n?", "\n", text or "")
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text[:limit]


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def read_zip_xml(archive: zipfile.ZipFile, member: str) -> ET.Element:
    info = archive.getinfo(member)
    if info.file_size > MAX_XML_BYTES:
        raise ValueError("Archive XML member exceeds safe size limit")
    with archive.open(info) as handle:
        data = handle.read(MAX_XML_BYTES + 1)
    if len(data) > MAX_XML_BYTES:
        raise ValueError("Archive XML member exceeds safe size limit")
    return ET.fromstring(data)


def parse_docx(file_path: Path) -> dict:
    blocks = []
    full_text = []
    with zipfile.ZipFile(file_path, "r") as archive:
        if "word/document.xml" not in archive.namelist():
            raise ValueError("Not a valid .docx document")
        root = read_zip_xml(archive, "word/document.xml")
        body = next((child for child in root if local_name(child.tag) == "body"), root)
        for node in body:
            kind = local_name(node.tag)
            if kind == "p":
                style = ""
                is_list = False
                runs = []
                for elem in node.iter():
                    ename = local_name(elem.tag)
                    if ename == "pStyle":
                        for attr, val in elem.attrib.items():
                            if local_name(attr) == "val":
                                style = val
                    elif ename == "numPr":
                        is_list = True
                    elif ename == "t" and elem.text:
                        runs.append(elem.text)
                    elif ename in {"br", "cr"}:
                        runs.append("\n")
                    elif ename == "tab":
                        runs.append("\t")
                paragraph = clip_text("".join(runs), 8000)
                if not paragraph:
                    continue
                if re.search(r"heading\s*[1-4]|title|标题", style, re.I):
                    blocks.append({"type": "heading", "text": paragraph})
                elif is_list:
                    blocks.append({"type": "bullet", "text": paragraph})
                else:
                    blocks.append({"type": "paragraph", "text": paragraph})
                full_text.append(paragraph)
            elif kind == "tbl":
                rows = []
                for tr in node:
                    if local_name(tr.tag) != "tr":
                        continue
                    row = []
                    for tc in tr:
                        if local_name(tc.tag) != "tc":
                            continue
                        cell_parts = []
                        for p in tc.iter():
                            if local_name(p.tag) == "p":
                                t = clean_line("".join(x.text for x in p.iter() if local_name(x.tag) == "t" and x.text))
                                if t:
                                    cell_parts.append(t)
                        row.append(" / ".join(cell_parts))
                    if any(row):
                        rows.append(row[:12])
                    if len(rows) >= 80:
                        break
                if rows:
                    blocks.append({"type": "table", "rows": rows})
                    full_text.extend(" | ".join(r) for r in rows)
            if sum(len(x) for x in full_text) >= MAX_TEXT_CHARS:
                break
    return {
        "format": "docx",
        "blocks": blocks[:600],
        "text": clip_text("\n\n".join(full_text)),
    }


def slide_sort_key(name: str) -> int:
    match = re.search(r"slide(\d+)\.xml$", name)
    return int(match.group(1)) if match else 999999


def parse_pptx(file_path: Path) -> dict:
    slides = []
    full_text = []
    with zipfile.ZipFile(file_path, "r") as archive:
        names = sorted(
            (n for n in archive.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)),
            key=slide_sort_key,
        )[:MAX_PAGES]
        if not names:
            raise ValueError("Not a valid .pptx presentation")
        for idx, name in enumerate(names, start=1):
            root = read_zip_xml(archive, name)
            title = ""
            bullets = []
            tables = []
            for sp in root.iter():
                sname = local_name(sp.tag)
                if sname == "sp":
                    is_title = False
                    for ph in sp.iter():
                        if local_name(ph.tag) == "ph":
                            ph_type = ph.attrib.get("type", "")
                            if ph_type in {"title", "ctrTitle", "subTitle"}:
                                is_title = True
                    paragraphs = []
                    for p in sp.iter():
                        if local_name(p.tag) == "p":
                            line = clean_line("".join(t.text for t in p.iter() if local_name(t.tag) == "t" and t.text))
                            if line:
                                paragraphs.append(line)
                    if not paragraphs:
                        continue
                    if is_title and not title:
                        title = paragraphs[0]
                        bullets.extend(paragraphs[1:])
                    else:
                        bullets.extend(paragraphs)
                elif sname == "tbl":
                    rows = []
                    for tr in sp:
                        if local_name(tr.tag) != "tr":
                            continue
                        row = []
                        for tc in tr:
                            if local_name(tc.tag) == "tc":
                                cell = clean_line("".join(t.text for t in tc.iter() if local_name(t.tag) == "t" and t.text))
                                row.append(cell)
                        if any(row):
                            rows.append(row[:10])
                    if rows:
                        tables.append(rows[:40])
            if not title and bullets:
                title = bullets.pop(0)
            note_name = f"ppt/notesSlides/notesSlide{slide_sort_key(name)}.xml"
            notes = ""
            if note_name in archive.namelist():
                try:
                    nroot = read_zip_xml(archive, note_name)
                    nlines = []
                    for p in nroot.iter():
                        if local_name(p.tag) == "p":
                            line = clean_line("".join(t.text for t in p.iter() if local_name(t.tag) == "t" and t.text))
                            if line and not line.isdigit():
                                nlines.append(line)
                    notes = "\n".join(nlines)[:2000]
                except Exception:
                    notes = ""
            slides.append({
                "number": idx,
                "title": title or f"Slide {idx}",
                "bullets": bullets[:60],
                "tables": tables[:6],
                "notes": notes,
            })
            chunk = "\n".join([f"[Slide {idx}] {title}".strip(), *bullets, notes]).strip()
            if chunk:
                full_text.append(chunk)
    return {
        "format": "pptx",
        "pageCount": len(slides),
        "slides": slides,
        "text": clip_text("\n\n".join(full_text)),
    }


def decode_pdf_literal(token: bytes) -> str:
    out = bytearray()
    i = 0
    n = len(token)
    escapes = {ord("n"): 10, ord("r"): 13, ord("t"): 9, ord("b"): 8, ord("f"): 12, ord("("): 40, ord(")"): 41, ord("\\"): 92}
    while i < n:
        b = token[i]
        if b == 92 and i + 1 < n:
            nxt = token[i + 1]
            if nxt in escapes:
                out.append(escapes[nxt])
                i += 2
                continue
            if 48 <= nxt <= 55:
                octal = bytes([nxt])
                i += 2
                for _ in range(2):
                    if i < n and 48 <= token[i] <= 55:
                        octal += bytes([token[i]])
                        i += 1
                    else:
                        break
                out.append(int(octal, 8) & 0xFF)
                continue
            out.append(nxt)
            i += 2
        else:
            out.append(b)
            i += 1
    raw = bytes(out)
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be", errors="ignore")
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le", errors="ignore")
    return raw.decode("utf-8", errors="ignore") or raw.decode("latin-1", errors="ignore")


def stdlib_pdf_fallback(data: bytes) -> list[dict]:
    page_count = max(1, len(re.findall(rb"/Type\s*/Page\b", data)))
    chunks = []
    for match in re.finditer(rb"stream\r?\n(.*?)\r?\nendstream", data, re.S):
        stream = match.group(1)
        if len(stream) > 4 * 1024 * 1024:
            continue
        try:
            inflated = zlib.decompress(stream)
        except Exception:
            inflated = stream
        if b"BT" not in inflated:
            continue
        pieces = []
        for lit in re.finditer(rb"\((?:\\.|[^\\()])*\)", inflated):
            text = clean_line(decode_pdf_literal(lit.group(0)[1:-1]))
            if text:
                pieces.append(text)
        for hex_match in re.finditer(rb"<([0-9A-Fa-f]{4,})>", inflated):
            hex_bytes = bytes.fromhex(hex_match.group(1).decode("ascii") + ("0" if len(hex_match.group(1)) % 2 else ""))
            if len(hex_bytes) >= 2 and len(hex_bytes) % 2 == 0:
                decoded = clean_line(hex_bytes.decode("utf-16-be", errors="ignore"))
                if decoded and any(ch.isalnum() for ch in decoded):
                    pieces.append(decoded)
        if pieces:
            chunks.append(" ".join(pieces))
        if sum(len(c) for c in chunks) >= MAX_TEXT_CHARS:
            break
    joined = clip_text("\n\n".join(chunks))
    return [{"number": 1, "text": joined}] if joined else [], page_count


def parse_pdf(file_path: Path) -> dict:
    pdftotext = shutil.which("pdftotext")
    if pdftotext:
        proc = subprocess.run(
            [pdftotext, "-q", "-enc", "UTF-8", str(file_path), "-"],
            capture_output=True,
            timeout=18,
            check=False,
        )
        if proc.returncode == 0:
            raw_pages = proc.stdout.decode("utf-8", errors="replace").split("\f")
            if raw_pages and not raw_pages[-1].strip():
                raw_pages.pop()
            pages = []
            for idx, page_text in enumerate(raw_pages[:MAX_PAGES], start=1):
                cleaned = clip_text(page_text, 12_000)
                if cleaned:
                    pages.append({"number": idx, "text": cleaned})
            full = clip_text("\n\n".join(f"[Page {p['number']}]\n{p['text']}" for p in pages))
            return {
                "format": "pdf",
                "pageCount": len(raw_pages) or len(pages) or 1,
                "pages": pages,
                "text": full,
            }
    try:
        import pypdf  # type: ignore
        reader = pypdf.PdfReader(str(file_path))
        pages = []
        for idx, page in enumerate(reader.pages[:MAX_PAGES], start=1):
            cleaned = clip_text(page.extract_text() or "", 12_000)
            if cleaned:
                pages.append({"number": idx, "text": cleaned})
        full = clip_text("\n\n".join(f"[Page {p['number']}]\n{p['text']}" for p in pages))
        return {
            "format": "pdf",
            "pageCount": len(reader.pages),
            "pages": pages,
            "text": full,
        }
    except Exception:
        pass
    pages, estimated_count = stdlib_pdf_fallback(file_path.read_bytes())
    return {
        "format": "pdf",
        "pageCount": estimated_count,
        "pages": pages,
        "text": clip_text("\n\n".join(p["text"] for p in pages)),
    }


class SafeHTMLReader(HTMLParser):
    SKIP_TAGS = {"script", "style", "noscript", "svg", "iframe", "object", "embed"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.skip_depth = 0
        self.blocks: list[dict] = []
        self.current_kind = "paragraph"
        self.buffer: list[str] = []
        self.in_table = False
        self.table_rows: list[list[str]] = []
        self.current_row: list[str] = []
        self.cell_buffer: list[str] = []
        self.in_cell = False

    def flush(self) -> None:
        text = clip_text("".join(self.buffer), 8000)
        self.buffer.clear()
        if text:
            self.blocks.append({"type": self.current_kind, "text": text})
        self.current_kind = "paragraph"

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if tag in self.SKIP_TAGS:
            self.skip_depth += 1
            return
        if self.skip_depth:
            return
        if tag in {"h1", "h2", "h3", "h4"}:
            self.flush()
            self.current_kind = "heading"
        elif tag == "li":
            self.flush()
            self.current_kind = "bullet"
        elif tag in {"p", "div", "section", "article", "blockquote"}:
            if not self.in_cell:
                self.flush()
        elif tag == "br":
            (self.cell_buffer if self.in_cell else self.buffer).append("\n")
        elif tag == "table":
            self.flush()
            self.in_table = True
            self.table_rows = []
        elif tag == "tr" and self.in_table:
            self.current_row = []
        elif tag in {"td", "th"} and self.in_table:
            self.in_cell = True
            self.cell_buffer = []

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in self.SKIP_TAGS and self.skip_depth:
            self.skip_depth -= 1
            return
        if self.skip_depth:
            return
        if tag in {"td", "th"} and self.in_cell:
            self.current_row.append(clean_line("".join(self.cell_buffer)))
            self.cell_buffer = []
            self.in_cell = False
        elif tag == "tr" and self.in_table:
            if any(self.current_row):
                self.table_rows.append(self.current_row[:12])
            self.current_row = []
        elif tag == "table" and self.in_table:
            if self.table_rows:
                self.blocks.append({"type": "table", "rows": self.table_rows[:80]})
            self.in_table = False
            self.table_rows = []
        elif tag in {"h1", "h2", "h3", "h4", "li", "p", "div", "section", "article", "blockquote"} and not self.in_cell:
            self.flush()

    def handle_data(self, data: str) -> None:
        if self.skip_depth:
            return
        (self.cell_buffer if self.in_cell else self.buffer).append(data)


def parse_html(content: str) -> dict:
    parser = SafeHTMLReader()
    parser.feed(content)
    parser.flush()
    full = []
    for block in parser.blocks[:600]:
        if block["type"] == "table":
            full.extend(" | ".join(r) for r in block["rows"])
        else:
            full.append(block["text"])
    return {
        "format": "html",
        "blocks": parser.blocks[:600],
        "text": clip_text("\n\n".join(full)),
    }


def parse_csv_file(file_path: Path) -> dict:
    raw = file_path.read_bytes()[:2 * 1024 * 1024].decode("utf-8-sig", errors="replace")
    reader = csv.reader(io.StringIO(raw))
    rows = [row[:16] for _, row in zip(range(120), reader) if any(cell.strip() for cell in row)]
    blocks = [{"type": "table", "rows": rows}] if rows else []
    return {
        "format": "csv",
        "blocks": blocks,
        "text": clip_text("\n".join(" | ".join(r) for r in rows)),
    }


def parse_zip_listing(file_path: Path) -> dict:
    with zipfile.ZipFile(file_path, "r") as archive:
        rows = [["文件名", "大小 (Bytes)"]]
        for info in archive.infolist()[:200]:
            if not info.is_dir():
                rows.append([info.filename, str(info.file_size)])
    return {
        "format": "zip",
        "blocks": [{"type": "table", "rows": rows}],
        "text": clip_text("\n".join(" | ".join(r) for r in rows[1:])),
    }


def inspect_material(file_path: Path, filename: str, mime: str) -> dict:
    ext = (Path(filename).suffix or file_path.suffix).lower()
    mime_lower = (mime or "").lower()
    if ext == ".pdf" or "application/pdf" in mime_lower or file_path.read_bytes()[:5] == b"%PDF-":
        return parse_pdf(file_path)
    if ext == ".docx" or "wordprocessingml" in mime_lower:
        return parse_docx(file_path)
    if ext == ".pptx" or "presentationml" in mime_lower:
        return parse_pptx(file_path)
    if ext in {".html", ".htm"} or "text/html" in mime_lower:
        return parse_html(file_path.read_bytes()[:4 * 1024 * 1024].decode("utf-8", errors="replace"))
    if ext == ".csv" or "text/csv" in mime_lower:
        return parse_csv_file(file_path)
    if ext == ".zip" or "application/zip" in mime_lower:
        if zipfile.is_zipfile(file_path):
            with zipfile.ZipFile(file_path, "r") as zf:
                names = set(zf.namelist())
            if "word/document.xml" in names:
                return parse_docx(file_path)
            if any(n.startswith("ppt/slides/slide") for n in names):
                return parse_pptx(file_path)
            return parse_zip_listing(file_path)
    if ext in {".txt", ".md", ".json", ".py", ".js", ".sql", ".r", ".tex"} or mime_lower.startswith("text/"):
        content = clip_text(file_path.read_bytes()[:2 * 1024 * 1024].decode("utf-8", errors="replace"))
        blocks = [{"type": "paragraph", "text": p} for p in content.split("\n\n") if p.strip()][:500]
        return {"format": "text", "blocks": blocks, "text": content}
    return {"format": "binary", "blocks": [], "text": ""}


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(2)
    mode = sys.argv[1]
    if mode == "html":
        raw = sys.stdin.buffer.read(4 * 1024 * 1024).decode("utf-8", errors="replace")
        result = parse_html(raw)
    elif mode == "file":
        target = Path(sys.argv[2])
        filename = sys.argv[3] if len(sys.argv) > 3 else target.name
        mime = sys.argv[4] if len(sys.argv) > 4 else ""
        result = inspect_material(target, filename, mime)
    else:
        raise SystemExit(2)
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        json.dump({"format": "binary", "blocks": [], "text": "", "warning": str(exc)[:200]}, sys.stdout, ensure_ascii=False)
