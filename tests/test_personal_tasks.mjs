import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { handlePersonalTasks } from "../server/personal-tasks.mjs";

async function apiForTest(t) {
  const root = await mkdtemp(join(tmpdir(), "polyflow-task-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function call(method, id, body) {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
    request.url = "/api/personal-tasks" + (id ? "/" + id : "");
    const response = {
      writeHead(status, headers) {
        assert.equal(status, 200);
        assert.equal(headers["cache-control"], "no-store");
      },
      end(text) { this.data = JSON.parse(text); }
    };
    await handlePersonalTasks(request, response, root);
    return response.data;
  }
  return { root, call };
}

const first = "a".repeat(32);
const second = "b".repeat(32);
const draft = { title: "  借书  ", date: "2028-02-29" };

test("two clients share tasks, an uncertain retry is idempotent, and completion survives reload", async (t) => {
  const { root, call } = await apiForTest(t);
  assert.deepEqual(await call("GET"), { revision: 0, tasks: [] });
  await Promise.all([call("PUT", first, draft), call("PUT", second, { title: "回电话" })]);
  const all = await call("GET");
  assert.equal(all.revision, 2);
  assert.equal(all.tasks.length, 2);
  assert.equal(all.tasks.find((task) => task.id === first).title, "借书");
  assert.equal(all.tasks.find((task) => task.id === second).date, "");
  const done = await call("PUT", first, { done: true });
  assert.deepEqual(await call("PUT", first, draft), done);
  assert.deepEqual(await call("PUT", first, { done: true }), done);
  const reopened = await call("PUT", first, { done: false });
  assert.equal(reopened.tasks.find((task) => task.id === first).done, false);
  const afterDelete = await call("DELETE", first);
  assert.deepEqual(await call("DELETE", first), afterDelete);
  await assert.rejects(call("PUT", first, { done: true }), { status: 404 });
  const file = join(root, "personal-tasks.json");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), afterDelete);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("invalid dates, input types, oversized bodies and path traversal leave stored records unchanged", async (t) => {
  const { call } = await apiForTest(t);
  const saved = await call("PUT", first, draft);
  for (const body of [null, [], { title: " " }, { title: "x".repeat(241) }, { title: "x", date: "2027-02-29" },
    { title: "x", date: {} }, { title: "x", done: true }, { done: "yes" }]) {
    await assert.rejects(call("PUT", second, body), { status: 400 });
  }
  await assert.rejects(call("PUT", first, { title: "另一条" }), { status: 409 });
  await assert.rejects(call("PUT", second, { title: "x".repeat(140_000) }), { status: 413 });
  await assert.rejects(call("DELETE", "../credentials"), { status: 404 });
  assert.deepEqual(await call("GET"), saved);
  assert.equal((await call("PUT", second, { title: "恢复" })).tasks.length, 2);
});

test("failed storage reads do not overwrite a damaged database", async (t) => {
  const { root, call } = await apiForTest(t);
  const file = join(root, "personal-tasks.json");
  await writeFile(file, "[invalid data");
  await assert.rejects(call("PUT", first, draft));
  assert.equal(await readFile(file, "utf8"), "[invalid data");
});

test("enhanced tasks support partial edits and independent simultaneous changes", async (t) => {
  const { call } = await apiForTest(t);
  const created = await call("POST", null, { ...draft, priority: "high", course: "算法", note: "先读第 3 章" });
  const task = created.tasks[0];
  assert.match(task.id, /^[a-f0-9]{32}$/);
  assert.equal(task.priority, "high");
  assert.equal(task.course, "算法");
  assert.equal(task.note, "先读第 3 章");
  await Promise.all([
    call("PATCH", task.id, { date: "", title: "写读书笔记", done: true }),
    call("PATCH", task.id, { priority: "low", course: "", note: "" })
  ]);
  const edited = await call("GET");
  assert.equal(edited.revision, 3);
  assert.deepEqual(edited.tasks[0], {
    ...task, title: "写读书笔记", done: true, date: "", priority: "low", course: "", note: ""
  });
  assert.deepEqual(await call("PATCH", task.id, { done: true }), edited);
  for (const body of [{}, { id: task.id }, { date: null }, { course: 4 },
    { course: "字".repeat(81) }, { note: "字".repeat(281) }, { priority: "urgent" }, { done: 1, title: "x" }]) {
    await assert.rejects(call("PATCH", task.id, body), { status: 400, code: "INVALID_TASK" });
  }
  await assert.rejects(call("POST", null, { title: "新待办", priority: false }), { status: 400, code: "INVALID_TASK" });
  await assert.rejects(call("PATCH", second, { date: "" }), { status: 404, code: "TASK_NOT_FOUND" });
  assert.deepEqual(await call("GET"), edited);
});

test("legacy stored tasks receive defaults on read and persist them after a partial edit", async (t) => {
  const { root, call } = await apiForTest(t);
  const old = { id: first, title: "旧待办", date: "", done: false, createdAt: 1234 };
  const file = join(root, "personal-tasks.json");
  await writeFile(file, JSON.stringify({ revision: 11, tasks: [old] }));
  assert.deepEqual((await call("GET")).tasks[0], { ...old, priority: "normal", course: "", note: "" });
  const result = await call("PATCH", first, { course: "数学", note: "演算" });
  assert.equal(result.revision, 12);
  assert.deepEqual(result.tasks[0], { ...old, priority: "normal", course: "数学", note: "演算" });
  assert.deepEqual(await call("PUT", first, { title: old.title, date: null }), result);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), result);
});

