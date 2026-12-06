import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTranslations } from "../server/translations.mjs";
import { basicAuthorization, startFixture } from "./http-fixture.mjs";
import { vueFixture } from "./vue-fixture.mjs";

test("translations persist only validated pairs, coalesce overlapping requests and reuse cache offline", async t => {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-translations-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const batches = [];
  const service = createTranslations({ directory, configured: true, complete: async messages => {
    const rows = JSON.parse(messages.at(-1).content);
    batches.push(rows.map(r => r.text));
    return JSON.stringify({ items: rows.map(({id, text}) => ({id, zh: "中文 " + text, en: text})).reverse() });
  } });
  const [one, two] = await Promise.all([service.translate(["Title", "__proto__", "Title"]), service.translate(["Second", "Title"])]);
  assert.equal(one.__proto__.zh, "中文 __proto__");
  assert.deepEqual(batches, [["Title", "__proto__"], ["Second"]]);
  assert.equal(two.Title.en, "Title");
  assert.equal((await stat(join(directory, "translations.json"))).mode & 0o777, 0o600);
  const offline = createTranslations({ directory });
  assert.deepEqual(await offline.translate(["Title"]), { Title: one.Title });
  await assert.rejects(offline.translate(["New"]), {status: 503});
  for (const inputs of [Array(51).fill("a"), ["a".repeat(301)], [1], []]) await assert.rejects(service.translate(inputs), {status:400});
  const bad = createTranslations({ directory, configured: true, complete: () => '{"items":[{"id":0,"en":"x","zh":"中"},{"id":0,"en":"y","zh":"文"}]}' });
  await assert.rejects(bad.translate(["New","Old"]), {status:502});
  assert.equal(Object.hasOwn(await bad.load(), "New"), false);
});

test("cache hits cost no batch quota and the rolling minute expires", async t => {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-translation-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = 10;
  const service = createTranslations({ directory, configured: true, now: () => now,
    complete: () => '{"items":[{"id":0,"zh":"中文","en":"English"}]}' });
  for (let i = 0; i < 40; i++) await service.translate([String(i)]);
  await assert.rejects(service.translate(["later"]), { status: 429 });
  await service.translate(["0"]);
  now += 60_001;
  await service.translate(["later"]);
});

test("language changes synchronously, bilingual search preserves original course IDs, and long legacy codes are hidden", async t => {
  globalThis.document = { createElement: () => ({}) };
  const { load } = await vueFixture(t);
  const { makeTranslator, searchableText, translationTexts } = await load("i18n.js");
  const { shortCourseCode } = await load("courseFilters.js");
  const title = "FOUNDATIONS OF DIGITAL SYSTEMS";
  const state = { preferences: {language: "zh"}, translations: { [title]: {zh: "数字系统基础", en: "Foundations of digital systems"} },
    courses: [{name: title}], assignments: [{title: "Quiz"}], materials: [{title:"Handout", meta:"Week 2 · Canvas"}] };
  const tr = makeTranslator(state);
  assert.equal(tr(title), "数字系统基础");
  state.preferences.language = "en";
  assert.equal(tr(title), title);
  assert.equal(tr("今天有 {0} 项个人待办，{1} 封重点邮件待查看。", 1, 2), "Today: 1 personal task and 2 priority messages to review.");
  assert.ok(searchableText(state.translations, title).includes("数字系统基础"));
  assert.deepEqual(translationTexts(state, [{title:"Read"}]), [title,"Quiz","Handout","Week 2","Read"]);
  for (const code of ["",title,"FOUNDATIONS", "Z".repeat(25)]) assert.equal(shortCourseCode(code, title), "Canvas");
  assert.equal(shortCourseCode("COMP123", title), "COMP123");
});

