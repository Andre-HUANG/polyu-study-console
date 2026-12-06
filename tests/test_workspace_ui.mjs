import assert from "node:assert/strict";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { vueFixture } from "./vue-fixture.mjs";
import { handleWorkspaceState } from "../server/workspace-state.mjs";

test("private Vue state migrates, merges with another device, retries and refreshes on return", async t => {
  const cache = new Map([
    ["polyflow-completed", '["legacy"]'],
    ["polyflow-profile", '{"displayName":"学生","oldField":"local-only"}'],
    ["polyflow-preferences", '{"chineseFirst":false,"emailDigest":true}']
  ]);
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement: { dataset: { deployment: "private" } }, createElement() { return {}; }
  });
  globalThis.localStorage = {
    getItem: key => cache.get(key) ?? null,
    setItem: (key, value) => cache.set(key, value)
  };
  const { root, load } = await vueFixture(t);
  const { state, loadStatus, refreshWorkspaceState, saveName, toggleComplete, toggleSaved } =
    await load("store.js");
  const path = "./api/workspace-state";
  const disk = join(root, "owner");
  async function server(method, body, headers = {}, withHeaders = false) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.headers = Object.fromEntries(new Headers(headers));
    const res = { headers: new Headers(), setHeader(k, v) { this.headers.set(k, v); },
      writeHead() {}, end(text) { this.data = JSON.parse(text); } };
    await handleWorkspaceState(req, res, disk);
    return withHeaders ? Response.json(res.data, { headers: res.headers }) : res.data;
  }
  let supported = false;
  let loseNextResponse = false;
  const writes = [];
  const calls = [];
  let conflicts = 0;
  let oldServer = false;
  let onRead;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(url);
    if (url.endsWith("/status")) return Response.json({ app: { workspaceStateSync: supported } });
    assert.equal(url, path);
    const body = options.body && JSON.parse(options.body);
    if (body) writes.push(body);
    let response;
    try {
      response = await server(options.method, body, options.headers, true);
    } catch (error) {
      if (error.status !== 412) throw error;
      conflicts++;
      return Response.json({ code: error.code, message: error.message }, { status: 412 });
    }
    if (options.method === "GET" && onRead) await onRead();
    if (oldServer) {
      assert.equal(new Headers(options.headers).has("if-match"), false);
      response.headers.delete("etag");
    }
    if (body && loseNextResponse) {
      loseNextResponse = false;
      throw Error("fixture lost response");
    }
    return response;
  });
  t.after(() => { supported = false; return loadStatus(); });

  await loadStatus();
  assert.equal(calls.includes(path), false);
  supported = true;
  await loadStatus();
  assert.deepEqual([...state.completed], ["legacy"]);
  assert.deepEqual([...state.saved], []);
  assert.equal(state.preferences.chineseFirst, false);
  assert.deepEqual(writes, [{ completed: ["legacy"], profile: { displayName: "学生" }, preferences: { chineseFirst: false } }]);

  // A phone saved a different bookmark and changed the name after our last GET.
  await server("PATCH", { saved: ["phone"], profile: { displayName: "手机" } });
  toggleSaved("desktop");
  state.preferences.autoAi = true;
  state.preferences.emailDigest = false;
  await refreshWorkspaceState();
  assert.deepEqual(writes.at(-1), { saved: ["phone", "desktop"], preferences: { autoAi: true } });
  assert.equal(state.profile.displayName, "手机");
  assert.ok(state.saved.has("phone"));

  let release;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  onRead = () => new Promise(resolve => { release = resolve; entered(); });
  const reading = refreshWorkspaceState();
  await waiting;
  toggleComplete("legacy");
  saveName("桌面");
  release();
  onRead = null;
  await reading;
  assert.deepEqual([...state.completed], []);
  assert.equal((await server("GET")).profile.displayName, "桌面");
  assert.deepEqual(writes.at(-1), { completed: [], profile: { displayName: "桌面" } });

  loseNextResponse = true;
  toggleSaved("desktop");
  await refreshWorkspaceState();
  assert.ok(state.workspaceError);
  assert.ok(JSON.parse(cache.get("polyflow-workspace-edits")).length);
  await server("PATCH", { saved: ["phone", "tablet"] });
  document.dispatchEvent(new Event("visibilitychange"));
  await refreshWorkspaceState();
  assert.equal(state.workspaceError, "");
  assert.deepEqual([...state.saved], ["phone", "tablet"]);
  assert.deepEqual(JSON.parse(cache.get("polyflow-workspace-edits")), []);

  const before = writes.length;
  await server("PATCH", { preferences: { deadlineAlerts: false }, saved: [] });
  document.dispatchEvent(new Event("visibilitychange"));
  await refreshWorkspaceState();
  assert.equal(state.preferences.deadlineAlerts, false);
  assert.deepEqual([...state.saved], []);
  assert.equal(writes.length, before, "hydration must not echo another device's changes");

  // Both devices read the very same version and then try to replace the same
  // array. The second conditional write must re-read and replay its own ID.
  const { createWorkspaceSync } = await load("workspaceState.js");
  const phoneState = { app: { workspaceStateSync: true }, integration: {},
    completed: new Set(), saved: new Set(), profile: {}, preferences: {} };
  const phone = createWorkspaceSync(phoneState, true);
  let reads = 0;
  let releaseBoth;
  const barrier = new Promise(resolve => { releaseBoth = resolve; });
  onRead = () => {
    if (++reads === 2) { onRead = null; releaseBoth(); }
    return barrier;
  };
  toggleSaved("from-desktop");
  phone.changed("saved", "from-phone", true);
  await Promise.all([refreshWorkspaceState(), phone.refresh()]);
  assert.equal(conflicts, 1);
  assert.deepEqual(new Set((await server("GET")).saved), new Set(["from-desktop", "from-phone"]));
  await Promise.all([refreshWorkspaceState(), phone.refresh()]);
  assert.deepEqual([...state.saved], [...phoneState.saved]);

  oldServer = true;
  toggleComplete("legacy-server");
  await refreshWorkspaceState();
  assert.deepEqual((await server("GET")).completed, ["legacy-server"]);
});
