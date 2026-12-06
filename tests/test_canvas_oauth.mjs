import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvasOAuth } from "../server/canvas-oauth.mjs";

const campus = "https://canvas.example.test";
const origin = "https://planner.example.test";
const callback = origin + "/api/integrations/canvas/oauth/callback";
const tokens = (access = "fixture-access", extra = {}) => Response.json({
  access_token: access, refresh_token: "fixture-refresh", expires_in: 3600, token_type: "Bearer", ...extra
});
const rejection = (code, status) => Response.json({ error: code, error_description: "untrusted upstream message" }, { status });
const apiRejection = (status) => Object.assign(new Error("School data rejected"), { status });

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-canvas-oauth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const calls = [], responses = [];
  const options = {
    directory, origin, canvasBaseUrl: campus, getKey: async () => key,
    env: { CANVAS_OAUTH_CLIENT_ID: "123", CANVAS_OAUTH_CLIENT_SECRET: "fixture-client-secret" },
    fetchImpl: async (url, opts) => {
      assert.equal(url, campus + "/login/oauth2/token");
      assert.equal(opts.redirect, "error");
      calls.push(opts);
      assert.ok(responses.length);
      return responses.shift();
    }, ...overrides
  };
  const oauth = createCanvasOAuth(options);
  const start = () => {
    const headers = new Headers();
    const res = { setHeader: (key, value) => headers.set(key, value) };
    const official = new URL(oauth.begin(res));
    const result = { url: new URL(callback), req: { headers: { cookie: headers.get("Set-Cookie").split(";")[0] } }, res, headers, official };
    result.url.searchParams.set("state", official.searchParams.get("state"));
    result.url.searchParams.set("code", "fixture-code");
    return result;
  };
  const complete = (flow) => oauth.complete(flow.req, flow.res, flow.url);
  return { oauth, options, start, complete, calls, responses, file: join(directory, "canvas-oauth-credential.json") };
}

test("authorization is school-hosted, read-only and browser-bound; credentials survive restart encrypted", async (t) => {
  const f = await fixture(t);
  const flow = f.start();
  assert.equal(flow.official.origin + flow.official.pathname, campus + "/login/oauth2/auth");
  const query = flow.official.searchParams;
  assert.equal(query.get("client_id"), "123");
  assert.equal(query.get("redirect_uri"), callback);
  assert.equal(query.get("response_type"), "code");
  assert.match(flow.headers.get("Set-Cookie"), /HttpOnly; Secure; SameSite=Lax/);
  const scopes = query.get("scope").split(" ");
  assert.equal(scopes.length, 5);
  assert.ok(scopes.every((scope) => scope.startsWith("url:GET|/api/v1/courses")));
  assert.ok(!flow.official.href.includes("fixture-client-secret"));
  await assert.rejects(f.oauth.complete({ headers: { cookie: "" } }, flow.res, flow.url), { code: "CANVAS_OAUTH_STATE" });
  assert.equal(f.calls.length, 0);
  f.responses.push(tokens());
  await f.complete(flow);
  assert.equal(f.calls[0].body.get("grant_type"), "authorization_code");
  assert.equal(f.calls[0].body.get("code"), "fixture-code");
  assert.equal(f.calls[0].body.get("redirect_uri"), callback);
  assert.match(flow.headers.get("Set-Cookie"), /Max-Age=0/);
  await assert.rejects(f.complete(flow), { code: "CANVAS_OAUTH_STATE" });
  assert.doesNotMatch(await readFile(f.file, "utf8"), /fixture-|accessToken|refreshToken/);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  const resumed = createCanvasOAuth(f.options);
  const status = await resumed.status();
  assert.equal(status.connected, true);
  assert.equal(status.needsLogin, false);
  assert.ok(status.connectionId);
  assert.doesNotMatch(JSON.stringify(status), /fixture-|accessToken|refreshToken/);
  await resumed.sync(async (access) => assert.equal(access, "fixture-access"));
  assert.equal(f.calls.length, 1);
  assert.equal((await createCanvasOAuth({ ...f.options, canvasBaseUrl: "https://campus-b.example.test" }).status()).connected, false);
});