test("both application modes expose the translation cache and private language preference persists across clients", async t => {
  const password = randomBytes(24).toString("hex");
  const origin = "https://workspace.example.test";
  for (const privateMode of [false, true]) {
    const env = { DEEPSEEK_MOCK: "1", ...(privateMode && { POLYFLOW_PRIVATE_SERVER:"1", POLYFLOW_OWNER_PASSWORD:password, POLYFLOW_PUBLIC_ORIGIN:origin }) };
    const server = await startFixture({env});
    t.after(() => server.close());
    const headers = { "Content-Type":"application/json", ...(privateMode && {Origin:origin, Authorization:basicAuthorization("polyflow", password)}) };
    const call = (path, method = "GET", body) => fetch(server.address + path, {method, headers, body: JSON.stringify(body)});
    assert.deepEqual(await (await call("/api/translations")).json(), {configured:true,items:{}});
    if (privateMode) {
      assert.equal((await fetch(server.address+"/api/translations")).status, 401);
      assert.equal((await call("/api/workspace-state","PATCH",{preferences:{language:"en"}})).status, 200);
      assert.equal((await (await call("/api/workspace-state")).json()).preferences.language,"en");
      assert.equal((await call("/api/workspace-state","PATCH",{preferences:{language:"invalid"}})).status, 400);
    }
    assert.equal((await call("/api/ai/translate-batch","POST",null)).status,400);
    const result = await call("/api/ai/translate-batch","POST",{texts:["Sample title"]});
    assert.equal(result.status,200);
    assert.deepEqual(await result.json(),await (await call("/api/translations")).json());
  }
});


test("background warming fills uncached titles in batches while language and new tasks remain responsive", async t => {
  globalThis.document = { createElement: () => ({}), documentElement: {}, title: "" };
  const { load, vue } = await vueFixture(t);
  const { initializeLanguage } = await load("i18n.js");
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const state = vue.reactive({ preferences:{ language:"zh" }, translations:{}, courses:[{name:"Existing title"}],
    assignments:[], materials:Array.from({length:54}, (_, i) => ({title:"Handout " + i})),
    integration:{reachable:true, ai:{configured:true}} });
  const tasks = vue.ref([]);
  const calls = [];
  let release, began;
  const firstBatch = new Promise(resolve => { began = resolve; });
  const waitForRelease = new Promise(resolve => { release = resolve; });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith("/translations")) return Response.json({configured:true,items:{"Existing title":{zh:"已有标题",en:"Existing title"}}});
    const {texts} = JSON.parse(opts.body);
    calls.push(texts);
    if (calls.length === 1) { began(); await waitForRelease; }
    return Response.json({items:Object.fromEntries(texts.map(x => [x,{zh:"中文 " + x,en:"English task"}]))});
  };
  const app = {config:{globalProperties:{}}};
  scope.run(() => initializeLanguage(app,state,tasks));
  await firstBatch;
  const tr = app.config.globalProperties.$t;
  assert.equal(tr("Existing title"),"已有标题");
  state.preferences.language = "en";
  assert.equal(tr("课程资料"),"Course materials");
  assert.equal(document.documentElement.lang,"en");
  tasks.value.push({title:"新增待办"});
  release();
  for (let attempts = 0; attempts < 60 && !state.translations["新增待办"]; attempts++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tr("新增待办"),"English task");
  assert.deepEqual(calls.map(batch => batch.length),[50,5]);
  assert.equal(calls.flat().includes("Existing title"),false);
});

test("an explicit review corrects untranslated display titles without replacing English names or identifiers", async t => {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-translation-review-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const raw = ["Research_methods.pdf", "AB201", "Course guide", "12"];
  const service = createTranslations({ directory, configured: true, complete: messages => {
    const rows = JSON.parse(messages.at(-1).content);
    const review = calls.length > 0;
    calls.push(rows.map(row => row.text));
    return JSON.stringify({items: rows.map(({id, text}) => ({
      id, zh: text === "Course guide" ? "课程指南" : review && text === raw[0] ? "研究方法.pdf" : text,
      en: review ? "rewritten" : text
    }))});
  }});
  await service.translate(raw);
  await service.translate(raw);
  const actual = await service.translate(raw, true);
  assert.deepEqual(calls, [raw, [raw[0], raw[1]]]);
  assert.deepEqual(actual[raw[0]], {zh: "研究方法.pdf", en: raw[0]});
  assert.deepEqual(actual.AB201, {zh: "AB201", en: "AB201"});
  assert.equal(actual["Course guide"].zh, "课程指南");
  const saved = await createTranslations({directory}).load();
  assert.deepEqual(saved, actual);
});
