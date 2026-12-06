import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGraphMail } from "../server/graph-mail.mjs";

const origin = "https://planner.example.test";
const env = { MS_GRAPH_CLIENT_ID: "360254cd-f3fe-4712-8515-b0ab50c77de9", MS_GRAPH_CLIENT_SECRET: "fixture-app-secret" };
const callback = () => new URL("/api/integrations/outlook/graph/callback", origin);
const fakeRes = () => new Map();
function begin(graph) {
  const headers = fakeRes();
  const url = new URL(graph.begin({ setHeader: (name, value) => headers.set(name, value) }));
  const cookie = headers.get("Set-Cookie");
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
  assert.equal(url.origin, "https://login.microsoftonline.com");
  assert.equal(url.searchParams.get("redirect_uri"), callback().href);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("scope"), "offline_access https://graph.microsoft.com/Mail.Read");
  const target = callback();
  target.searchParams.set("state", url.searchParams.get("state"));
  target.searchParams.set("code", "fixture-consent");
  return { url, target, cookie: cookie.split(";")[0] };
}
const res = { setHeader() {} };
const token = (access, refresh) => Response.json({ token_type: "Bearer", expires_in: 3600, access_token: access, refresh_token: refresh });

test("Graph web authorization binds state to the initiating device; PKCE and refresh survive a restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-graph-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const getKey = async () => key;
  let challenge;
  const grants = [];
  let fail = null;
  const projected = {
    id: "same-message", subject: "A marked message", from: { emailAddress: { name: "Tutor" } },
    receivedDateTime: "2026-10-01T11:00:00Z", flag: { flagStatus: "flagged" }, importance: "high",
    bodyPreview: "short preview", body: { content: "should not be returned" }, isRead: true,
    webLink: "https://outlook.office365.com/owa/?ItemID=msg&exvsurl=1"
  };
  const requests = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    assert.equal(options.redirect, "error");
    if (url.pathname.endsWith("/token")) {
      assert.equal(url.origin, "https://login.microsoftonline.com");
      assert.equal(options.method, "POST");
      const body = options.body;
      const grant = body.get("grant_type");
      grants.push(grant);
      assert.equal(body.get("client_secret"), env.MS_GRAPH_CLIENT_SECRET);
      if (grant === "authorization_code") {
        assert.equal(body.get("redirect_uri"), callback().href);
        assert.equal(createHash("sha256").update(body.get("code_verifier")).digest("base64url"), challenge);
        return token("access1", "fixture-refresh1");
      }
      if (fail === "revoked") return Response.json({ error: "invalid_grant" }, { status: 400 });
      assert.ok(["fixture-refresh1", "fixture-refresh2"].includes(body.get("refresh_token")));
      return token("access2", "fixture-refresh2");
    }
    assert.equal(url.origin, "https://graph.microsoft.com");
    assert.ok(["Bearer access1", "Bearer access2"].includes(options.headers.authorization));
    requests.push(url.href);
    if (fail === "outage") return new Response(null, { status: 503 });
    if (fail === "invalidAccess") return new Response(null, { status: 401 });
    if (fail === "unsafePage") return Response.json({ value: [], "@odata.nextLink": "https://other.example.test/next" });
    if (url.searchParams.has("page")) {
      return Response.json({ value: [{ ...projected, id: "older", subject: "Older flagged", receivedDateTime: "2024-01-01T00:00:00Z", importance: "normal" }] });
    }
    assert.ok(!url.searchParams.get("$select").split(",").includes("body"));
    const condition = url.searchParams.get("$filter");
    assert.match(condition, /receivedDateTime ge .* and (flag\/flagStatus eq 'flagged'|importance eq 'high')/);
    if (condition.includes("flagStatus")) {
      return Response.json({ value: [projected], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?page=2" });
    }
    return Response.json({ value: [projected] });
  };
  const create = () => createGraphMail({ directory, origin, env, fetchImpl, getKey });
  let graph = create();
  assert.deepEqual(await graph.status(), { available: true, connected: false, connectionId: null, needsLogin: false, setupIssue: null });
  const flow = begin(graph);
  challenge = flow.url.searchParams.get("code_challenge");
  const wrongState = new URL(flow.target);
  wrongState.searchParams.set("state", "wrong");
  const req = { headers: { cookie: flow.cookie } };
  await assert.rejects(graph.complete(req, res, wrongState), { code: "GRAPH_FLOW_INVALID" });
  await assert.rejects(graph.complete({ headers: {} }, res, flow.target), { code: "GRAPH_FLOW_INVALID" });
  assert.deepEqual(grants, []);
  await graph.complete(req, res, flow.target);
  assert.equal((await graph.status()).connected, true);
  const connectionId = (await graph.status()).connectionId;
  assert.ok(connectionId);
  await assert.rejects(graph.complete(req, res, flow.target), { code: "GRAPH_FLOW_INVALID" });
  const file = join(directory, "graph-credential.json");
  assert.doesNotMatch(await readFile(file, "utf8"), /fixture-refresh|access1|fixture-app-secret/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const changedKey = createGraphMail({ directory, origin, env, fetchImpl, getKey: () => randomBytes(32) });
  const damaged = await changedKey.status();
  assert.equal(damaged.available, true);
  assert.equal(damaged.connected, false);
  assert.equal(damaged.needsLogin, true);
  assert.ok(damaged.setupIssue);

  graph = create();
  const [a, b] = await Promise.all([graph.sync(), graph.sync()]);
  assert.deepEqual(a, b);
  assert.deepEqual(a.mails.map((m) => m.subject), ["A marked message", "Older flagged"]);
  assert.deepEqual(a.counts, { mails: 2, unread: 0, events: 0 });
  assert.equal(a.mails[0].link, projected.webLink);
  assert.equal(a.mails[0].body, undefined);
  assert.equal(requests.length, 3);
  assert.deepEqual(grants, ["authorization_code", "refresh_token"]);
  assert.equal((await graph.status()).connectionId, connectionId);
  fail = "outage";
  await assert.rejects(graph.sync(), { code: "GRAPH_UNAVAILABLE" });
  assert.equal((await graph.status()).connected, true);
  fail = "unsafePage";
  await assert.rejects(graph.sync(), { code: "GRAPH_RESPONSE_INVALID" });
  fail = "revoked";
  graph = create();
  await assert.rejects(graph.sync(), { code: "GRAPH_REAUTH_REQUIRED" });
  assert.equal((await graph.status()).needsLogin, true);
  assert.equal((await graph.status()).connected, true);
  assert.equal((await graph.status()).connectionId, connectionId);
  assert.equal((await create().status()).needsLogin, true);
  const newFlow = begin(graph);
  challenge = newFlow.url.searchParams.get("code_challenge");
  await graph.complete({ headers: { cookie: newFlow.cookie } }, res, newFlow.target);
  assert.notEqual((await graph.status()).connectionId, connectionId);
  assert.equal((await graph.status()).needsLogin, false);
  await graph.disconnect();
  assert.equal((await graph.status()).needsLogin, false);
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("Graph setup and denied consent never create a connection", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-graph-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { directory, origin, getKey: () => randomBytes(32), fetchImpl: () => { throw new Error("unexpected connection"); } };
  const disabled = createGraphMail({ ...options, env: {} });
  assert.equal((await disabled.status()).available, false);
  assert.throws(() => disabled.begin(res), { code: "GRAPH_NOT_CONFIGURED" });
  const graph = createGraphMail({ ...options, env });
  const flow = begin(graph);
  flow.target.searchParams.set("error", "access_denied");
  await assert.rejects(graph.complete({ headers: { cookie: flow.cookie } }, res, flow.target), { code: "GRAPH_AUTH_CANCELED" });
  assert.equal((await graph.status()).connected, false);
});
