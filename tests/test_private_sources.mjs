import { basicAuthorization } from "./http-fixture.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createPrivateServer } from "../server/private-server.mjs";

const origin = "https://planner.example.test";
const campus = "https://school.example.test";
const settings = "/api/integrations/status";
const calendar = "/api/integrations/canvas/calendar";
const testSecret = "personal-feed-fixture";
const feed = campus + "/feeds/calendars/" + testSecret + ".ics";
const browserCanvas = "/api/browser/canvas";
const browserCourses = "/api/browser/canvas/courses";
const browserOutlook = "/api/browser/outlook";

async function browserFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "pfb-"));
  const socket = join(directory, "view.sock");
  const replies = new Map();
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method, path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie });
    const [status, data] = replies.get(req.url) || [409, { message: "请先在服务器浏览器中打开对应视图。" }];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  });
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  return { socket, replies, calls };
}

function calendarText(title) {
  return ["BEGIN:VCALENDAR","VERSION:2.0","BEGIN:VEVENT","UID:assignment-7",
    "DTSTART:20261129T050000Z","SUMMARY:" + title,"URL:" + campus + "/courses/1/assignments/7",
    "END:VEVENT","END:VCALENDAR"].join("\r\n");
}

async function workspace(t, device = false, extra = {}) {
  const dataRoot = await mkdtemp(join(tmpdir(), "polyflow-private-source-"));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const password = randomBytes(24).toString("hex");
  const syncKey = device ? randomBytes(32).toString("hex") : undefined;
  const key = randomBytes(32);
  const authorization = basicAuthorization("polyflow", password);
  const options = { dataRoot, appName: "PolyFlow fixture", canvasBaseUrl: campus, origin, password, syncKey, getKey: async () => key, ...extra };
  let router = createPrivateServer(options);

  async function call(path, method = "GET", body, headers = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.url = path;
    req.method = method;
    req.headers = { authorization, origin, "content-type": "application/json", ...headers };
    const res = {
      status: 200, headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers = {}) {
        this.status = status;
        for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
      },
      end(content = "") {
        this.content = content;
        this.body = this.headers["content-type"]?.includes("application/json") ? JSON.parse(content) : null;
      }
    };
    try { res.handled = await router(req, res, new URL(path, origin)); }
    catch (err) {
      assert.equal(typeof err.status, "number", err.stack);
      res.status = err.status;
      res.body = { code: err.code, message: err.message };
    }
    assert.ok(!JSON.stringify(res.body)?.includes(testSecret), "calendar URL must not reach callers");
    return res;
  }
  return { call, syncKey, dataRoot, restart: () => { router = createPrivateServer(options); } };
}

test("owner-only calendar connection works without a device key, survives restart and keeps its URL private", async (t) => {
  let fetchCount = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    fetchCount++;
    assert.equal(String(url), feed);
    assert.equal(options.redirect, "manual");
    return new Response(calendarText("Direct source assignment"));
  });
  const w = await workspace(t);
  assert.equal((await w.call("/")).handled, false); // Authenticated static shell goes to the web server.
  assert.equal((await w.call(settings, "GET", undefined, { authorization: "" })).status, 401);
  assert.equal((await w.call(settings)).body.app.personalTasksSync, true);
  assert.equal((await w.call("/api/device-sync/canvas", "PUT", {}, { authorization: "Bearer guessed" })).status, 404);
  assert.equal((await w.call(calendar, "POST", { url: feed }, { authorization: "" })).status, 401);
  assert.equal((await w.call(calendar, "POST", { url: feed }, { origin: "https://foreign.example.test" })).status, 403);
  assert.equal(fetchCount, 0);
  assert.equal((await w.call(calendar, "POST", { url: feed })).status, 200);
  assert.equal((await w.call(settings)).body.canvas.source, "calendar");
  const next = await w.call("/api/canvas/sync?refresh=1");
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.assignments.map((a) => a.title), ["Direct source assignment"]);
  assert.equal(next.body.materials.length, 0);
  assert.ok(fetchCount > 0);
  const files = await readdir(join(w.dataRoot, "private"), { withFileTypes: true });
  for (const file of files.filter((entry) => entry.isFile())) {
    assert.ok(!(await readFile(join(w.dataRoot, "private", file.name), "utf8")).includes(testSecret), "private feed saved in plaintext");
  }
  w.restart();
  assert.equal((await w.call(settings)).body.canvas.source, "calendar");
  assert.equal((await w.call("/api/canvas/sync?refresh=1")).body.assignments[0].title, "Direct source assignment");
  assert.equal((await w.call(calendar, "DELETE", undefined, { origin: "https://foreign.example.test" })).status, 403);
  assert.equal((await w.call(calendar, "DELETE")).status, 200);
  assert.equal((await w.call(settings)).body.canvas.configured, false);
  assert.equal((await w.call("/api/canvas/sync")).status, 404);
});

