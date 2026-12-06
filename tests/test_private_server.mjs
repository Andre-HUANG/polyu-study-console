import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, copyFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { publishSnapshot } from "../server/publish-snapshot.mjs";
import { basicAuthorization, startFixture } from "./http-fixture.mjs";

const origin = "https://planner.example.test";
const password = randomBytes(18).toString("hex");
const key = randomBytes(32).toString("hex");
const owner = basicAuthorization("polyflow", password);
const device = "Bearer " + key;
const fixture = await startFixture({
  includeWeb: true,
  env: {
    APP_NAME: "Campus Planner", APP_INSTITUTION: "Example University",
    POLYFLOW_PRIVATE_SERVER: "1", POLYFLOW_PUBLIC_ORIGIN: origin,
    POLYFLOW_OWNER_PASSWORD: password, POLYFLOW_SYNC_KEY: key
  }
});

function request(path, { authorization, method = "GET", headers = {}, body } = {}, address = fixture.address) {
  return fetch(address + path, {
    method,
    headers: { ...(authorization && { authorization }), ...headers, ...(body !== undefined && { "content-type": "application/json" }) },
    body: JSON.stringify(body)
  });
}

async function read(path, authorization = owner) {
  const response = await request(path, { authorization });
  assert.equal(response.status, 200, path);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

// Use the deployed HTML marker and the actual shipped Vue/store code to check
// the initial collections, before a status or sync request has finished.
async function checkEmptyWorkstation(html) {
  const deployment = html.match(/data-deployment="([^"]+)"/)?.[1];
  assert.equal(deployment, "private");
  const root = fixture.directory;
  const vue = join(root, "node_modules/vue");
  await mkdir(vue, { recursive: true });
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(vue, "package.json"), '{"type":"module","exports":"./index.js"}');
  await copyFile(join(root, "web/vendor/vue.esm-browser.prod.js"), join(vue, "index.js"));
  await import(pathToFileURL(join(vue, "index.js")));
  globalThis.document = { documentElement: { dataset: { deployment } } };
  globalThis.window = { addEventListener() {} };
  const { state } = await import(pathToFileURL(join(root, "web/src/store.js")));
  for (const section of ["assignments", "materials", "mails", "events"]) assert.deepEqual(state[section], []);
  assert.deepEqual(state.canvasSync.counts, { courses: 0, assignments: 0, materials: 0 });
}

