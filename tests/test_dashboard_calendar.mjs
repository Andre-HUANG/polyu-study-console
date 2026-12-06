import assert from "node:assert/strict";
import test from "node:test";
import { vueFixture } from "./vue-fixture.mjs";

test("the calendar merges HKT deadlines with events and tasks, clamps leap months and preserves a new draft on hash confirmation", async t => {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} }, createElement: () => ({})
  });
  const storage = new Map();
  globalThis.localStorage = { length: 0, getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) };
  globalThis.location = { hash: "#calendar?date=2028-01-31" };
  const { load, vue } = await vueFixture(t);
  const { state } = await load("store.js");
  const { default: Calendar } = await load("views/CalendarView.js");
  const { default: Tasks } = await load("components/PersonalTasks.js");
  state.routeParams = { date: "2028-01-31" };
  state.integration.loading = false;
  state.assignments = [
    { id: "a", title: "报告", due: "2028-02-28T16:01:00Z" },
    { id: "b", title: "Class attendance", due: "2028-02-28T16:01:00Z" }
  ];
  state.events = [{ id: "e", date: "2028-02-29", time: "13:30", title: "课程讲座" }];
  state.canvasEvents = [];
  const calendar = Calendar.setup();
  calendar.shift(1);
  assert.equal(calendar.selected.value, "2028-02-29");
  calendar.draft.value = "准备讲义";
  state.routeParams = { date: "2028-02-29" };
  await vue.nextTick();
  assert.equal(calendar.draft.value, "准备讲义");
  await calendar.add();
  assert.deepEqual(calendar.entries.value.map(e => e.title), ["准备讲义", "报告", "课程讲座"]);
  calendar.draft.value = "备考 506 案例复习";
  calendar.startTime.value = "09:30";
  calendar.endTime.value = "11:00";
  await calendar.add();
  assert.equal(calendar.draft.value, "");
  assert.equal(calendar.startTime.value, "");
  assert.deepEqual(calendar.entries.value.map(e => e.title), ["准备讲义", "报告", "备考 506 案例复习", "课程讲座"]);
  const cell = calendar.cells.value.find(c => c.key === calendar.selected.value);
  assert.equal(cell.total, 4);
  assert.equal(cell.all.length, 4);
  assert.deepEqual(cell.previews.map(e => e.kind), ["task", "due"]);

  calendar.openHover(cell, { currentTarget: { getBoundingClientRect: () => ({ left: 200, top: 180, bottom: 268, width: 112 }) } });
  assert.equal(calendar.hoverDay.value.key, "2028-02-29");
  assert.equal(calendar.hoverDay.value.all.length, 4);
  calendar.closeHoverNow();
  assert.equal(calendar.hoverDay.value, null);

  const schedEntry = calendar.entries.value.find(e => e.kind === "schedule");
  calendar.beginEdit(schedEntry);
  calendar.editForm.title = "备考 506：公司设立与董事职责";
  calendar.editForm.start = "10:00";
  calendar.editForm.end = "12:00";
  calendar.editForm.note = "精读第 1-2 章";
  await calendar.saveEdit();
  const updatedSched = calendar.entries.value.find(e => e.kind === "schedule");
  assert.equal(updatedSched.title, "备考 506：公司设立与董事职责");
  assert.equal(updatedSched.time, "10:00");
  assert.equal(updatedSched.end, "12:00");
  assert.equal(updatedSched.note, "精读第 1-2 章");

  const taskEntry = calendar.entries.value.find(e => e.kind === "task");
  calendar.beginEdit(taskEntry);
  calendar.editForm.title = "整理课堂讲义与错题";
  calendar.editForm.note = "打印 PDF";
  await calendar.saveEdit();
  const updatedTask = calendar.entries.value.find(e => e.kind === "task");
  assert.equal(updatedTask.title, "整理课堂讲义与错题");
  assert.equal(updatedTask.note, "打印 PDF");
  assert.ok(calendar.cells.value.length % 7 === 0);
  const form = Tasks.setup();
  state.courses = [{ id: "1", code: "CS123", name: "字".repeat(100) }];
  assert.equal(form.courseOptions.value[0].value, "CS123");
  calendar.shift(1);
  assert.equal(calendar.selected.value, "2028-03-29");
  state.routeParams = { date: "2028-02-30" };
  await vue.nextTick();
  assert.notEqual(calendar.selected.value, "2028-02-30");
});