test("direct Canvas data takes precedence over device snapshots and disconnect restores the device source", async (t) => {
  let visible = "Calendar assignment";
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), feed);
    return new Response(calendarText(visible));
  });
  const w = await workspace(t, true);
  const upload = {
    fetchedAt: new Date().toISOString(), courses: [], materials: [],
    assignments: [{ id: "test-assignment", title: "From device" }]
  };
  assert.equal((await w.call("/api/device-sync/canvas", "PUT", upload, { authorization: "Bearer " + w.syncKey })).status, 200);
  assert.equal((await w.call("/api/canvas/sync")).body.assignments[0].title, "From device");
  assert.equal((await w.call(calendar, "POST", { url: feed })).status, 200);
  visible = "Updated calendar assignment";
  assert.equal((await w.call("/api/canvas/sync?refresh=1")).body.assignments[0].title, visible);
  assert.equal((await w.call(calendar, "DELETE")).status, 200);
  assert.equal((await w.call(settings)).body.canvas.source, "device");
  assert.equal((await w.call("/api/canvas/sync")).body.assignments[0].title, "From device");
});

test("private browser access is owner-only; same-origin imports use fixed local requests and hide the Canvas feed", async (t) => {
  const helper = await browserFixture(t);
  const w = await workspace(t, true, { browserSocket: helper.socket });
  const access = "/api/browser/access";
  const outsider = { origin: "https://foreign.example.test" };
  const disabled = await workspace(t, false, { browserSocket: "" });
  assert.equal((await disabled.call(settings)).body.app.browserEnabled, false);
  assert.equal((await disabled.call(access)).status, 404);
  assert.equal((await disabled.call(browserCanvas, "POST")).status, 404);
  assert.equal((await w.call(settings)).body.app.browserEnabled, true);
  assert.equal((await w.call(access, "GET", undefined, { authorization: "" })).status, 401);
  assert.equal((await w.call(access, "GET", undefined, { authorization: "Bearer " + w.syncKey })).status, 401);
  assert.equal((await w.call(access)).status, 204);
  for (const [path, method] of [[browserCanvas, "POST"], [browserCourses, "POST"], [browserCourses, "DELETE"], [browserOutlook, "POST"], [browserOutlook, "DELETE"]]) {
    assert.equal((await w.call(path, method, undefined, { authorization: "" })).status, 401);
    assert.equal((await w.call(path, method, undefined, outsider)).status, 403);
  }
  assert.deepEqual(helper.calls, []);
  const stopped = await workspace(t, false, { browserSocket: helper.socket + ".missing" });
  assert.equal((await stopped.call(browserCanvas, "POST")).body.code, "BROWSER_UNAVAILABLE");
  assert.equal((await w.call(browserCanvas, "POST")).body.code, "BROWSER_VIEW_REQUIRED");
  helper.replies.set("/canvas/feed", [503, { message: "Provider details " + feed }]);
  assert.equal((await w.call(browserCanvas, "POST")).body.code, "BROWSER_UNAVAILABLE");
  assert.equal((await w.call(settings)).body.canvas.configured, false);
  helper.replies.set("/canvas/feed", [200, { url: feed }]);
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), feed);
    return new Response(calendarText("Browser calendar assignment"));
  });
  const imported = await w.call(browserCanvas, "POST", undefined, { cookie: "unrelated=fixture" });
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.body, { ok: true });
  assert.ok(!JSON.stringify(imported.headers).includes(testSecret));
  assert.ok(helper.calls.every((req) => req.method === "POST" && req.path === "/canvas/feed" && !req.authorization && !req.cookie));
  w.restart();
  assert.equal((await w.call(settings)).body.canvas.source, "calendar");
  assert.equal((await w.call("/api/canvas/sync")).body.assignments[0].title, "Browser calendar assignment");
  for (const file of await readdir(join(w.dataRoot, "private"))) {
    assert.ok(!(await readFile(join(w.dataRoot, "private", file), "utf8")).includes(testSecret));
  }
});

