import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createMaterialViewer, materialCacheHash, mockMaterialQuizEnvelope, mockMaterialSummaryEnvelope } from "../server/material-viewer.mjs";

function makeDocxBuffer() {
  const py = `
import io, sys, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w") as zf:
    zf.writestr("word/document.xml", '''<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>GS506 Lecture 1.1</w:t></w:r></w:p>
        <w:p><w:r><w:t>Separate legal personality and limited liability.</w:t></w:r></w:p>
      </w:body>
    </w:document>''')
sys.stdout.buffer.write(buf.getvalue())
`;
  return execFileSync("python3", ["-I", "-c", py]);
}

function callHandler(viewer, method, url, body, providers) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.url = url;
    const res = {
      status: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers = {}) {
        this.status = status;
        for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v;
      },
      end(chunk) {
        this.raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || "");
        resolve(this);
      },
      once() {},
      off() {}
    };
    const path = url.split("?")[0];
    viewer.handle(req, res, path, providers).catch(reject);
  });
}

test("material viewer fetches authorized Canvas files once, parses DOCX via Python, enforces safe PDF/attachment headers and caches AI study notes", async t => {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-mat-viewer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const docxBytes = makeDocxBuffer();
  const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj<< /Type /Page >>endobj\nstream\nBT (Lecture 1.1 Valuation) Tj ET\nendstream\n%%EOF");
  let browserCalls = 0;

  const snapshot = {
    materials: [
      { id: "m-docx", courseId: "12", course: "GS506", title: "Lecture 1.1.docx", source: "https://canvas.example.test/courses/12/modules/items/101", live: true },
      { id: "m-pdf", courseId: "12", course: "GS506", title: "Lecture 1.1.pdf", source: "https://canvas.example.test/courses/12/modules/items/102", live: true }
    ]
  };

  const viewer = createMaterialViewer({
    directory,
    privateMode: true,
    canvasBaseUrl: "https://canvas.example.test",
    browserSocket: "/tmp/mock-browser.sock",
    complete: async (messages, opts = {}) =>
      opts.task === "material-quiz" ? mockMaterialQuizEnvelope(messages) : mockMaterialSummaryEnvelope(messages),
    browserMaterialRequest: async (_sock, input) => {
      browserCalls++;
      if (input.url.endsWith("/101")) {
        return { binary: docxBytes, meta: { kind: "file", filename: "Lecture 1.1.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: docxBytes.length } };
      }
      return { binary: pdfBytes, meta: { kind: "file", filename: "Lecture 1.1.pdf", mime: "application/pdf", size: pdfBytes.length } };
    }
  });

  const providers = { readSnapshot: async () => snapshot };

  // Inspect DOCX -> Python extracts heading + paragraph, cached on second call
  const inspectDocx = JSON.parse((await callHandler(viewer, "GET", "/api/materials/inspect?id=m-docx", null, providers)).raw.toString("utf8"));
  assert.equal(inspectDocx.format, "docx");
  assert.equal(inspectDocx.canInlinePdf, false);
  assert.equal(inspectDocx.hasBinary, true);
  assert.equal(inspectDocx.blocks[0].text, "GS506 Lecture 1.1");
  assert.equal(browserCalls, 1);

  await callHandler(viewer, "GET", "/api/materials/inspect?id=m-docx", null, providers);
  assert.equal(browserCalls, 1);

  // Non-PDF file forces attachment + sandbox CSP even without ?download=1
  const dlDocx = await callHandler(viewer, "GET", "/api/materials/file?id=m-docx", null, providers);
  assert.match(dlDocx.headers["content-disposition"], /^attachment;/);
  assert.equal(dlDocx.headers["content-security-policy"], "sandbox");
  assert.equal(dlDocx.raw.length, docxBytes.length);

  // PDF file allows inline rendering by default and attachment when ?download=1
  const inspectPdf = JSON.parse((await callHandler(viewer, "GET", "/api/materials/inspect?id=m-pdf", null, providers)).raw.toString("utf8"));
  assert.equal(inspectPdf.canInlinePdf, true);
  const inlinePdf = await callHandler(viewer, "GET", "/api/materials/file?id=m-pdf", null, providers);
  assert.equal(inlinePdf.headers["content-type"], "application/pdf");
  assert.match(inlinePdf.headers["content-disposition"], /^inline;/);
  const attachPdf = await callHandler(viewer, "GET", "/api/materials/file?id=m-pdf&download=1", null, providers);
  assert.match(attachPdf.headers["content-disposition"], /^attachment;/);

  // Cache files have 0600 permissions
  const hash = materialCacheHash("m-docx", snapshot.materials[0].source);
  assert.equal((await stat(join(directory, "material-cache", `${hash}.bin`))).mode & 0o777, 0o600);

  // Summarize caches AI notes
  const summaryRes = JSON.parse((await callHandler(viewer, "POST", "/api/materials/summarize", { id: "m-docx", language: "zh" }, providers)).raw.toString("utf8"));
  assert.ok(summaryRes.summary.keyPoints.length >= 1);

  // Quiz-Me generates interactive practice questions and caches them
  const quizRes = JSON.parse((await callHandler(viewer, "POST", "/api/materials/quiz", { id: "m-docx", language: "zh" }, providers)).raw.toString("utf8"));
  assert.ok(Array.isArray(quizRes.quiz) && quizRes.quiz.length >= 2);
  assert.equal(typeof quizRes.quiz[0].answerIndex, "number");

  // Cross-device material study note saves with 0600 permissions and returns in inspect
  const noteRes = JSON.parse((await callHandler(viewer, "PUT", "/api/materials/note", { id: "m-docx", note: "重点背诵 Salomon 独立法人案例" }, providers)).raw.toString("utf8"));
  assert.equal(noteRes.ok, true);
  assert.equal((await stat(join(directory, "material-notes.json"))).mode & 0o777, 0o600);
  const reInspect = JSON.parse((await callHandler(viewer, "GET", "/api/materials/inspect?id=m-docx", null, providers)).raw.toString("utf8"));
  assert.equal(reInspect.note, "重点背诵 Salomon 独立法人案例");
  assert.ok(Array.isArray(reInspect.quiz) && reInspect.quiz.length >= 2);

  // Unauthorized ID rejected
  await assert.rejects(callHandler(viewer, "GET", "/api/materials/inspect?id=unknown-id", null, providers), { status: 404 });
});