test("the Vue app isolates local tasks, retries a lost write, and ignores an older refresh", async (t) => {
  const { root, call } = await apiForTest(t);
  // Mirror the browser import map in a disposable module tree, using the same vendored Vue build.
  const vueDir = join(root, "node_modules", "vue");
  await mkdir(vueDir, { recursive: true });
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(vueDir, "package.json"), '{"type":"module","main":"index.js"}');
  await cp(new URL("../web/vendor/vue.esm-browser.prod.js", import.meta.url), join(vueDir, "index.js"));
  await cp(new URL("../web/src/", import.meta.url), join(root, "src"), { recursive: true });
  const moduleUrl = (name) => pathToFileURL(join(root, "src", name)).href;
  const storage = new Map();
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} },
    createElement: () => ({})
  });
  globalThis.localStorage = {
    get length() { return storage.size; },
    key: (i) => [...storage.keys()][i],
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key)
  };
  const model = await import(moduleUrl("personalTasks.js"));
  const { default: View } = await import(moduleUrl("components/PersonalTasks.js"));
  const { default: Dialogs } = await import(moduleUrl("components/Overlays.js"));
  const { state } = await import(moduleUrl("store.js"));
  const { compile } = await import(pathToFileURL(join(vueDir, "index.js")).href);
  compile(View.template, { decodeEntities: (text) => text });
  compile(Dialogs.components.CalendarDialog.template, { decodeEntities: (text) => text });
  state.integration.loading = false;
  t.after(() => model.enablePersonalTaskSync(false));
  const form = View.setup();
  const calendar = Dialogs.components.CalendarDialog.setup();
  form.title.value = "本机";
  form.date.value = calendar.selected.value;
  await form.add();
  const local = model.personalTasks.value[0];
  assert.equal(calendar.day.value.tasks[0].id, local.id);
  assert.equal(await model.updatePersonalTask(local.id, { priority: "high", course: "Design" }), true);
  assert.equal(model.personalTasks.value[0].course, "Design");
  assert.equal(form.title.value, "");
  let dropResponse = false;
  let delayNextRead;
  const nativeFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = nativeFetch; });
  globalThis.fetch = async (url, { method, body }) => {
    const id = url.split("/")[3];
    const data = await call(method, id, body ? JSON.parse(body) : undefined);
    if (method === "GET" && delayNextRead) await delayNextRead();
    if (dropResponse) { dropResponse = false; throw new Error("lost response"); }
    return Response.json(data);
  };
  await model.enablePersonalTaskSync(true);
  assert.equal(model.personalTasks.value.length, 0);
  assert.equal((await call("GET")).tasks.length, 0);
  dropResponse = true;
  assert.equal(await model.addPersonalTask("服务器"), false);
  assert.equal(await model.addPersonalTask("服务器"), true);
  assert.equal(model.personalTasks.value.length, 1);
  const remote = model.personalTasks.value[0];
  const secondClient = await call("GET");
  assert.equal(secondClient.tasks[0].id, remote.id);
  let respond;
  let receiving;
  const started = new Promise((resolve) => { receiving = resolve; });
  delayNextRead = () => new Promise((resolve) => { respond = resolve; receiving(); });
  const older = model.refreshPersonalTasks();
  await started;
  await model.setTaskDone(remote.id, true);
  respond();
  await older;
  assert.equal(form.doneCount.value, 1);
  await model.setTaskDone(remote.id, false);
  assert.equal(form.visible.value.length, 1);
  await model.removePersonalTask(remote.id);
  assert.equal((await call("GET")).tasks.length, 0);
  assert.equal(await model.addPersonalTask("阅读讲义", "", { priority: "high", course: "Statistics", note: "Week 1" }), true);
  const reading = model.personalTasks.value[0];
  assert.equal(reading.priority, "high");
  assert.equal(reading.course, "Statistics");
  assert.equal(await model.updatePersonalTask(reading.id, { priority: "low", course: "Design" }), true);
  assert.equal((await call("GET")).tasks[0].priority, "low");
  assert.equal((await call("GET")).tasks[0].note, "Week 1");
  assert.equal(await model.updatePersonalTask(reading.id, { priority: "invalid" }), false);
  model.enablePersonalTaskSync(false);
  assert.deepEqual(model.personalTasks.value, [{ ...local, priority: "high", course: "Design" }]);
});

test("an Outlook task keeps its verified message link and deadline note after retries and edits", async t => {
  const { call } = await apiForTest(t);
  const sourceUrl = "https://outlook.office365.com/owa/?ItemID=Fixture%2B1&exvsurl=1";
  const fromMail = { title: "交报告", date: "2026-12-09", note: "12月9日 23:59（香港时间）", sourceUrl };
  const created = await call("PUT", first, fromMail);
  assert.deepEqual(await call("PUT", first, fromMail), created);
  const edited = await call("PATCH", first, { title: "提交报告和附录", priority: "high" });
  assert.equal(edited.tasks[0].sourceUrl, sourceUrl);
  assert.equal(edited.tasks[0].note, fromMail.note);
  assert.equal(edited.tasks[0].date, fromMail.date);
  for (const address of ["javascript:alert(1)", "https://outlook.office.com.example/mail/", "https://outlook.office.com@elsewhere.example/mail/"]) {
    await assert.rejects(call("PUT", second, { title: "异常链接", sourceUrl: address }), { status: 400, code: "INVALID_TASK" });
  }
});