test("browser course sync retries after school sign-in, retains the last complete result, and restores the calendar on disconnect", async (t) => {
  let nextTick;
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    assert.equal(ms, 5 * 60_000);
    nextTick = callback;
    return { unref() {} };
  });
  const helper = await browserFixture(t);
  const w = await workspace(t, true, { browserSocket: helper.socket });
  const sync = "/api/canvas/sync";
  const required = "CANVAS_BROWSER_LOGIN_REQUIRED";
  const locked = [409, { code: required, message: "untrusted provider text" }];
  helper.replies.set("/canvas/courses", locked);
  const secondFeed = campus + "/feeds/calendars/replacement.ics";
  let lecture = "Room A", feedOffline = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.ok([feed, secondFeed].includes(String(url)));
    if (feedOffline) return new Response(null, {status: 503});
    const event = ["BEGIN:VEVENT","UID:lecture","DTSTART:20261130T090000Z",
      "SUMMARY:" + (String(url) === secondFeed ? "Replacement activity" : lecture),"END:VEVENT","END:VCALENDAR"].join("\r\n");
    return new Response(calendarText("Calendar assignment").replace("END:VCALENDAR", event));
  });
  assert.equal((await w.call(calendar, "POST", { url: feed })).status, 200);
  // Existing installations saved the feed and its verified data in two files.
  const feedPath = join(w.dataRoot, "private", "canvas-calendar-connection.json");
  const { data, ...oldConnection } = JSON.parse(await readFile(feedPath, "utf8"));
  await writeFile(join(w.dataRoot, "private", "direct-canvas.json"), JSON.stringify({ id: oldConnection.id, data }));
  await writeFile(feedPath, JSON.stringify(oldConnection));
  const started = await w.call(browserCourses, "POST");
  assert.equal(started.status, 409);
  assert.equal(started.body.code, required);
  assert.doesNotMatch(started.body.message, /untrusted/);
  let state = (await w.call(settings)).body.canvas;
  assert.equal(state.source, "calendar");
  assert.equal(state.browserConnected, true);
  assert.equal(state.browserNeedsLogin, true);
  assert.equal((await w.call(sync)).body.assignments[0].title, "Calendar assignment");

  const fetchedAt = new Date().toISOString();
  const result = { fetchedAt, courses: [{ id: "1", name: "Writing" }], materials: [],
    assignments: [{ id: "a-2", title: "From assignment list", courseId: "1", privateField: "hidden" }] };
  helper.replies.set("/canvas/courses", [200, result]);
  await nextTick();
  const refreshed = await w.call(sync);
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.body.assignments.map(a => a.title), ["From assignment list"]);
  assert.deepEqual(refreshed.body.events.map(e => e.title), ["Room A"]);
  assert.equal(refreshed.body.counts.events, 1);
  assert.ok(!Object.hasOwn(refreshed.body.assignments[0], "privateField"));
  const numCalls = helper.calls.length;
  assert.deepEqual((await w.call(sync)).body, refreshed.body);
  assert.equal(helper.calls.length, numCalls);
  state = (await w.call(settings)).body.canvas;
  assert.deepEqual([state.source, state.browserNeedsLogin, state.calendarConnected], ["browser", false, true]);
  const id = state.connectionId;

  helper.replies.set("/canvas/courses", locked);
  lecture = "Room B";
  const stale = await w.call(sync + "?refresh=1");
  assert.equal(stale.status, 200);
  assert.equal(stale.body.warningCode, required);
  assert.ok(stale.body.warning);
  assert.equal(stale.body.fetchedAt, fetchedAt);
  assert.deepEqual(stale.body.assignments, refreshed.body.assignments);
  assert.equal(stale.body.events[0].title, "Room B");
  w.restart();
  assert.equal((await w.call(settings)).body.canvas.browserNeedsLogin, true);
  assert.equal((await w.call(sync)).body.warningCode, required);
  helper.replies.set("/canvas/courses", [200, { ...result, courses: [{}] }]);
  const partial = await w.call(sync + "?refresh=1");
  assert.deepEqual(partial.body.assignments, refreshed.body.assignments);
  assert.ok(partial.body.warning);
  assert.equal((await w.call(settings)).body.canvas.connectionId, id);
  helper.replies.set("/canvas/courses", [200, result]);
  feedOffline = true;
  const staleCalendar = await w.call(sync + "?refresh=1");
  assert.deepEqual(staleCalendar.body.assignments, refreshed.body.assignments);
  assert.equal(staleCalendar.body.events[0].title, "Room B");
  assert.match(staleCalendar.body.warning, /日历/);
  assert.equal(staleCalendar.body.warningCode, undefined);
  assert.equal((await w.call(calendar, "POST", { url: secondFeed })).status, 502);
  assert.equal((await w.call(sync)).body.events[0].title, "Room B");
  feedOffline = false;
  assert.equal((await w.call(sync + "?refresh=1")).body.warning, undefined);
  assert.equal((await w.call(calendar, "POST", { url: secondFeed })).status, 200);
  assert.equal((await w.call(settings)).body.canvas.connectionId, id);
  assert.deepEqual((await w.call(sync)).body.events.map(e => e.title), ["Replacement activity"]);
  assert.equal((await w.call(calendar, "DELETE")).status, 200);
  assert.equal((await w.call(settings)).body.canvas.source, "browser");
  assert.deepEqual((await w.call(sync)).body.events, []);
  assert.equal((await w.call(calendar, "POST", { url: feed })).status, 200);
  assert.deepEqual((await w.call(browserCourses, "DELETE")).body, { ok: true });
  const stoppedAt = helper.calls.length;
  assert.equal((await w.call(settings)).body.canvas.source, "calendar");
  assert.equal((await w.call(sync + "?refresh=1")).body.assignments[0].title, "Calendar assignment");
  assert.equal(helper.calls.length, stoppedAt);
  assert.ok(helper.calls.every((c) => c.method === "POST" && c.path === "/canvas/courses" && !c.authorization && !c.cookie));
});

