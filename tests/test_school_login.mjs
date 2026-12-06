import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createSchoolLogin, maskSchoolUsername } from "../server/school-login.mjs";
import { createMaterialViewer, mockMaterialSummaryEnvelope } from "../server/material-viewer.mjs";

function listen(server) {
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function callJson(handler, method, url, body) {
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
    handler(req, res, url.split("?")[0]).catch(reject);
  });
}

test("Python SAML school login encrypts credentials at 0600, auto-applies ADFS domain prefix, refreshes expired sessions, and streams PDFs into MaterialViewer", async t => {
  process.env.POLYFLOW_ALLOW_LOOPBACK_IDP = "1";
  t.after(() => { delete process.env.POLYFLOW_ALLOW_LOOPBACK_IDP; });
  assert.equal(maskSchoolUsername("student123"), "stu****23");

  const directory = await mkdtemp(join(tmpdir(), "polyflow-school-login-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  let validSessionToken = "sess-1";
  let adfsLogins = 0;
  const expectedDomainUser = "campus\\student01";
  const expectedPassword = "ExampleTestPassword!99";
  const pdfPayload = Buffer.from("%PDF-1.4\n1 0 obj<< /Type /Page >>endobj\nstream\nBT (Python Direct SAML Lecture) Tj ET\nendstream\n%%EOF");

  const mockCampus = createServer((req, res) => {
    const u = new URL(req.url, `http://${req.headers.host}`);
    const cookie = String(req.headers.cookie || "");
    const authed = cookie.includes(`canvas_session=${validSessionToken}`);

    // Mock ADFS login form
    if (u.pathname === "/adfs/ls/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <form method="post" id="loginForm" action="/adfs/ls/?SAMLRequest=abc">
          <input id="userNameInput" name="UserName" type="email" value="" />
          <input id="passwordInput" name="Password" type="password" />
          <input type="checkbox" name="Kmsi" id="kmsiInput" value="true" />
          <input id="optionForms" type="hidden" name="AuthMethod" value="FormsAuthentication" />
        </form>
        <script>
          if (userName.value && !userName.value.match('[@\\\\\\\\]')) {
            var userNameValue = 'campus\\\\' + userName.value;
          }
        </script>
      </body></html>`);
      return;
    }

    // Mock ADFS POST -> SAMLResponse
    if (u.pathname === "/adfs/ls/" && req.method === "POST") {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("UserName") !== expectedDomainUser || params.get("Password") !== expectedPassword) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<html><body><form id="loginForm" method="post" action="/adfs/ls/"><input name="Password" type="password"/></form><span id="errorText">Incorrect user ID or password.</span></body></html>`);
          return;
        }
        adfsLogins++;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <form method="post" action="http://${req.headers.host}/login/saml">
            <input type="hidden" name="SAMLResponse" value="valid-saml-assertion" />
            <input type="hidden" name="RelayState" value="/" />
          </form>
        </body></html>`);
      });
      return;
    }

    // Canvas /login/saml GET -> redirect to ADFS
    if (u.pathname === "/login/saml" && req.method === "GET") {
      res.writeHead(302, { location: `http://${req.headers.host}/adfs/ls/?SAMLRequest=abc` });
      res.end();
      return;
    }

    // Canvas /login/saml POST -> set session cookie
    if (u.pathname === "/login/saml" && req.method === "POST") {
      res.writeHead(302, {
        "set-cookie": `canvas_session=${validSessionToken}; Path=/; HttpOnly`,
        location: `http://${req.headers.host}/`
      });
      res.end();
      return;
    }

    if (!authed) {
      res.writeHead(302, { location: `http://${req.headers.host}/login/saml` });
      res.end();
      return;
    }

    if (u.pathname === "/api/v1/users/self") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("while(1);" + JSON.stringify({ id: 7, name: "Alex Student" }));
      return;
    }

    if (u.pathname === "/api/v1/courses") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("while(1);" + JSON.stringify([{ id: 99, name: "GS506 Entrepreneurial Finance", course_code: "GS506" }]));
      return;
    }

    if (u.pathname === "/api/v1/courses/99/assignments") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("while(1);" + JSON.stringify([
        { id: 301, name: "Quick Test - MCQs", due_at: "2026-12-08T06:00:00Z", points_possible: 100, submission_types: ["online_quiz"], submission: { workflow_state: "unsubmitted" } }
      ]));
      return;
    }

    if (u.pathname === "/api/v1/courses/99/modules") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("while(1);" + JSON.stringify([
        { id: 10, name: "Week 1", items: [{ id: 777, title: "MM5T22 模块1 中文.pdf", type: "File" }] }
      ]));
      return;
    }

    // Simulate course where Modules REST API returns 403 for students, so HTML fallback resolves /files/555
    if (u.pathname === "/api/v1/courses/99/module_items/777") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
      return;
    }

    if (u.pathname === "/courses/99/modules/items/777") {
      res.writeHead(302, { location: `http://${req.headers.host}/courses/99/files/555` });
      res.end();
      return;
    }

    if (u.pathname === "/courses/99/files/555") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<html><body><a href="/courses/99/files/555/download?download_frd=1">Download</a></body></html>`);
      return;
    }

    if (u.pathname === "/api/v1/courses/99/files/555") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("while(1);" + JSON.stringify({
        id: 555,
        display_name: "MM5T22 模块1 中文.pdf",
        "content-type": "application/pdf",
        size: pdfPayload.length,
        url: `http://${req.headers.host}/courses/99/files/555/download?download_frd=1`
      }));
      return;
    }

    if (u.pathname === "/courses/99/files/555/download") {
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-disposition": "attachment; filename*=UTF-8''MM5T22%20%E6%A8%A1%E5%9D%971%20%E4%B8%AD%E6%96%87.pdf"
      });
      res.end(pdfPayload);
      return;
    }

    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>Dashboard</body></html>");
  });

  const port = await listen(mockCampus);
  t.after(() => mockCampus.close());
  const baseUrl = `http://127.0.0.1:${port}`;
  const key = randomBytes(32);

  const schoolLogin = createSchoolLogin({
    directory,
    canvasBaseUrl: baseUrl,
    getKey: async () => key,
    envExtra: { POLYFLOW_ALLOW_LOOPBACK_IDP: "1" }
  });

  // Wrong password rejected without creating school-login.json
  await assert.rejects(
    callJson(schoolLogin.handle, "POST", "/api/school-login", { username: "student01", password: "wrong" }),
    { status: 400, code: "INVALID_SCHOOL_CREDENTIALS" }
  );
  assert.equal(await schoolLogin.hasCredentials(), false);

  // Valid bare NetID succeeds (Python auto-detects 'campus\\' prefix from ADFS JS)
  const saveRes = JSON.parse((await callJson(schoolLogin.handle, "POST", "/api/school-login", {
    username: "student01",
    password: expectedPassword
  })).raw.toString("utf8"));
  assert.equal(saveRes.configured, true);
  assert.equal(saveRes.maskedUsername, "stu****01");
  assert.equal(saveRes.accountName, "Alex Student");
  assert.equal(adfsLogins, 1);

  // Stored file is 0600 and never contains plaintext password
  const rawStored = await readFile(join(directory, "school-login.json"), "utf8");
  assert.equal(rawStored.includes(expectedPassword), false);
  assert.equal((await stat(join(directory, "school-login.json"))).mode & 0o777, 0o600);

  // GET /api/school-login never exposes plaintext password or full username
  const statusRes = JSON.parse((await callJson(schoolLogin.handle, "GET", "/api/school-login")).raw.toString("utf8"));
  assert.equal(statusRes.configured, true);
  assert.equal(statusRes.maskedUsername, "stu****01");
  assert.equal("password" in statusRes, false);

  // Rotate server session token to simulate overnight ADFS session expiry!
  validSessionToken = "sess-rotated-2";

  const viewer = createMaterialViewer({
    directory,
    privateMode: true,
    canvasBaseUrl: baseUrl,
    schoolLogin,
    complete: async msgs => mockMaterialSummaryEnvelope(msgs)
  });

  const snapshot = {
    materials: [
      { id: "m-poly", courseId: "99", course: "MM5T22", title: "MM5T22 模块1 中文.pdf", source: `${baseUrl}/courses/99/modules/items/777`, live: true }
    ]
  };
  const providers = { readSnapshot: async () => snapshot };

  // Inspect automatically re-logs into ADFS via Python and extracts PDF!
  const inspectRes = await new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([]), { method: "GET", url: "/api/materials/inspect?id=m-poly" });
    const res = {
      status: 200, headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(s, h = {}) { this.status = s; for (const [k, v] of Object.entries(h)) this.headers[k.toLowerCase()] = v; },
      end(c) { this.raw = Buffer.from(c || ""); resolve(this); },
      once() {}, off() {}
    };
    viewer.handle(req, res, "/api/materials/inspect", providers).catch(reject);
  });
  const doc = JSON.parse(inspectRes.raw.toString("utf8"));
  assert.equal(doc.canInlinePdf, true);
  assert.equal(doc.filename, "MM5T22 模块1 中文.pdf");
  assert.equal(adfsLogins, 2); // Automatically re-authenticated once after session expired!

  // Pure-Python full workspace sync fetches courses, assignments, and module materials directly
  const syncedWorkspace = await schoolLogin.syncCanvas();
  assert.equal(syncedWorkspace.counts.courses, 1);
  assert.equal(syncedWorkspace.counts.assignments, 1);
  assert.equal(syncedWorkspace.counts.materials, 1);
  assert.equal(syncedWorkspace.assignments[0].id, "canvas-99-301");
  assert.equal(syncedWorkspace.materials[0].id, "canvas-material-99-777");
});
