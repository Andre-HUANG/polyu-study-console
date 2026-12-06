import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("course pages filter current and legacy records, preserve unknown submission state and open safe module links", async t => {
  const root = await mkdtemp(join(tmpdir(), "polyflow-course-views-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vue = join(root, "node_modules", "vue");
  await mkdir(vue, { recursive: true });
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(vue, "package.json"), '{"type":"module","main":"index.js"}');
  await cp(new URL("../web/vendor/vue.esm-browser.prod.js", import.meta.url), join(vue, "index.js"));
  await cp(new URL("../web/src/", import.meta.url), join(root, "src"), { recursive: true });
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { dataset: { deployment: "private" } }, createElement: () => ({}) });
  const src = name => import(pathToFileURL(join(root, "src", name)).href);
  const { state } = await src("store.js");
  const { nextTick } = await import(pathToFileURL(join(vue, "index.js")));
  const { default: Assignments } = await src("views/AssignmentsView.js");
  const { default: Materials } = await src("views/MaterialsView.js");
  const { default: Row } = await src("components/AssignmentRow.js");
  const { default: Card } = await src("components/MaterialCard.js");
  const { courseModulesLink } = await src("courseFilters.js");

  state.integration.canvas.source = "device";
  state.integration.canvas.baseUrl = "https://canvas.example.test";
  state.courses = [{ id: "17", code: "CS101", name: "Systems" }, { id: "21", name: "Design" }];
  state.assignments = [
    { id: "a", course: "Systems", title: "Lab", due: "" },
    { id: "b", courseId: "17", course: "Systems", title: "Quiz", isSubmitted: true, due: "" },
    { id: "c", courseId: "21", course: "Design", title: "Essay", due: "" },
    { id: "d", course: "Systems", title: "Class attendance", category: "attendance", due: "" }
  ];
  state.route = "assignments";
  state.routeParams = { course: "17", filter: "undated" };
  const page = Assignments.setup();
  assert.deepEqual(page.groups.value.flatMap(g => g.items.map(a => a.id)), ["a"]);
  assert.deepEqual(page.progress.value, { done: 1, total: 2, percent: 50 });
  page.filter.value = "all";
  assert.deepEqual(page.groups.value.map(g => g.key), ["undated", "done"]);
  state.routeParams = { course: "Design", filter: "undated" };
  await nextTick();
  assert.equal(page.groups.value[0].items[0].id, "c");
  state.integration.canvas.source = "browser";
  const row = Row.setup({ a: state.assignments[0] });
  assert.equal(row.browserSubmissionUnknown(state.assignments[0]), true);
  assert.equal(row.badge.value.label, "无截止时间");
  const badgeAt = hours => Row.setup({ a: { id: "deadline", due: new Date(Date.now() + hours * 3600000).toISOString() } }).badge;
  const upcomingBadge = badgeAt(24);
  state.preferences.deadlineAlerts = true;
  const warning = upcomingBadge.value;
  assert.equal(warning.tone, "warn");
  assert.equal(badgeAt(72).value.tone, "quiet");
  state.preferences.deadlineAlerts = false;
  assert.deepEqual(upcomingBadge.value, { label: warning.label, tone: "quiet" });
  assert.equal(badgeAt(-24).value.tone, "danger");

  state.route = "materials";
  state.routeParams = { course: "17" };
  state.materials = [
    { id: "p", courseId: "17", course: "Systems", title: "Notes.pdf", type: "PDF", meta: "Week One · Canvas" },
    { id: "s", course: "Systems", title: "Lecture.key", type: "SLIDES", meta: "Week Two · Canvas" },
    { id: "z", courseId: "21", course: "Design", title: "Files.zip", type: "ZIP", meta: "Readings · Canvas" }
  ];
  state.saved = new Set(["s"]);
  const library = Materials.setup();
  assert.deepEqual(library.list.value.map(m => m.id), ["p", "s"]);
  assert.equal(library.courses.value[0].count, 2);
  assert.deepEqual(library.groups.value.map(g => [g.key, g.count]), [["17", 2]]);
  library.query.value = "week two";
  assert.equal(library.list.value[0].id, "s");
  library.query.value = "";
  library.type.value = "pdf";
  assert.deepEqual(library.list.value.map(m => m.id), ["p"]);
  library.type.value = "";
  library.savedOnly.value = true;
  assert.deepEqual(library.list.value.map(m => m.id), ["s"]);
  const card = Card.setup({ m: state.materials[1] });
  assert.equal(card.saved.value, true);
  state.routeParams = { course: "21", query: "压缩" };
  await nextTick();
  assert.equal(library.savedOnly.value, false);
  assert.deepEqual(library.groups.value[0].modules.map(m => m.name), ["Readings"]);
  assert.equal(library.shortcuts.value[1].url, "https://canvas.example.test/courses/21/modules");
  assert.equal(courseModulesLink("https://canvas.example.test", "../21"), null);
  assert.equal(courseModulesLink("javascript:alert(1)", "17"), null);
  state.materials = [];
  assert.equal(library.groups.value.length, 0);
  assert.equal(library.shortcuts.value.length, 2);
});