test("partial browser reads retain only missing course items from a verified matching school account", async (t) => {
  const helper = await browserFixture(t);
  const w = await workspace(t, false, { browserSocket: helper.socket });
  const first = "a".repeat(64), second = "b".repeat(64);
  const courses = ["1", "2", "3"].map(id => ({ id, name: "Course " + id }));
  const item = (courseId, id, title) => ({ courseId, id, title });
  const visible = item("1", "first", "First course");
  const old = item("2", "known", "Earlier name");
  const retained = item("2", "earlier", "Cached lesson");
  const removed = item("3", "removed", "Removed assignment");
  function reply(key, assignments, unavailableCourseIds) {
    helper.replies.set("/canvas/courses", [200, {
      fetchedAt: new Date().toISOString(), courses, assignments, materials: [], sourceAccountKey: key, unavailableCourseIds
    }]);
  }
  const refresh = () => w.call("/api/canvas/sync?refresh=1");
  reply(first, [visible], ["2", "3"]);
  assert.equal((await w.call(browserCourses, "POST")).status, 200);
  const initial = await w.call("/api/canvas/sync");
  assert.match(initial.body.warning, /2 门课程/);
  assert.equal(initial.body.counts.assignments, 1);
  reply(first, [visible, old, retained, removed], []);
  assert.equal((await refresh()).body.warning, undefined);
  w.restart();
  reply(first, [visible, { ...old, title: "Updated name" }], ["2"]);
  const partial = await refresh();
  assert.deepEqual(partial.body.assignments.map(row => row.title), ["First course", "Updated name", "Cached lesson"]);
  assert.match(partial.body.warning, /1 门课程/);
  assert.equal(partial.body.counts.assignments, 3);
  assert.ok(!JSON.stringify(partial.body).includes(first));
  reply(first, [], ["1", "2", "3"]);
  const unavailable = await refresh();
  assert.equal(unavailable.body.warningCode, "BROWSER_CANVAS_INCOMPLETE");
  assert.equal(unavailable.body.fetchedAt, partial.body.fetchedAt);
  assert.deepEqual(unavailable.body.assignments, partial.body.assignments);
  reply(second, [], ["1", "2", "3"]);
  assert.equal((await refresh()).status, 409);
  reply(second, [visible], ["2"]);
  assert.deepEqual((await refresh()).body.assignments.map(row => row.id), ["first"]);
  reply(second, [visible, old], []);
  await refresh();
  reply(undefined, [visible], ["2"]);
  assert.deepEqual((await refresh()).body.assignments.map(row => row.id), ["first"]);
  reply(undefined, [], ["999"]);
  const invalid = await refresh();
  assert.ok(invalid.body.warningCode);
  assert.deepEqual(invalid.body.assignments.map(row => row.id), ["first"]);
});