try {
  assert.equal((await request("/healthz")).status, 200);
  for (const path of ["/", "/src/main.js", "/api/integrations/status", "/api/personal-tasks", "/api/workspace-state", "/api/outlook/sync"]) {
    const anonymous = await request(path);
    assert.equal(anonymous.status, 401, path);
    assert.match(anonymous.headers.get("www-authenticate"), /^Basic/);
    assert.equal((await request(path, { authorization: device })).status, 401, path);
  }
  const page = await request("/", { authorization: owner });
  assert.equal(page.status, 200);
  await checkEmptyWorkstation(await page.text());
  const initial = await read("/api/integrations/status");
  assert.equal(initial.app.deployment, "private-server");
  assert.equal(initial.app.name, "Campus Planner");
  assert.equal(initial.app.institution, "Example University");
  assert.equal(initial.app.version, "3.0.0");
  assert.equal(initial.app.workspaceStateSync, true);
  assert.deepEqual(initial.deepseek, { configured: false, model: "deepseek-chat", mock: false });
  assert.equal(initial.canvas.configured, false);
  assert.equal(initial.outlook.configured, false);
  assert.equal(initial.canvas.bridgeEnabled, false);
  assert.equal((await request("/api/canvas/sync", { authorization: owner })).status, 404);
  for (const path of ["/api/integrations/canvas/connect", "/api/integrations/canvas/bridge/login", "/api/integrations/outlook/bridge/login", "/api/integrations/outlook/local/connect"]) {
    assert.equal((await request(path, { authorization: owner, method: "POST", headers: { origin }, body: {} })).status, 404, path);
  }
  for (const authorization of [undefined, owner]) {
    assert.equal((await request("/api/device-sync/outlook", { authorization, method: "PUT", body: {} })).status, 401);
  }

  const tasks = "/api/personal-tasks";
  const id = randomBytes(16).toString("hex");
  const item = tasks + "/" + id;
  const draft = { title: "Take notes", date: "2026-11-30" };
  for (const badOrigin of [null, "https://elsewhere.example.test"]) {
    const headers = badOrigin ? { origin: badOrigin } : {};
    assert.equal((await request(item, { authorization: owner, method: "PUT", headers, body: draft })).status, 403);
  }
  assert.equal((await request(item, { authorization: device, method: "PUT", headers: { origin }, body: draft })).status, 401);
  assert.deepEqual(await read(tasks), { revision: 0, tasks: [] });
  function client(agent) {
    return (path, method = "GET", body) => request(path, {
      authorization: owner, method, body, headers: { origin, "user-agent": agent }
    }).then(async (response) => {
      assert.equal(response.status, 200);
      return response.json();
    });
  }
  const desktop = client("Desktop fixture");
  const phone = client("Mobile fixture");
  const statePath = "/api/workspace-state";
  assert.equal((await phone(statePath)).updatedAt, null);
  for (const method of ["PATCH", "PUT"]) {
    for (const headers of [{}, { origin: "https://other.example.test" }]) {
      assert.equal((await request(statePath, { authorization: owner, method, headers, body: { saved: [] } })).status, 403);
    }
  }
  await desktop(statePath, "PATCH", { completed: ["a1", "a1"], profile: { displayName: "学生" } });
  await phone(statePath, "PUT", { saved: ["m1"], preferences: { autoAi: false } });
  const state = await desktop(statePath);
  assert.deepEqual(state.completed, ["a1"]);
  assert.deepEqual(state.saved, ["m1"]);
  assert.equal(state.profile.displayName, "学生");
  assert.equal(state.preferences.autoAi, false);
  assert.ok(Number.isFinite(Date.parse(state.updatedAt)));
  const invalidState = await request(statePath, { authorization: owner, method: "PATCH", headers: { origin },
    body: { saved: [], preferences: { autoAi: "yes" } } });
  assert.equal(invalidState.status, 400);
  assert.deepEqual(await phone(statePath), state);
  for (const action of ["translate", "summarize", "test"]) {
    const path = "/api/ai/" + action;
    const body = { title: "Fixture", text: "Fixture text" };
    for (const authorization of [undefined, device]) {
      assert.equal((await request(path, { authorization, method: "POST", headers: { origin }, body })).status, 401);
    }
    for (const headers of [{}, { origin: "https://other.example.test" }]) {
      assert.equal((await request(path, { authorization: owner, method: "POST", headers, body })).status, 403);
    }
    assert.equal((await request(path, { authorization: owner })).status, 405);
    const disabled = await request(path, { authorization: owner, method: "POST", headers: { origin }, body });
    assert.equal(disabled.status, 503);
    assert.equal((await disabled.json()).code, "NOT_CONFIGURED");
  }
  const created = await desktop(item, "PUT", draft);
  assert.equal(created.revision, 1);
  assert.deepEqual(await phone(tasks), created);
  await phone(item, "PUT", { done: true });
  assert.equal((await desktop(tasks)).tasks[0].done, true);
  await desktop(item, "DELETE");
  assert.deepEqual((await phone(tasks)).tasks, []);

  const old = new Date(Date.now() - 120000).toISOString();
  const recent = new Date(Date.now() - 60000).toISOString();
  const canvas = {
    fetchedAt: old, courses: [{ id: "1", name: "Example course" }], materials: [],
    assignments: [{ id: "a1", title: "First assignment", source: "https://canvas.example.test/courses/1/assignments/1" }]
  };
  const flagged = { id: "f", subject: "Flagged mail", flagged: true, body: "Local body", link: "https://outlook.example.test/mail/id/1?session=local" };
  const important = { id: "i", subject: "High importance", important: true };
  const ordinary = { id: "o", subject: "Ordinary mail" };
  const outlook = { fetchedAt: old, mails: [flagged, important, ordinary], events: [{ id: "local-calendar" }] };
  process.env.POLYFLOW_REMOTE_URL = fixture.address;
  process.env.POLYFLOW_SYNC_KEY = key;
  assert.equal(await publishSnapshot("canvas", canvas), null);
  assert.equal(await publishSnapshot("outlook", outlook), null);
  assert.deepEqual((await read("/api/canvas/sync")).assignments.map((a) => a.title), ["First assignment"]);
  const mail = await read("/api/outlook/sync");
  assert.deepEqual(mail.mails.map((m) => m.id), ["f", "i"]);
  assert.equal(mail.mails[0].body, undefined);
  assert.equal(mail.mails[0].link, "https://outlook.example.test/mail/id/1");
  assert.deepEqual(mail.events, []);
  const published = await read("/api/integrations/status");
  assert.equal(published.canvas.configured, true);
  assert.equal(published.outlook.configured, true);

  const cleared = { fetchedAt: recent, mails: [{ ...flagged, flagged: false }, important] };
  assert.equal(await publishSnapshot("outlook", cleared), null);
  assert.equal(await publishSnapshot("outlook", outlook), null);
  assert.deepEqual((await read("/api/outlook/sync")).mails.map((m) => m.id), ["i"]);
  const partialCanvas = { ...canvas, fetchedAt: recent, assignments: [], unavailable: { modules: [{ courseId: "1", moduleId: "2" }] } };
  assert.ok(await publishSnapshot("canvas", partialCanvas));
  assert.equal((await read("/api/canvas/sync")).assignments.length, 1);
  assert.ok(await publishSnapshot("outlook", { fetchedAt: new Date().toISOString(), mails: [], priorityComplete: false }));
  assert.deepEqual((await read("/api/outlook/sync")).mails.map((m) => m.id), ["i"]);
  assert.equal((await request("/api/device-sync/canvas", {
    authorization: device, method: "PUT", body: { ...canvas, fetchedAt: "invalid" }
  })).status, 400);
  console.log("Private HTTP workspace, access separation, task sharing and snapshot sync passed");
} finally {
  await fixture.close();
}

