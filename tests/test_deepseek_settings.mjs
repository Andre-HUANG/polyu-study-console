import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { basicAuthorization, startFixture } from "./http-fixture.mjs";

const endpoint = "/api/integrations/deepseek";
const statusPath = "/api/integrations/status";
const firstKey = "fixture-first-deepseek-key";
const replacement = "fixture-replacement-deepseek-key";
const environmentKey = "fixture-deployment-deepseek-key";

function put(apiKey, headers = {}) {
  return { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ apiKey }) };
}

test("settings keys take effect immediately, are encrypted, survive restart and restore environment defaults on removal", async t => {
  const seenKeys = [];
  const provider = createServer(async (req, res) => {
    seenKeys.push(req.headers.authorization);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    const token = req.headers.authorization?.slice("Bearer ".length);
    if (![firstKey, replacement, environmentKey].includes(token)) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: token } }));
    }
    const content = data.response_format?.type === "json_object"
      ? JSON.stringify({ items: [{ id: 0, zh: "新课件", en: "New material" }] })
      : "连接成功";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const directory = await mkdtemp(join(tmpdir(), "polyflow-deepseek-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = {
    POLYFLOW_DATA_DIR: directory,
    DEEPSEEK_BASE_URL: "http://127.0.0.1:" + provider.address().port
  };
  let fixture = await startFixture({ env });
  t.after(() => fixture.close());
  const request = (path, options) => fetch(fixture.address + path, options);
  const post = body => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const testConnection = () => request("/api/ai/test", post({}));

  const initial = await (await request(statusPath)).json();
  assert.equal(initial.deepseek.configured, false);
  assert.equal(initial.deepseekConfig.editable, true);
  assert.equal((await request(endpoint, put("invalid key"))).status, 400);
  assert.equal((await request(endpoint, put(firstKey, { origin: "https://foreign.example.test" }))).status, 403);

  const saved = await request(endpoint, put("  " + firstKey + "\n"));
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("cache-control"), "no-store");
  const responseText = await saved.text();
  assert.equal(responseText.includes(firstKey), false);
  const config = JSON.parse(responseText);
  assert.equal(config.deepseek.configured, true);
  assert.equal(config.deepseekConfig.source, "settings");
  const record = join(directory, "deepseek-key.json");
  const envelope = await readFile(record, "utf8");
  assert.equal(envelope.includes(firstKey), false);
  assert.equal(JSON.parse(envelope).algorithm, "aes-256-gcm");
  assert.equal((await stat(record)).mode & 0o777, 0o600);

  assert.equal((await testConnection()).status, 200);
  assert.equal(seenKeys.at(-1), "Bearer " + firstKey);
  const translated = await request("/api/ai/translate-batch", post({ texts: ["New material"] }));
  assert.equal(translated.status, 200);
  assert.deepEqual((await translated.json()).items["New material"], { zh: "新课件", en: "New material" });

  const rejectedKey = "fixture-provider-rejected-key";
  assert.equal((await request(endpoint, put(rejectedKey))).status, 200);
  const rejected = await testConnection();
  assert.equal(rejected.status, 502);
  const errorText = await rejected.text();
  assert.match(errorText, /未接受当前 API Key/);
  assert.equal(errorText.includes(rejectedKey), false);
  assert.equal((await request(endpoint, put(replacement))).status, 200);

  await fixture.close();
  fixture = await startFixture({ env: { ...env, DEEPSEEK_API_KEY: environmentKey } });
  assert.equal((await testConnection()).status, 200);
  assert.equal(seenKeys.at(-1), "Bearer " + replacement);
  const current = await (await request(statusPath)).text();
  assert.equal(current.includes(replacement), false);
  assert.equal(current.includes(environmentKey), false);

  const removed = await request(endpoint, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).deepseekConfig.source, "environment");
  await assert.rejects(stat(record), { code: "ENOENT" });
  assert.equal((await testConnection()).status, 200);
  assert.equal(seenKeys.at(-1), "Bearer " + environmentKey);
});

test("private workspace key changes require the owner and the workspace origin", async t => {
  const password = "fixture-workspace-password";
  const origin = "https://deepseek-settings.example.test";
  const fixture = await startFixture({
    env: { POLYFLOW_PRIVATE_SERVER: "1", POLYFLOW_PUBLIC_ORIGIN: origin, POLYFLOW_OWNER_PASSWORD: password }
  });
  t.after(fixture.close);
  const request = (path, options) => fetch(fixture.address + path, options);
  const authorization = basicAuthorization("polyflow", password);

  assert.equal((await request(endpoint, put(firstKey, { origin }))).status, 401);
  assert.equal((await request(endpoint, put(firstKey, { authorization }))).status, 403);
  const saved = await request(endpoint, put(firstKey, { authorization, origin }));
  assert.equal(saved.status, 200);
  assert.equal((await saved.text()).includes(firstKey), false);
  const status = await (await request(statusPath, { headers: { authorization } })).json();
  assert.deepEqual(status.deepseekConfig, { editable: true, source: "settings", unreadable: false });
  assert.equal(status.deepseek.configured, true);
  const deleted = await request(endpoint, { method: "DELETE", headers: { authorization, origin } });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).deepseek.configured, false);
});