test("browser material snapshots replace readable courses and retain empty unavailable courses for the same account", async (t) => {
  const helper = await browserFixture(t);
  const w = await workspace(t, false, { browserSocket: helper.socket });
  const account = "a".repeat(64);
  const courses = ["1", "2", "3", "4"].map(id => ({ id, name: "Course " + id }));
  const material = (courseId, version) => ({ courseId, id: courseId + "-" + version, title: version });
  function reply(materials, unavailableCourseIds = [], unavailableMaterialCourseIds = [], sourceAccountKey = account) {
    helper.replies.set("/canvas/courses", [200, { fetchedAt: new Date().toISOString(), courses, assignments: [],
      materials, unavailableCourseIds, unavailableMaterialCourseIds, sourceAccountKey }]);
  }
  const refresh = () => w.call("/api/canvas/sync?refresh=1");
  reply(courses.map(c => material(c.id, "old")));
  assert.equal((await w.call(browserCourses, "POST")).status, 200);
  w.restart();
  // Course 1 has replacement material; 2 and 3 are unavailable for different
  // reasons; 4 is positively empty. Only 2 and 3 should reuse prior material.
  reply([material("1", "new")], ["1", "3"], ["1", "2"]);
  const partial = (await refresh()).body;
  assert.deepEqual(partial.materials.map(m => m.id), ["1-new", "2-old", "3-old"]);
  assert.equal(partial.counts.materials, 3);
  assert.match(partial.warning, /2 份资料/);
  reply([material("4", "home")], courses.map(c => c.id));
  const onlyModules = (await refresh()).body;
  assert.deepEqual(onlyModules.materials.map(m => m.id), ["4-home", "1-new", "2-old", "3-old"]);
  reply([], [], ["999"]);
  assert.equal((await refresh()).body.warningCode, "CANVAS_BROWSER_READ_FAILED");
  reply([], [], ["2"], "b".repeat(64));
  const other = (await refresh()).body;
  assert.deepEqual(other.materials, []);
  assert.equal(other.counts.materials, 0);
});

test("flagged browser mail survives a failed refresh; deleting the source stops reads and preserves device mail", async (t) => {
  const helper = await browserFixture(t);
  const w = await workspace(t, true, { browserSocket: helper.socket });
  const fetchedAt = new Date().toISOString();
  const deviceMail = { id: "device-mail", subject: "Device only", flagged: true };
  const upload = await w.call("/api/device-sync/outlook", "PUT", { fetchedAt, mails: [deviceMail] }, { authorization: "Bearer " + w.syncKey });
  assert.equal(upload.status, 200);
  const messages = "/api/outlook/sync";
  assert.equal((await w.call(browserOutlook, "POST")).status, 409);
  assert.equal((await w.call(settings)).body.outlook.source, "device");
  helper.replies.set("/outlook/flagged", [200, { fetchedAt, mails: [
    { id: "read", subject: "Flagged from visible list", flagged: true },
    { id: "skip", subject: "No flag", flagged: false }
  ] }]);
  assert.deepEqual((await w.call(browserOutlook, "POST")).body, { ok: true });
  const connected = (await w.call(settings)).body.outlook;
  assert.equal(connected.source, "browser");
  assert.ok(connected.connectionId);
  const before = await w.call(messages);
  assert.deepEqual(before.body.mails.map((mail) => mail.id), ["read"]);
  helper.replies.set("/outlook/flagged", [409, { message: "请保持已标记视图打开。" }]);
  w.restart();
  const stale = await w.call(messages + "?refresh=1");
  assert.equal(stale.status, 200);
  assert.deepEqual(stale.body.mails, before.body.mails);
  assert.equal(stale.body.fetchedAt, before.body.fetchedAt);
  assert.ok(stale.body.warnings.length);
  assert.equal((await w.call(browserOutlook, "POST")).status, 409);
  assert.equal((await w.call(settings)).body.outlook.connectionId, connected.connectionId);
  assert.equal((await w.call(browserOutlook, "DELETE", undefined, { origin: origin + ".invalid" })).status, 403);
  assert.equal((await w.call(settings)).body.outlook.source, "browser");
  const readCount = helper.calls.length;
  assert.deepEqual((await w.call(browserOutlook, "DELETE")).body, { ok: true });
  w.restart();
  assert.equal((await w.call(settings)).body.outlook.source, "device");
  assert.deepEqual((await w.call(messages + "?refresh=1")).body.mails.map((mail) => mail.id), ["device-mail"]);
  assert.equal((await w.call(browserOutlook, "DELETE")).status, 200);
  assert.equal(helper.calls.length, readCount);
  assert.ok(!(await readdir(join(w.dataRoot, "private"))).includes("browser-outlook.json"));
});