test("private AI proxy sends all three requests to the configured provider and reports its model", async t => {
  const model = "fixture-model";
  const apiKey = randomBytes(24).toString("hex");
  const translation = { translationTitle: "测试", paragraphs: ["示例正文"] };
  const summary = { summary: ["收到一封图书馆服务通知。"], deadlines: [], actions: [], actionItems: [], action: "阅读" };
  const legacyReply = { summary: summary.summary[0], action: summary.action };
  const outputs = [JSON.stringify(translation), JSON.stringify(legacyReply), "连接成功", "null", "null"];
  const calls = [];
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const content = outputs[calls.length];
    calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    if (content === undefined) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid key " + apiKey } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const proxy = await startFixture({ env: {
    POLYFLOW_PRIVATE_SERVER: "1", POLYFLOW_PUBLIC_ORIGIN: origin, POLYFLOW_OWNER_PASSWORD: password,
    DEEPSEEK_MODEL: model, DEEPSEEK_BASE_URL: "http://127.0.0.1:" + provider.address().port, DEEPSEEK_API_KEY: apiKey
  } });
  t.after(() => proxy.close());
  const status = await request("/api/integrations/status", { authorization: owner }, proxy.address);
  assert.deepEqual((await status.json()).deepseek, { configured: true, model, mock: false });
  const body = { title: "Fixture title", text: "Synthetic mail body" };
  for (const [action, expected] of [["translate", translation], ["summarize", summary],
    ["test", { ok: true, message: "连接成功", model, mock: false }]]) {
    const res = await request("/api/ai/" + action, { authorization: owner, method: "POST", headers: { origin }, body }, proxy.address);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), expected);
  }
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.path === "/chat/completions" && c.auth === "Bearer " + apiKey && c.body.model === model));
  assert.ok(calls.slice(0, 2).every(c => c.body.messages.at(-1).content.includes(body.text)));
  for (const action of ["translate", "summarize"]) {
    const path = "/api/ai/" + action;
    const options = { authorization: owner, method: "POST", headers: { origin } };
    assert.equal((await request(path, { ...options, body: null }, proxy.address)).status, 400);
    const invalid = await request(path, { ...options, body }, proxy.address);
    assert.equal(invalid.status, 502);
    assert.equal((await invalid.json()).code, "INVALID_AI_RESPONSE");
  }
  const denied = await request("/api/ai/test", { authorization: owner, method: "POST", headers: { origin }, body: {} }, proxy.address);
  assert.equal(denied.status, 502);
  const error = await denied.json();
  assert.equal(error.code, "AI_UPSTREAM_ERROR");
  assert.ok(!error.message.includes(apiKey));
});

test("legacy mode serves the interface while other project files remain private", async t => {
  const site = await startFixture({ env: { POLYFLOW_UI: "legacy" } });
  t.after(site.close);
  await writeFile(join(site.directory, "index.html"), "<title>Demo workspace</title>");
  await writeFile(join(site.directory, "notes.txt"), "local draft");
  assert.equal((await fetch(site.address + "/")).status, 200);
  assert.equal((await fetch(site.address + "/notes.txt")).status, 404);
});


test("the packaged desktop backend only serves the authenticated app window", async t => {
  const desktopKey = randomBytes(32).toString("hex");
  const desktop = await startFixture({
    includeWeb: true,
    env: { POLYFLOW_DESKTOP_KEY: desktopKey }
  });
  t.after(desktop.close);
  for (const path of ["/", "/healthz", "/api/integrations/status"]) {
    assert.equal((await fetch(desktop.address + path)).status, 403);
  }
  const headers = { "X-PolyU-Desktop-Key": desktopKey };
  const response = await fetch(desktop.address + "/api/integrations/status", { headers });
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.app.version, "3.0.0");
  assert.equal(status.canvas.baseUrl, "https://canvas.polyu.edu.hk");
  const page = await fetch(desktop.address + "/", { headers });
  assert.match(await page.text(), /data-deployment="desktop"/);
});
