import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { handleWorkspaceState } from "../server/workspace-state.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "polyflow-state-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function call(method, body) {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
    let result;
    await handleWorkspaceState(request, {
      setHeader() {},
      writeHead(status) { assert.equal(status, 200); },
      end(text) { result = JSON.parse(text); }
    }, root);
    return result;
  }
  return { file: join(root, "workspace-state.json"), call };
}

test("concurrent desktop and phone edits merge inside profile and preferences", async (t) => {
  const { file, call } = await fixture(t);
  assert.equal((await call("GET")).updatedAt, null);
  await Promise.all([
    call("PATCH", { profile: { displayName: "同学甲" }, preferences: { autoAi: false }, saved: ["p1", "p1"] }),
    call("PUT", { profile: { subtitle: "一学期" }, preferences: { chineseFirst: true }, completed: ["a1"] })
  ]);
  const state = await call("GET");
  assert.deepEqual(state, {
    profile: { displayName: "同学甲", subtitle: "一学期" }, preferences: { autoAi: false, chineseFirst: true },
    saved: ["p1"], completed: ["a1"], updatedAt: state.updatedAt
  });
  assert.ok(Number.isFinite(Date.parse(state.updatedAt)));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), state);
  assert.deepEqual(await call("PATCH", { preferences: { autoAi: false } }), state);
  assert.deepEqual((await call("PUT", { saved: [] })).saved, []);
});

test("workspace accepts bounded ID lists beyond the ordinary JSON request limit", async (t) => {
  const { call } = await fixture(t);
  const ids = Array.from({ length: 2000 }, (_, i) => String(i).padStart(4, "0") + "字".repeat(156));
  assert.deepEqual((await call("PUT", { completed: ids, saved: ids })).completed, ids);
  const saved = await call("GET");
  for (const invalid of [null, [], { completed: {} }, { completed: [" "] }, { saved: [4] },
    { saved: ["x".repeat(161)] }, { saved: Array(2001).fill("duplicate") },
    { profile: { displayName: "x".repeat(41) } }, { profile: { subtitle: null } }, { profile: [] },
    { preferences: { autoAi: 1 } }, { preferences: { emailDigest: true } },
    { preferences: JSON.parse('{"__proto__":true}') }, { updatedAt: null }]) {
    await assert.rejects(call("PATCH", invalid), { status: 400, code: "INVALID_WORKSPACE_STATE" });
  }
  assert.deepEqual(await call("GET"), saved);
});

test("a damaged workspace file survives a failed write and the next update can run", async (t) => {
  const { file, call } = await fixture(t);
  await writeFile(file, "{}");
  await assert.rejects(call("PATCH", { saved: ["p1"] }));
  assert.equal(await readFile(file, "utf8"), "{}");
  await rm(file);
  assert.deepEqual((await call("PATCH", { saved: ["p1"] })).saved, ["p1"]);
});