test("the desktop ticket authorizes only same-origin socket checks for a limited time", async (t) => {
  const socket = "/api/browser/socket-access";
  const ticket = "/api/browser/ticket";
  const opts = { browserSocket: "fixture-unused-view.sock" };
  const w = await workspace(t, true, opts);
  const anonymous = { authorization: "" };
  assert.equal((await w.call(ticket, "GET", undefined, anonymous)).status, 401);
  assert.equal((await w.call(ticket, "GET", undefined, { authorization: "Bearer " + w.syncKey })).status, 401);
  assert.equal((await w.call(ticket, "GET", undefined, { origin: "https://foreign.example.test" })).status, 403);
  assert.equal((await w.call(ticket, "GET", undefined, { origin: undefined, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await w.call(socket, "GET", undefined, anonymous)).status, 401);
  assert.equal((await w.call(socket)).status, 204); // Browsers which supply the owner authentication header still work.
  const issued = await w.call(ticket + "?next=https://foreign.example.test/", "GET", undefined, { origin: undefined, "sec-fetch-site": "same-origin" });
  assert.equal(issued.status, 303);
  const setCookie = issued.headers["set-cookie"];
  const [cookie, ...attributes] = setCookie.split("; ");
  assert.match(cookie, /^__Secure-polyflow-desktop=[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(new Set(attributes), new Set(["Path=/school-browser/socket", "Max-Age=300", "HttpOnly", "Secure", "SameSite=Strict"]));
  assert.equal(issued.headers["cache-control"], "no-store");
  assert.equal(issued.headers["referrer-policy"], "no-referrer");
  assert.ok(!issued.headers.location.includes(cookie.split("=")[1]));
  assert.equal(issued.content, "");
  const destination = new URL(issued.headers.location, origin);
  assert.equal(destination.origin, origin);
  assert.equal(destination.pathname, "/school-browser/vnc.html");
  assert.deepEqual(Object.fromEntries(destination.searchParams), {
    host: new URL(origin).hostname, port: "443", encrypt: "true", path: "school-browser/socket", autoconnect: "true", resize: "scale"
  });
  const cookieOnly = { ...anonymous, cookie };
  assert.equal((await w.call(socket, "GET", undefined, { ...cookieOnly, cookie: "theme=dark; " + cookie })).status, 204);
  const forged = cookie.slice(0, -1) + (cookie.endsWith("x") ? "y" : "x");
  assert.equal((await w.call(socket, "GET", undefined, { ...anonymous, cookie: forged })).status, 401);
  assert.equal((await w.call(socket, "GET", undefined, { ...cookieOnly, origin: undefined })).status, 403);
  assert.equal((await w.call(socket, "GET", undefined, { ...cookieOnly, origin: "https://foreign.example.test" })).status, 403);
  assert.equal((await w.call(socket, "POST", undefined, cookieOnly)).status, 401);
  for (const path of [ticket, "/api/browser/access", settings, "/api/personal-tasks", "/school-browser/vnc.html", "/"]) {
    assert.equal((await w.call(path, "GET", undefined, cookieOnly)).status, 401);
  }
  assert.equal((await w.call(browserOutlook, "POST", undefined, cookieOnly)).status, 401);
  const second = await w.call(ticket);
  const secondCookie = second.headers["set-cookie"].split(";")[0];
  assert.notEqual(secondCookie, cookie);
  assert.equal((await w.call(socket, "GET", undefined, cookieOnly)).status, 204);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 300_001);
  assert.equal((await w.call(socket, "GET", undefined, cookieOnly)).status, 401);
  const fresh = (await w.call(ticket)).headers["set-cookie"].split(";")[0];
  assert.equal((await w.call(socket, "GET", undefined, { ...anonymous, cookie: fresh })).status, 204);
  w.restart();
  assert.equal((await w.call(socket, "GET", undefined, { ...anonymous, cookie: fresh })).status, 401);
  const disabled = await workspace(t, false, { browserSocket: "" });
  assert.equal((await disabled.call(ticket)).status, 404);
  assert.equal((await disabled.call(socket)).status, 404);
  const explicitOrigin = "https://private.example.test:9443";
  const nonstandardPort = await workspace(t, false, { ...opts, origin: explicitOrigin });
  const redirect = await nonstandardPort.call(ticket, "GET", undefined, { origin: undefined, host: "untrusted.example.test" });
  const query = new URL(redirect.headers.location, explicitOrigin).searchParams;
  assert.equal(query.get("host"), "private.example.test");
  assert.equal(query.get("port"), "9443");
});

test("desktop transport requests require owner Basic, the exact origin and an enabled browser", async (t) => {
  const disabled = await workspace(t, true, { browserSocket: "" });
  const w = await workspace(t, true, { browserSocket: join(disabled.dataRoot, "missing-helper.sock") });
  const cookie = (await w.call("/api/browser/ticket")).headers["set-cookie"].split(";")[0];
  for (const operation of ["open", "read", "write", "close"]) {
    const path = "/api/browser/desktop/" + operation;
    assert.equal((await w.call(path, "POST", undefined, { authorization: "" })).status, 401);
    assert.equal((await w.call(path, "POST", undefined, { authorization: "", cookie })).status, 401);
    assert.equal((await w.call(path, "POST", undefined, { authorization: "Bearer " + w.syncKey })).status, 401);
    assert.equal((await w.call(path, "POST", undefined, { origin: "https://foreign.example.test" })).status, 403);
    assert.equal((await w.call(path, "POST", undefined, { origin: undefined })).status, 403);
    const blocked = await disabled.call(path, "POST");
    assert.equal(blocked.status, 404);
    assert.equal(blocked.body.code, "BROWSER_DISABLED");
    assert.equal((await w.call(path, "GET")).status, 405);
  }
  const offline = await w.call("/api/browser/desktop/open", "POST");
  assert.equal(offline.status, 503);
  assert.equal(offline.body.code, "DISPLAY_UNAVAILABLE");
  assert.equal((await w.call("/api/browser/desktop/other", "POST")).status, 404);
});

test("Canvas school login takes over from the calendar and disconnect restores the original feed", async (t) => {
  for (const [name, value] of Object.entries({ CANVAS_OAUTH_CLIENT_ID: "10000000000123", CANVAS_OAUTH_CLIENT_SECRET: "synthetic-school-secret" })) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.href === feed) return new Response(calendarText("Feed assignment"));
    assert.equal(url.origin, campus);
    assert.equal(url.pathname, "/login/oauth2/token");
    if (options.method === "DELETE") return new Response(null, { status: 200 });
    return Response.json({ token_type: "Bearer", expires_in: 3600, access_token: "test-school-access", refresh_token: "test-school-refresh" });
  });
  const w = await workspace(t, false, {
    fetchCanvasToken: async (_previous, token) => {
      assert.equal(token, "test-school-access");
      return { courses: [{ id: "103" }], assignments: [], materials: [], fetchedAt: new Date().toISOString() };
    }
  });
  assert.equal((await w.call(calendar, "POST", { url: feed })).status, 200);
  assert.equal((await w.call(settings)).body.canvas.oauthEnabled, true);
  const path = "/api/canvas/authorize";
  const start = await w.call(path, "POST", {});
  assert.equal(start.status, 200);
  const official = new URL(start.body.url);
  assert.equal(official.origin, campus);
  const callback = new URL(official.searchParams.get("redirect_uri"));
  assert.equal(callback.origin, origin);
  callback.search = new URLSearchParams({ state: official.searchParams.get("state"), code: "test-canvas-code" });
  const cookie = start.headers["set-cookie"].split(";")[0];
  const done = await w.call(callback.pathname + callback.search, "GET", undefined, { cookie });
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, "/?connected=canvas#settings");
  assert.equal((await w.call(settings)).body.canvas.source, "oauth");
  assert.equal((await w.call("/api/canvas/sync")).body.courses[0].id, "103");
  assert.equal((await w.call(calendar, "POST", { url: feed })).status, 409);
  assert.equal((await w.call(path, "DELETE")).status, 200);
  assert.equal((await w.call(settings)).body.canvas.source, "calendar");
  assert.equal((await w.call("/api/canvas/sync")).body.assignments[0].title, "Feed assignment");
});

