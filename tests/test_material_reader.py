import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


SCRIPT = Path(__file__).resolve().parents[1] / "bridge" / "material_reader.py"


class MaterialReaderTests(unittest.TestCase):
    def run_reader(self, *args, stdin_bytes=b""):
        proc = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), *args],
            input=stdin_bytes,
            capture_output=True,
            timeout=10,
            check=True,
        )
        return json.loads(proc.stdout.decode("utf-8"))

    def test_docx_headings_paragraphs_and_tables(self):
        with tempfile.TemporaryDirectory() as tmp:
            docx_path = Path(tmp) / "lecture.docx"
            xml = """<?xml version="1.0" encoding="UTF-8"?>
            <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
              <w:body>
                <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>GS506 创业金融导论</w:t></w:r></w:p>
                <w:p><w:r><w:t>独立法人人格与有限责任的核心要点。</w:t></w:r></w:p>
                <w:tbl>
                  <w:tr>
                    <w:tc><w:p><w:r><w:t>概念</w:t></w:r></w:p></w:tc>
                    <w:tc><w:p><w:r><w:t>说明</w:t></w:r></w:p></w:tc>
                  </w:tr>
                  <w:tr>
                    <w:tc><w:p><w:r><w:t>Salomon 案</w:t></w:r></w:p></w:tc>
                    <w:tc><w:p><w:r><w:t>确立公司独立人格</w:t></w:r></w:p></w:tc>
                  </w:tr>
                </w:tbl>
              </w:body>
            </w:document>"""
            with zipfile.ZipFile(docx_path, "w") as zf:
                zf.writestr("word/document.xml", xml)
            res = self.run_reader("file", str(docx_path), "lecture.docx")
            self.assertEqual(res["format"], "docx")
            self.assertEqual(res["blocks"][0], {"type": "heading", "text": "GS506 创业金融导论"})
            self.assertEqual(res["blocks"][2]["type"], "table")
            self.assertIn("Salomon 案", res["text"])

    def test_pptx_slides_and_speaker_notes(self):
        with tempfile.TemporaryDirectory() as tmp:
            pptx_path = Path(tmp) / "slides.pptx"
            slide1 = """<?xml version="1.0" encoding="UTF-8"?>
            <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                   xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <p:cSld><p:spTree>
                <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
                  <p:txBody><a:p><a:r><a:t>Lecture 1.1 Term Sheet</a:t></a:r></a:p></p:txBody></p:sp>
                <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr>
                  <p:txBody><a:p><a:r><a:t>Pre-money valuation vs Post-money</a:t></a:r></a:p></p:txBody></p:sp>
              </p:spTree></p:cSld>
            </p:sld>"""
            note1 = """<?xml version="1.0" encoding="UTF-8"?>
            <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                     xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <p:cSld><p:spTree>
                <p:sp><p:txBody><a:p><a:r><a:t>考试重点：估值计算公式</a:t></a:r></a:p></p:txBody></p:sp>
              </p:spTree></p:cSld>
            </p:notes>"""
            with zipfile.ZipFile(pptx_path, "w") as zf:
                zf.writestr("ppt/slides/slide1.xml", slide1)
                zf.writestr("ppt/notesSlides/notesSlide1.xml", note1)
            res = self.run_reader("file", str(pptx_path), "slides.pptx")
            self.assertEqual(res["format"], "pptx")
            self.assertEqual(res["pageCount"], 1)
            self.assertEqual(res["slides"][0]["title"], "Lecture 1.1 Term Sheet")
            self.assertIn("估值计算公式", res["slides"][0]["notes"])

    def test_html_strips_scripts_and_preserves_structure(self):
        html_doc = "<h2>Week 1 Reading</h2><script>alert(1)</script><p>Read chapter 1 &amp; 2.</p><ul><li>Case A</li></ul>"
        res = self.run_reader("html", stdin_bytes=html_doc.encode("utf-8"))
        self.assertEqual(res["format"], "html")
        self.assertNotIn("alert", res["text"])
        self.assertIn("Week 1 Reading", res["text"])
        self.assertIn("Case A", res["text"])


if __name__ == "__main__":
    unittest.main()
