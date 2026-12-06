import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { basicAuthorization, startFixture } from "./http-fixture.mjs";

const statusPath = "/api/integrations/status";
const settings = "/api/integrations/ai";
const openaiKey = "test-openai-project-key";
const deepseekKey = "test-deepseek-project-key";

function json(method, body, headers = {}) {
  return { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
}

test("the active AI provider, supported model options and separate encrypted keys survive a restart", async t => {
  const calls = [];
  let openaiError = null;
  const mailDetails = {
    summary: ["课程安排变更", "更新了交付说明", "附件包含评分标准", "公式表可用于复习"],
    deadlines: ["交课程报告 · 周五 23:59（香港时间）"],
    actions: [
      { title: "在 Canvas 提交报告", deadline: "周五 23:59（香港时间）" },
      { title: "按附件检查格式", deadline: "周六 23:59" }
    ]
  };
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const payload = JSON.parse(Buffer.concat(chunks));
    calls.push({ path: req.url, authorization: req.headers.authorization, payload });
    res.setHeader("content-type", "application/json");
    if (req.url === "/chat/completions") {
      return res.end(JSON.stringify({ choices: [{ message: { content: "连接成功" } }] }));
    }
    if (openaiError) {
      res.statusCode = openaiError;
      return res.end(JSON.stringify({ error: { message: openaiKey } }));
    }
    const prompt = payload.input[0].content;
    let result = "连接成功";
    if (prompt.includes("translationTitle")) result = JSON.stringify({ translationTitle: "标题", paragraphs: ["合成内容"] });
    if (prompt.includes("summary")) result = JSON.stringify(mailDetails);
    if (payload.input.at(-1).content.startsWith("[{")) {
      const [{ text }] = JSON.parse(payload.input.at(-1).content);
      result = JSON.stringify({ items: [{ id: 0, en: text, zh: "示例课程" }] });
    }
    if (prompt.includes("suggestedSchedule")) {
      result = JSON.stringify({ answer: "This is the answer.", sources: [], suggestedTasks: [], suggestedSchedule: [] });
    }
    res.end(JSON.stringify({ status: "completed", output: [
      { type: "reasoning", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: result }] }
    ] }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const directory = await mkdtemp(join(tmpdir(), "polyflow-ai-settings-"));
  const base = "http://127.0.0.1:" + upstream.address().port;
  const env = { POLYFLOW_DATA_DIR: directory, DEEPSEEK_BASE_URL: base, OPENAI_BASE_URL: base + "/v1" };
  let site = await startFixture({ env });
  t.after(async () => {
    await site.close();
    await rm(directory, { recursive: true, force: true });
  });
  const request = (path, options) => fetch(site.address + path, options);
  const status = async () => (await request(statusPath)).json();
  const choose = async changes => request(settings, json("PUT", changes));
  const testConnection = () => request("/api/ai/test", json("POST", {}));

  assert.equal((await status()).ai.provider, "deepseek");
  assert.equal((await request("/api/integrations/deepseek", json("PUT", { apiKey: deepseekKey }))).status, 200);
  assert.equal((await testConnection()).status, 200);
  assert.equal(calls.at(-1).path, "/chat/completions");

  assert.equal((await choose({ provider: "openai", reasoningEffort: "none" })).status, 400);
  assert.equal((await choose({ openaiModel: "unlisted-model" })).status, 400);
  assert.equal((await choose({ provider: ["openai"] })).status, 400);
  assert.equal((await status()).ai.provider, "deepseek");
  assert.equal((await choose({ provider: "openai", openaiModel: "gpt-6-luna", reasoningEffort: "none" })).status, 200);
  const missing = await testConnection();
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).code, "NOT_CONFIGURED");
  assert.equal(calls.length, 1);

  const saved = await request("/api/integrations/openai", json("PUT", { apiKey: openaiKey }));
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("cache-control"), "no-store");
  const metadata = await saved.text();
  assert.ok(!metadata.includes(openaiKey) && !metadata.includes(deepseekKey));
  const record = join(directory, "openai-key.json");
  assert.equal((await stat(record)).mode & 0o777, 0o600);
  const masterPath = join(directory, "master.key");
  const masterStat = await stat(masterPath);
  assert.equal(masterStat.mode & 0o777, 0o600);
  const encrypted = await readFile(record, "utf8");
  assert.ok(!encrypted.includes(openaiKey));
  assert.equal(JSON.parse(encrypted).algorithm, "aes-256-gcm");
  assert.equal((await status()).aiConfig.providers.openai.source, "settings");

  assert.equal((await testConnection()).status, 200);
  assert.equal(calls.at(-1).path, "/v1/responses");
  assert.equal(calls.at(-1).payload.reasoning.effort, "none");
  assert.equal((await choose({ openaiModel: "gpt-6.2-sol" })).status, 200);
  assert.equal((await status()).ai.reasoningEffort, "medium");
  assert.equal((await choose({ reasoningEffort: "high" })).status, 200);

  const body = { title: "Synthetic mail", text: "请于周五 23:59（香港时间）前提交报告，按附件检查格式。" };
  const translate = await request("/api/ai/translate", json("POST", body));
  assert.equal(translate.status, 200);
  assert.deepEqual(await translate.json(), { translationTitle: "标题", paragraphs: ["合成内容"] });
  const summarize = await request("/api/ai/summarize", json("POST", body));
  assert.equal(summarize.status, 200);
  assert.deepEqual(await summarize.json(), {
    ...mailDetails,
    actions: ["在 Canvas 提交报告", "按附件检查格式"],
    actionItems: [mailDetails.actions[0], { title: "按附件检查格式", deadline: "" }],
    action: "在 Canvas 提交报告"
  });
  const batch = await request("/api/ai/translate-batch", json("POST", { texts: ["Sample course"] }));
  assert.equal(batch.status, 200);
  assert.deepEqual((await batch.json()).items["Sample course"], { en: "Sample course", zh: "示例课程" });
  const copilot = await request("/api/copilot/ask", json("POST", { question: "Help study", currentRoute: "home" }));
  assert.equal(copilot.status, 200);
  assert.equal((await copilot.json()).answer, "This is the answer.");
  for (const { path, authorization, payload } of calls.slice(-4)) {
    assert.equal(path, "/v1/responses");
    assert.equal(authorization, "Bearer " + openaiKey);
    assert.equal(payload.model, "gpt-6.2-sol");
    assert.equal(payload.reasoning.effort, "high");
    assert.equal(payload.input[0].role, "developer");
    assert.equal(payload.store, false);
    assert.ok(!Object.hasOwn(payload, "temperature"));
    assert.equal(payload.text.format.type, "json_object");
    assert.ok(payload.max_output_tokens > 3200);
  }

  openaiError = 401;
  const rejected = await testConnection();
  assert.equal(rejected.status, 502);
  assert.ok(!(await rejected.text()).includes(openaiKey));
  openaiError = null;
  await site.close();
  site = await startFixture({ env });
  assert.equal((await stat(masterPath)).ino, masterStat.ino);
  assert.equal((await status()).ai.reasoningEffort, "high");
  assert.equal((await testConnection()).status, 200);
  assert.equal(calls.at(-1).authorization, "Bearer " + openaiKey);
  assert.equal((await choose({ provider: "deepseek" })).status, 200);
  assert.equal((await testConnection()).status, 200);
  assert.equal(calls.at(-1).authorization, "Bearer " + deepseekKey);
  assert.equal(calls.at(-1).path, "/chat/completions");
  assert.equal((await choose({ provider: "openai" })).status, 200);
  assert.equal((await request("/api/integrations/openai", { method: "DELETE" })).status, 200);
  assert.equal((await status()).ai.configured, false);
  assert.equal((await status()).aiConfig.providers.deepseek.configured, true);
});

