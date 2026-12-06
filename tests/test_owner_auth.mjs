import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createOwnerAuth } from "../server/owner-auth.mjs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { basicAuthorization, startFixture } from "./http-fixture.mjs";

const origin = "https://planner.example.test";
const login = "/api/auth/login";
const change = "/api/auth/credentials";
const status = "/api/integrations/status";
const token = response => response.headers.get("set-cookie").split(";")[0];

async function ownerFixture(t) {
  const username = "初始账号", password = randomBytes(18).toString("hex"), syncKey = randomBytes(26).toString("hex");
  const f = await startFixture({ includeWeb: true, env: { POLYFLOW_PRIVATE_SERVER: "1", POLYFLOW_PUBLIC_ORIGIN: origin,
    POLYFLOW_OWNER_USERNAME: username, POLYFLOW_OWNER_PASSWORD: password, POLYFLOW_SYNC_KEY: syncKey } });
  t.after(() => f.close());
  function get(path, headers = {}) { return fetch(f.address + path, { headers }); }
  function post(path, body, headers = {}) {
    return fetch(f.address + path, { method: "POST", headers: { origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  }
  return { get, post, file: join(f.directory, ".data", "private", "owner-auth.json"), username, password, syncKey };
}

test("HTML navigation opens a bilingual login page; API and shell clients retain the authentication challenge", async t => {
  const f = await ownerFixture(t);
  for (const path of ["/", "/login"]) {
    const res = await f.get(path, { accept: "text/html" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("www-authenticate"), null);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const html = await res.text();
    assert.match(html, /<title>登录 · PolyU 控制台<\/title>/);
    assert.match(html, /heading:"Sign in"/);
    assert.match(html, /data-copy="heading">登录<\/h1>/);
    assert.match(html, /autocomplete="current-password"/);
    assert.match(html, /api\/auth\/login/);
    const nonce = html.match(/<script nonce="([^"]+)"/)[1];
    assert.ok(res.headers.get("content-security-policy").includes("'nonce-" + nonce + "'"));
  }
  assert.equal((await f.get("/login/campus.webp")).headers.get("content-type"), "image/webp");
  assert.equal((await f.get("/login/polyu-favicon.ico")).headers.get("content-type"), "image/x-icon");
  for (const [path, headers] of [["/", {}], ["/src/main.js", { accept: "text/html" }], [status, { accept: "text/html" }]]) {
    const res = await f.get(path, headers);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /^Basic[ ]realm="PolyU Console"/);
  }
  assert.equal((await f.post(login, f, { origin: "https://other.example.test" })).status, 403);
  assert.equal((await f.post(login, { username: f.username, password: "incorrect" })).status, 401);
  assert.equal((await f.post(change, { currentPassword: f.password, username: "renamed" })).status, 401);
});

test("rotating credentials revokes old sessions and Basic, reissues the current cookie and writes only a salted hash", async t => {
  const f = await ownerFixture(t);
  const oldHeader = basicAuthorization(f.username, f.password);
  const initial = await (await f.get(status, { authorization: oldHeader })).json();
  assert.equal(initial.app.ownerUsername, f.username);
  assert.equal(initial.app.accountEditable, true);
  const remembered = await f.post(login, { username: f.username, password: f.password });
  assert.equal(remembered.status, 200);
  const cookie = token(remembered);
  assert.match(remembered.headers.get("set-cookie"), /Max-Age=2592000/);
  assert.match(remembered.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Lax/);
  const temporary = await f.post(login, { username: f.username, password: f.password, remember: false });
  assert.doesNotMatch(temporary.headers.get("set-cookie"), /max-age/i);
  assert.notEqual(cookie, token(temporary));
  assert.equal((await f.get(status, { cookie: cookie + "x" })).status, 401);
  assert.equal((await f.post(change, { username: "test", currentPassword: "bad" }, { cookie })).status, 403);
  for (const invalid of [{ username: "a" }, { username: "a:b" }, { username: "a\0b" }, { username: "a".repeat(41) },
    { newPassword: "short" }, { newPassword: "x".repeat(129) }, { newPassword: f.syncKey }]) {
    assert.equal((await f.post(change, { username: "test", currentPassword: f.password, ...invalid }, { cookie })).status, 400);
  }
  const renamed = await f.post(change, { username: "  示例二  ", currentPassword: f.password, newPassword: "" }, { cookie: token(temporary) });
  assert.equal(renamed.status, 200);
  assert.doesNotMatch(renamed.headers.get("set-cookie"), /max-age/i);
  assert.equal((await renamed.json()).ownerUsername, "示例二");
  assert.equal((await f.get(status, { cookie })).status, 401);
  assert.equal((await f.get(status, { authorization: oldHeader })).status, 401);
  assert.equal((await f.get(status, { authorization: oldHeader, cookie: token(renamed) })).status, 200);
  const renamedHeader = basicAuthorization("示例二", f.password);
  assert.equal((await f.get(status, { authorization: renamedHeader })).status, 200);
  const next = randomBytes(16).toString("hex");
  const firstRecord = JSON.parse(await readFile(f.file, "utf8"));
  const updated = await f.post(change, { username: "示例二", currentPassword: f.password, newPassword: next }, { authorization: renamedHeader });
  assert.equal(updated.status, 200);
  const secondRecord = JSON.parse(await readFile(f.file, "utf8"));
  assert.notEqual(firstRecord.salt, secondRecord.salt);
  assert.notEqual(firstRecord.sessionSecret, secondRecord.sessionSecret);
  assert.match(secondRecord.hash, /^[0-9a-f]{128}$/);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  for (const secret of [next, f.password, f.syncKey]) assert.ok(!JSON.stringify(secondRecord).includes(secret));
  assert.equal((await f.get(status, { authorization: renamedHeader })).status, 401);
  assert.equal((await f.get(status, { cookie: token(renamed) })).status, 401);
  const newHeader = basicAuthorization("示例二", next);
  assert.equal((await f.get(status, { authorization: newHeader })).status, 200);
  const second = token(await f.post(login, { username: "示例二", password: next }));
  const denied = await f.post("/api/auth/logout", {}, { cookie: second, origin: "https://other.example.test" });
  assert.equal(denied.status, 403);
  const logout = await f.post("/api/auth/logout", {}, { cookie: second });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await f.get(status, { cookie: second })).status, 401);
  assert.equal((await f.get(status, { cookie: token(updated) })).status, 200);
  const restarted = createOwnerAuth({ directory: dirname(f.file), username: f.username, password: f.password, syncKey: f.syncKey });
  assert.equal(await restarted.username(), "示例二");
  assert.equal(await restarted.authorized({ headers: { cookie: token(updated) } }, {}), true);
  assert.equal(await restarted.authorized({ headers: { cookie: second } }, {}), false);
  assert.equal(await restarted.authorized({ headers: { authorization: oldHeader } }, {}), false);
});

