import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { handlePersonalSchedule } from "../server/personal-schedule.mjs";

async function apiForTest(t) {
  const root = await mkdtemp(join(tmpdir(), "polyflow-schedule-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function call(method, id, body) {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
    request.url = "/api/personal-schedule" + (id ? "/" + id : "");
    const response = {
      writeHead(status, headers) {
        assert.equal(status, 200);
        assert.equal(headers["cache-control"], "no-store");
      },
      end(text) { this.data = JSON.parse(text); }
    };
    await handlePersonalSchedule(request, response, root);
    return response.data;
  }
  return { root, call };
}

const first = "a".repeat(32);
const second = "b".repeat(32);

test("personal schedule blocks persist start/end times, support idempotent retries and enforce 0600 permissions", async t => {
  const { root, call } = await apiForTest(t);
  assert.deepEqual(await call("GET"), { revision: 0, items: [] });
  const ielts = { title: "  雅思听力精听与错题复盘  ", date: "2026-12-01", start: "09:00", end: "10:30", note: "Section 3-4" };
  const fin506 = { title: "备考 506：创业金融与法律考量", date: "2026-12-01", start: "14:00", end: "16:00", course: "ENTREPRENEURIAL FINANCE" };
  await Promise.all([call("PUT", first, ielts), call("PUT", second, fin506)]);
  const all = await call("GET");
  assert.equal(all.revision, 2);
  assert.equal(all.items.length, 2);
  assert.equal(all.items.find(item => item.id === first).title, "雅思听力精听与错题复盘");
  assert.equal(all.items.find(item => item.id === second).start, "14:00");
  const done = await call("PUT", first, { done: true });
  assert.deepEqual(await call("PUT", first, ielts), done);
  const afterDelete = await call("DELETE", second);
  assert.equal(afterDelete.items.length, 1);
  const file = join(root, "personal-schedule.json");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), afterDelete);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("invalid clock ranges and malformed dates are rejected without mutating saved schedule blocks", async t => {
  const { call } = await apiForTest(t);
  const valid = { title: "雅思阅读训练", date: "2026-12-01", start: "10:00", end: "11:30" };
  const initial = await call("PUT", first, valid);
  for (const bad of [
    null,
    [],
    { ...valid, title: " " },
    { ...valid, date: "" },
    { ...valid, date: "2027-02-29" },
    { ...valid, start: "11:30", end: "10:00" },
    { ...valid, start: "10:00", end: "10:00" },
    { ...valid, start: "9:00", end: "10:00" },
    { ...valid, start: "24:00", end: "25:00" }
  ]) {
    await assert.rejects(call("POST", "", bad), { status: 400 });
  }
  assert.deepEqual(await call("GET"), initial);
});
