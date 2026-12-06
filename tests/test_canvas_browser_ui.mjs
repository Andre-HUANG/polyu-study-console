import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("private Vue workspace connects to Chrome, keeps stale assignments during verification and resumes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "canvas-ui-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vue = join(root, "node_modules", "vue");
  await mkdir(vue, { recursive: true });
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(vue, "package.json"), '{"type":"module","main":"index.js"}');
  await cp(new URL("../web/vendor/vue.esm-browser.prod.js", import.meta.url), join(vue, "index.js"));
  await cp(new URL("../web/src/", import.meta.url), join(root, "src"), { recursive: true });
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { dataset: { deployment: "private" } }, createElement: () => ({}) });
  const src = (name) => import(pathToFileURL(join(root, "src", name)).href);
  const { state, loadStatus, browserCanvasNeedsLogin, browserSubmissionUnknown, toggleComplete, isComplete } = await src("store.js");
  const { default: Settings } = await src("components/PrivateConnections.js");
  const { default: Assignments } = await src("views/AssignmentsView.js");
  const { default: Materials } = await src("views/MaterialsView.js");
  const { default: Overlays } = await src("components/Overlays.js");
  const { default: Row } = await src("components/AssignmentRow.js");
  const { compile } = await import(pathToFileURL(join(vue, "index.js")).href);
  for (const view of [Settings, Assignments, Materials, Row, Overlays.components.AssignmentDrawer]) compile(view.template, { decodeEntities: (text) => text });

  const snapshot = {
    courses: [{ id: "1", name: "Design" }, { id: "2", name: "Math" }],
    assignments: [{ id: "a", title: "Portfolio", courseId: "1", due: "2021-01-01T00:00:00Z" }],
    materials: [], fetchedAt: "2025-01-01T09:00:00Z"
  };
  let connected = false;
  let active = false;
  let calendarConnected = false;
  let needsAuth = true;
  let refreshes = 0;
  const authCode = "CANVAS_BROWSER_LOGIN_REQUIRED";
  t.mock.method(globalThis, "fetch", async (url, { method }) => {
    if (url.endsWith("/status")) return Response.json({
      app: { browserEnabled: true }, canvas: { source: active ? "browser" : calendarConnected ? "calendar" : null, connectionId: active ? "first" : null,
        configured: active || calendarConnected, calendarConnected, browserConnected: connected, browserNeedsLogin: connected && needsAuth }
    });
    if (url.endsWith("/api/integrations/canvas/calendar")) {
      assert.equal(method, "DELETE");
      calendarConnected = false;
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/browser/canvas/courses")) {
      if (method === "DELETE") { connected = active = false; return Response.json({ ok: true }); }
      assert.equal(method, "POST");
      connected = true;
      if (needsAuth) return Response.json({ code: authCode, message: "请登录学校账号" }, { status: 409 });
      active = true;
      return Response.json({ ok: true });
    }
    assert.match(url, /api\/canvas\/sync/);
    assert.equal(method, "GET");
    if (url.endsWith("?refresh=1")) refreshes++;
    return Response.json({ ...snapshot,
      events: calendarConnected ? [{ id: "event", title: "Lecture", course: "Design", start: "2025-01-01T09:00Z" }] : [],
      ...(needsAuth && active && { warning: "显示上次同步的数据", warningCode: authCode })
    });
  });
  const page = Assignments.setup();
  const settings = Settings.setup();
  await loadStatus();
  assert.equal(page.canStartBrowser.value, true);
  await page.refresh();
  assert.equal(browserCanvasNeedsLogin.value, true);
  assert.equal(state.integration.canvas.browserConnected, true);
  assert.equal(state.canvasSync.lastSync, null);

  calendarConnected = true;
  needsAuth = false;
  await loadStatus();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.canStartBrowser.value, true);
  await page.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshes, 0);
  assert.deepEqual(state.courses, snapshot.courses);
  assert.equal(browserCanvasNeedsLogin.value, false);
  const calendar = Overlays.components.CalendarDialog.setup();
  calendar.selected.value = "2025-01-01";
  assert.equal(calendar.day.value.events[0].title, "Lecture");
  assert.equal(browserSubmissionUnknown(state.assignments[0]), true);
  assert.equal(browserSubmissionUnknown({ submissionState: "missing" }), false);
  assert.equal(browserSubmissionUnknown({ submissionState: "submitted" }), false);
  toggleComplete("a");
  assert.equal(isComplete(state.assignments[0]), true);
  assert.equal(browserSubmissionUnknown(state.assignments[0]), true);
  toggleComplete("a");
  page.filter.value = "all";
  assert.equal(page.groups.value[0].items[0].title, "Portfolio");
  page.course.value = "2";
  assert.equal(page.groups.value.length, 0);
  needsAuth = true;
  await page.refresh();
  assert.equal(refreshes, 1);
  assert.equal(browserCanvasNeedsLogin.value, true);
  assert.equal(state.canvasSync.lastSync, snapshot.fetchedAt);
  assert.equal(calendar.day.value.events[0].title, "Lecture");
  assert.deepEqual(state.assignments, snapshot.assignments);
  needsAuth = false;
  await page.refresh();
  assert.equal(browserCanvasNeedsLogin.value, false);
  await settings.disconnectCalendar();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calendar.day.value.events, []);
  assert.deepEqual(state.assignments, snapshot.assignments);
  await settings.stopBrowserCourses();
  assert.deepEqual(state.courses, []);
  assert.deepEqual(state.assignments, []);
});