test("login throttling counts overlapping attempts, including rotating usernames", async t => {
  const f = await ownerFixture(t);
  const results = await Promise.all(Array.from({ length: 18 }, (_, i) => f.post(login, { username: "unknown" + i, password: "incorrect" })));
  assert.equal(results.filter(res => res.status === 401).length, 12);
  const limited = results.filter(res => res.status === 429);
  assert.equal(limited.length, 6);
  for (const res of limited) assert.ok(Number(res.headers.get("retry-after")) > 0);
});

test("competing password changes use the current saved credentials", async t => {
  const f = await ownerFixture(t);
  const cookie = token(await f.post(login, { username: f.username, password: f.password }));
  const passwords = ["changed-secret-first", "changed-secret-second"];
  const responses = await Promise.all(passwords.map(newPassword => f.post(change, { username: "owner", currentPassword: f.password, newPassword }, { cookie })));
  const winner = responses.findIndex(r => r.status === 200);
  assert.ok(winner >= 0);
  assert.ok([401,403].includes(responses[1 - winner].status));
  assert.equal((await f.get(status, { authorization: basicAuthorization("owner", passwords[winner]) })).status, 200);
  assert.equal((await f.get(status, { authorization: basicAuthorization("owner", passwords[1 - winner]) })).status, 401);
});

test("login on a bookmarked root reloads the shell and saves an explicitly selected language", async () => {
  const page = await readFile(new URL("../server/owner-login.html", import.meta.url), "utf8");
  const script = page.match(/<script nonce="__NONCE__">([\s\S]+?)<\/script>/)[1];
  const elements = new Map(), requests = [], storage = new Map();
  const replies = [];
  const document = { documentElement: {}, querySelectorAll: () => [], getElementById(id) {
    if (!elements.has(id)) elements.set(id, { value: "", setAttribute() {} });
    return elements.get(id);
  } };
  let reloaded = false;
  runInNewContext(script, {
    document, AbortSignal, localStorage: { getItem: key => storage.get(key), setItem: (k,v) => storage.set(k,v) },
    location: { pathname: "/", hash: "#settings", reload: () => { reloaded = true; },
      replace: () => assert.fail("Replacing the same fragment will not load the authenticated document") },
    fetch: async (path, opts) => {
      requests.push([path, JSON.parse(opts.body)]);
      const reply = Response.json({ ok: true });
      replies.push(reply);
      return reply;
    }
  });
  elements.get("en").onclick();
  elements.get("password").value = "example-password";
  await elements.get("login").onsubmit({ preventDefault() {} });
  assert.equal(reloaded, true);
  assert.ok(replies.length === 2 && replies.every(reply => reply.bodyUsed));
  assert.equal(elements.get("password").value, "");
  assert.equal(requests[0][0], login);
  assert.deepEqual(requests[1], ["/api/workspace-state", { preferences: { language: "en" } }]);
});