test("private AI settings retain the owner and origin checks", async t => {
  const origin = "https://ai-settings.example.test", password = "test-private-api-password";
  const site = await startFixture({ env: { POLYFLOW_PRIVATE_SERVER: "1", POLYFLOW_PUBLIC_ORIGIN: origin, POLYFLOW_OWNER_PASSWORD: password } });
  t.after(site.close);
  const request = (path, options) => fetch(site.address + path, options);
  const authorization = basicAuthorization("polyflow", password);

  assert.equal((await request(settings, json("PUT", { provider: "openai" }, { origin }))).status, 401);
  assert.equal((await request(settings, json("PUT", { provider: "openai" }, { authorization }))).status, 403);
  assert.equal((await request("/api/integrations/openai", json("PUT", { apiKey: openaiKey }, { origin }))).status, 401);
  assert.equal((await request("/api/integrations/openai", json("PUT", { apiKey: openaiKey }, { authorization, origin }))).status, 200);
  const configured = await request(settings, json("PUT", { provider: "openai" }, { authorization, origin }));
  assert.equal(configured.status, 200);
  assert.equal((await configured.json()).ai.provider, "openai");
});

test("unreadable local encryption material is preserved instead of overwritten", async t => {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-existing-key-"));
  const file = join(directory, "master.key");
  await writeFile(file, "fixture-invalid-master-key", { mode: 0o600 });
  const site = await startFixture({ env: { POLYFLOW_DATA_DIR: directory } });
  t.after(async () => {
    await site.close();
    await rm(directory, { recursive: true, force: true });
  });
  const save = await fetch(site.address + "/api/integrations/openai", json("PUT", { apiKey: openaiKey }));
  assert.equal(save.status, 500);
  assert.equal((await save.json()).code, "CREDENTIAL_KEY_UNREADABLE");
  assert.equal(await readFile(file, "utf8"), "fixture-invalid-master-key");
  await assert.rejects(stat(join(directory, "openai-key.json")), { code: "ENOENT" });
});
