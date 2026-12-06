import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMailBrief } from "../server/mail-brief.mjs";
import { startFixture } from "./http-fixture.mjs";

const endpoint = "/api/outlook/brief";
async function fixtureDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "polyu-mail-brief-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function invoke(service, method, path, body) {
  let result;
  const input = { method, async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); } };
  const response = {
    writeHead(status, headers) { assert.equal(status, 200); assert.equal(headers["cache-control"], "no-store"); },
    end(value) { result = JSON.parse(value); }
  };
  return service.handle(input, response, path).then(() => result);
}

test("brief scheduling persists, runs once each local day and allows manual refresh", async t => {
  const directory = await fixtureDir(t);
  let time = new Date(2026, 11, 7, 7, 59);
  let account = "mailbox-fixture";
  let loads = 0, aiCalls = 0;
  const options = {
    directory, clock: () => time,
    getAccount: async () => account,
    getModel: () => ({ model: "fixture-chat", configured: true }),
    readToday: async since => {
      loads++;
      const midnight = new Date(time);
      midnight.setHours(0, 0, 0, 0);
      assert.equal(since, midnight.toISOString());
      return {
        mails: [
          { id: "today", subject: "Reading due today", body: "Reading due at 17:00.", receivedAt: time.toISOString() },
          { id: "before", subject: "Earlier mail", receivedAt: new Date(midnight - 1).toISOString() }
        ], warnings: []
      };
    },
    complete: async (messages, options, ai) => {
      aiCalls++;
      assert.equal(ai.model, "fixture-chat");
      assert.equal(options.json, true);
      const rows = JSON.parse(messages[1].content);
      assert.deepEqual(rows.map(row => row.id), ["today"]);
      return JSON.stringify({ summary: "Review the reading deadline.", items: [
        { id: "today", note: "Due at 17:00." }, { id: "fabricated", note: "Ignore this." }
      ] });
    }
  };
  let service = createMailBrief(options);
  await service.tick();
  assert.equal(loads, 0);
  await assert.rejects(invoke(service, "PUT", endpoint + "/schedule", { enabled: true, time: "28:30", language: "en" }), { status: 400 });
  await invoke(service, "PUT", endpoint + "/schedule", { enabled: true, time: "08:00", language: "en" });
  await service.tick();
  assert.equal(loads, 0);
  time = new Date(2026, 11, 7, 8, 1);
  await Promise.all([service.tick(), service.tick()]);
  const first = await invoke(service, "GET", endpoint);
  assert.equal(first.result.count, 1);
  assert.equal(first.result.items[0].subject, "Reading due today");
  assert.equal(first.result.items.length, 1);
  assert.equal(first.result.model, "fixture-chat");
  assert.equal(aiCalls, 1);

  service = createMailBrief(options);
  await service.tick();
  assert.equal(loads, 1);
  assert.equal((await invoke(service, "GET", endpoint)).schedule.time, "08:00");
  await invoke(service, "POST", endpoint + "/refresh", { language: "en" });
  await service.tick();
  assert.equal(loads, 2);
  time = new Date(2026, 11, 8, 6);
  assert.equal((await invoke(service, "GET", endpoint)).result, null);
  time = new Date(2026, 11, 8, 9);
  await service.tick();
  assert.equal(aiCalls, 3);
  account = "different-mailbox";
  assert.equal((await invoke(service, "GET", endpoint)).result, null);
  await service.clear();
  const file = join(directory, "mail-brief.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await readFile(file, "utf8")).includes("Reading due today"), false);
});

test("briefing covers every message with bounded model batches, then consolidates them", async t => {
  const directory = await fixtureDir(t);
  const date = new Date(2026, 11, 7, 12);
  const rows = Array.from({ length: 33 }, (_, index) => ({
    id: "message-" + index, subject: "Mail " + index, body: "Synthetic body", receivedAt: date.toISOString()
  }));
  const batches = [];
  const service = createMailBrief({
    directory, clock: () => date, getAccount: async () => "fixture",
    getModel: () => ({ configured: true, model: "fixture-chat" }),
    readToday: async () => ({ mails: rows, warnings: [] }),
    complete: async (messages) => {
      const input = JSON.parse(messages[1].content);
      batches.push(input);
      const id = input[0].id ?? input.at(-1).items[0].id;
      return JSON.stringify({ summary: "One brief.", items: [{ id, note: "Check the original mail." }] });
    }
  });
  const result = await invoke(service, "POST", endpoint + "/refresh", { language: "en" });
  assert.deepEqual(batches.map(batch => batch.length), [16, 16, 1, 3]);
  assert.deepEqual(batches.slice(0, 3).flatMap(batch => batch.map(mail => mail.id)), rows.map(mail => mail.id));
  assert.equal(result.result.count, 33);
  assert.equal(result.result.items[0].subject, "Mail 32");
});

test("mail API passes the four supported ranges through the installed bridge and clears invalid results", async t => {
  const directory = await fixtureDir(t);
  const fake = join(directory, "bridge-fixture");
  const log = join(directory, "bridge-calls.jsonl");
  await writeFile(fake, "#!" + process.execPath + "\n" + [
    'const { appendFileSync } = require("node:fs");',
    'const args = process.argv.slice(2), range = args[args.indexOf("--mail-range") + 1];',
    'const command = args[1], now = new Date();',
    'appendFileSync(' + JSON.stringify(log) + ', JSON.stringify({ command, range }) + "\\n");',
    'const total = 251, length = command === "brief" ? 1 : range === "all" ? total : Number(range);',
    'const mails = Array.from({length}, (_, i) => ({id:"mail-"+i, subject:"Synthetic "+i, receivedAt:now.toISOString()}));',
    'console.log(JSON.stringify({mails, events:[], fetchedAt:now.toISOString(), inboxTotal:total, inboxComplete:length === total}));'
  ].join("\n"), { mode: 0o700 });
  const data = join(directory, "profile");
  await mkdir(data);
  await writeFile(join(data, "outlook-bridge.json"), JSON.stringify({ connectedAt: "fixture" }));
  const server = await startFixture({ env: { POLYFLOW_DATA_DIR: data, PYTHON_BIN: fake, DEEPSEEK_MOCK: "1" } });
  t.after(server.close);
  const call = (path, method = "GET", body) => fetch(server.address + path, {
    method, ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  });

  for (const [range, count] of [["50", 50], ["100", 100], ["200", 200], ["all", 251]]) {
    const reply = await call("/api/outlook/sync?refresh=1&range=" + range);
    assert.equal(reply.status, 200);
    const record = await reply.json();
    assert.equal(record.range, range);
    assert.equal(record.inboxTotal, 251);
    assert.equal(record.counts.mails, count);
    assert.equal(record.mails.length, count);
  }
  assert.equal((await call("/api/outlook/sync?range=51")).status, 400);
  const cached = await (await call("/api/outlook/sync?range=all")).json();
  assert.equal(cached.cached, true);
  const forbidden = await fetch(server.address + endpoint + "/refresh", { method: "POST", headers: { origin: "https://another.invalid" } });
  assert.equal(forbidden.status, 403);
  const summary = await (await call(endpoint + "/refresh", "POST", { language: "zh" })).json();
  assert.equal(summary.result.count, 1);
  assert.equal(summary.result.items[0].subject, "Synthetic 0");
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line).range),
    ["50", "100", "200", "all", "50"]);
});