test("stale, canceled, wrong-path and replayed flows never exchange credentials", async (t) => {
  const f = await fixture(t);
  const one = f.start(), two = f.start();
  two.url.searchParams.set("error", "access_denied");
  await assert.rejects(f.complete(two), { code: "CANVAS_OAUTH_CANCELED" });
  await assert.rejects(f.complete(two), { code: "CANVAS_OAUTH_STATE" });
  const wrong = new URL(one.url); wrong.pathname = "/other";
  await assert.rejects(f.oauth.complete(one.req, one.res, wrong), { code: "CANVAS_OAUTH_STATE" });
  const future = Date.now() + 601_000;
  t.mock.method(Date, "now", () => future);
  await assert.rejects(f.complete(one), { code: "CANVAS_OAUTH_STATE" });
  assert.equal(f.calls.length, 0);
});

test("one school 401 restores access through refresh, same connection ID, 403 does not refresh", async (t) => {
  const f = await fixture(t);
  f.responses.push(tokens());
  await f.complete(f.start());
  const connection = (await f.oauth.status()).connectionId;
  f.responses.push(tokens("new-access", { refresh_token: undefined }));
  await f.oauth.sync(async (access) => {
    if (access === "fixture-access") throw apiRejection(401);
    assert.equal(access, "new-access");
  });
  assert.equal(f.calls[1].body.get("grant_type"), "refresh_token");
  assert.equal(f.calls[1].body.get("refresh_token"), "fixture-refresh");
  assert.equal(f.calls[1].body.get("redirect_uri"), callback);
  assert.equal((await f.oauth.status()).connectionId, connection);
  await assert.rejects(f.oauth.sync(async () => { throw apiRejection(403); }), { status: 403 });
  assert.equal(f.calls.length, 2);
  assert.equal((await f.oauth.status()).needsLogin, false);
  f.responses.push(tokens("another-access", { refresh_token: undefined }));
  await assert.rejects(f.oauth.sync(async () => { throw apiRejection(401); }), { code: "CANVAS_OAUTH_REAUTH" });
  assert.equal((await f.oauth.status()).needsLogin, true);
  await assert.rejects(f.oauth.sync(async () => assert.fail()), { code: "CANVAS_OAUTH_REAUTH" });
  assert.equal(f.calls.length, 3);
});

test("expiring tokens refresh before reads; transient failures retain authorization, revoked grants require login", async (t) => {
  const f = await fixture(t);
  f.responses.push(tokens("short", { expires_in: 3 }));
  await f.complete(f.start());
  const id = (await f.oauth.status()).connectionId;
  f.responses.push(rejection("temporary", 503));
  await assert.rejects(f.oauth.sync(async () => assert.fail()), { code: "CANVAS_OAUTH_UNAVAILABLE" });
  assert.equal((await f.oauth.status()).needsLogin, false);
  f.responses.push(rejection("invalid_grant", 400));
  await assert.rejects(f.oauth.sync(async () => assert.fail()), { code: "CANVAS_OAUTH_REAUTH" });
  assert.equal((await f.oauth.status()).needsLogin, true);
  f.responses.push(tokens("restored"));
  await f.complete(f.start());
  assert.notEqual((await f.oauth.status()).connectionId, id);
  assert.equal((await f.oauth.status()).needsLogin, false);
});

test("disconnect revokes only the app grant on Canvas and clears local state after confirmation", async (t) => {
  const f = await fixture(t);
  f.responses.push(tokens());
  await f.complete(f.start());
  const unfinished = f.start();
  f.responses.push(rejection("temporary", 503));
  await assert.rejects(f.oauth.disconnect(), { code: "CANVAS_OAUTH_REVOKE" });
  assert.equal((await f.oauth.status()).connected, true);
  f.responses.push(new Response(null, { status: 204 }));
  await f.oauth.disconnect();
  const revoke = f.calls.at(-1);
  assert.equal(revoke.method, "DELETE");
  assert.equal(revoke.headers.authorization, "Bearer fixture-access");
  assert.equal(revoke.body, undefined);
  assert.equal((await f.oauth.status()).connected, false);
  await assert.rejects(f.complete(unfinished), { code: "CANVAS_OAUTH_STATE" });
});

test("missing credentials or malformed origins disable OAuth without affecting other Canvas connections", async (t) => {
  for (const options of [{ env: {} }, { canvasBaseUrl: "http://canvas.example.test" }, { origin: "https://bad.example/next" }]) {
    const f = await fixture(t, options);
    assert.equal((await f.oauth.status()).available, false);
    assert.throws(() => f.start(), { code: "CANVAS_OAUTH_SETUP" });
    assert.equal(f.calls.length, 0);
  }
});