test("Microsoft callback is owner-bound; a new consent cannot reuse another account's private mail cache", async (t) => {
  const names = { MS_GRAPH_CLIENT_ID: "360254cd-f3fe-4712-8515-b0ab50c77de9", MS_GRAPH_CLIENT_SECRET: "synthetic-client-secret", MS_GRAPH_TENANT_ID: "organizations" };
  for (const [name, value] of Object.entries(names)) {
    const prior = process.env[name];
    process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
  let user = "first";
  let serviceOffline = false;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.origin === "https://login.microsoftonline.com" && url.pathname.endsWith("/token")) {
      return Response.json({ token_type: "Bearer", expires_in: 3600, access_token: "test-access-" + user, refresh_token: "test-refresh-" + user });
    }
    assert.equal(url.origin, "https://graph.microsoft.com");
    if (serviceOffline) return new Response(null, { status: 503 });
    assert.equal(options.headers.authorization, "Bearer test-access-" + user);
    return Response.json({ value: [{
      id: "id-" + user, subject: "Mail for " + user, receivedDateTime: "2026-11-29T05:00:00Z",
      importance: "high", flag: { flagStatus: "flagged" }, isRead: true,
      from: { emailAddress: { name: "Tutor" } }, webLink: "https://outlook.office.com/mail/inbox/id/test"
    }] });
  });
  const w = await workspace(t);
  const beginPath = "/api/outlook/authorize";
  assert.equal((await w.call(settings)).body.outlook.graphEnabled, true);
  assert.equal((await w.call(beginPath, "POST", {}, { origin: "https://foreign.example.test" })).status, 403);
  async function grant() {
    const first = await w.call(beginPath, "POST", {});
    assert.equal(first.status, 200);
    const authorize = new URL(first.body.url);
    const returned = new URL(authorize.searchParams.get("redirect_uri"));
    returned.search = new URLSearchParams({ state: authorize.searchParams.get("state"), code: "fake-code-" + user });
    const path = returned.pathname + returned.search;
    const cookie = first.headers["set-cookie"].split(";")[0];
    assert.equal((await w.call(path, "GET", undefined, { authorization: "", cookie })).status, 401);
    const done = await w.call(path, "GET", undefined, { cookie });
    assert.equal(done.status, 303);
    assert.ok(done.headers.location.includes("#settings"));
  }
  await grant();
  assert.equal((await w.call(settings)).body.outlook.source, "graph");
  const messages = "/api/outlook/sync?refresh=1";
  const first = await w.call(messages);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.mails.map((m) => m.subject), ["Mail for first"]);
  user = "second";
  serviceOffline = true;
  await grant();
  const afterChange = await w.call(messages);
  assert.ok(!JSON.stringify(afterChange.body).includes("Mail for first"));
  w.restart();
  const restarted = await w.call(messages);
  assert.ok(!JSON.stringify(restarted.body).includes("Mail for first"));
  serviceOffline = false;
  const second = await w.call(messages);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.mails.map((m) => m.subject), ["Mail for second"]);
  assert.equal((await w.call("/api/integrations/outlook", "DELETE")).status, 200);
  assert.equal((await w.call(settings)).body.outlook.configured, false);
  assert.equal((await w.call(messages)).status, 404);
});
