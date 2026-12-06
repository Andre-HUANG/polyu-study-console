import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBrowserDisplay } from "../server/browser-display.mjs";
import { sendJson } from "../server/http.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "pfd-"));
  const appPath = join(directory, "h.sock");
  const rfbPath = join(directory, "d.sock");
  const peers = new Set();
  const calls = new EventEmitter();
  const rfb = net.createServer((peer) => {
    peers.add(peer);
    peer.on("error", () => {});
    peer.on("close", () => peers.delete(peer));
  });
  const display = createBrowserDisplay(rfbPath);
  const app = http.createServer(async (req, res) => {
    calls.emit(req.url.split("/").at(-1));
    try { await display(req, res, req.url); }
    catch (error) { sendJson(res, error.status || 500, { code: error.code, message: error.message }); }
  });
  rfb.listen(rfbPath);
  await once(rfb, "listening");
  app.listen(appPath);
  await once(app, "listening");
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    app.closeAllConnections();
    await Promise.all([app, rfb].filter((s) => s.listening).map((s) => new Promise((resolve) => s.close(resolve))));
    await rm(directory, { recursive: true, force: true });
  });

  function start(action, id, method = "POST", headers = {}) {
    const req = http.request({
      socketPath: appPath, path: "/api/browser/desktop/" + action, method, agent: false,
      headers: { ...(id && { "X-PolyFlow-Display": id }), ...headers }
    });
    const result = new Promise((resolve, reject) => {
      req.on("error", reject);
      req.on("response", async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode, data: Buffer.concat(chunks), headers: res.headers });
        } catch (error) { reject(error); }
      });
    });
    return { req, result };
  }
  function call(action, id, data, method) {
    const { req, result } = start(action, id, method);
    req.end(data);
    return result;
  }
  async function open() {
    const connected = once(rfb, "connection");
    const { status, data } = await call("open");
    assert.equal(status, 200);
    const id = JSON.parse(data).sessionId;
    assert.match(id, /^[a-zA-Z0-9_-]{43}$/);
    return { id, peer: (await connected)[0] };
  }
  return { open, call, start, calls, rfb };
}

test("passes an RFB handshake and binary input over separate HTTPS polling requests", async (t) => {
  const f = await fixture(t);
  const { id, peer } = await f.open();
  const greeting = Buffer.from("RFB 003.008\n");
  const waiting = f.call("read", id);
  peer.write(greeting);
  const frame = await waiting;
  assert.equal(frame.status, 200);
  assert.equal(frame.headers["content-type"], "application/octet-stream");
  assert.equal(frame.headers["cache-control"], "no-store");
  assert.deepEqual(frame.data, greeting);
  const input = Buffer.from([0, 255, 1, 2]);
  const received = once(peer, "data");
  assert.equal((await f.call("write", id, input)).status, 204);
  assert.deepEqual((await received)[0], input);
  assert.equal((await f.call("close", id)).status, 204);
  assert.equal((await f.call("write", id, input)).status, 410);
});

test("parallel reads or writes reject ambiguous ordering; replacement invalidates the old session", async (t) => {
  const f = await fixture(t);
  const first = await f.open();
  const enteredRead = once(f.calls, "read");
  const reading = f.call("read", first.id);
  await enteredRead;
  assert.equal((await f.call("read", first.id)).status, 409);
  const enteredWrite = once(f.calls, "write");
  const stalled = f.start("write", first.id);
  stalled.req.write("a");
  await enteredWrite;
  assert.equal((await f.call("write", first.id, Buffer.from("wrong"))).status, 409);
  const input = once(first.peer, "data");
  stalled.req.end("b");
  assert.equal((await stalled.result).status, 204);
  assert.deepEqual((await input)[0], Buffer.from("ab"));
  const second = await f.open();
  assert.notEqual(first.id, second.id);
  assert.equal((await reading).status, 410);
  assert.equal((await f.call("close", first.id)).status, 410);
  assert.equal((await f.call("read", "other")).status, 410);
  second.peer.write("fresh");
  assert.equal((await f.call("read", second.id)).data.toString(), "fresh");
});

test("streaming input over the size limit never reaches the upstream socket", async (t) => {
  const f = await fixture(t);
  const { id, peer } = await f.open();
  const bytes = Buffer.alloc(1024 * 1024);
  const declared = f.start("write", id, "POST", { "content-length": bytes.length + 1 });
  declared.req.flushHeaders();
  assert.equal((await declared.result).status, 413);
  declared.req.destroy();
  const chunked = f.start("write", id);
  chunked.req.write(bytes);
  chunked.req.end("x");
  assert.equal((await chunked.result).status, 413);
  const input = once(peer, "data");
  assert.equal((await f.call("write", id, Buffer.from("ok"))).status, 204);
  assert.deepEqual((await input)[0], Buffer.from("ok"));
});

test("a slow reader consumes more than one backlog of frame data with no loss or reordering", async (t) => {
  const f = await fixture(t);
  const { id, peer } = await f.open();
  const all = Buffer.alloc(9 * 1024 * 1024 + 11);
  for (let i = 0; i < all.length; i += 65536) all.fill(i / 65536, i, Math.min(i + 65536, all.length));
  peer.write(all);
  const received = [];
  let size = 0;
  while (size < all.length) {
    const response = await f.call("read", id);
    assert.equal(response.status, 200);
    assert.ok(response.data.length > 0 && response.data.length <= 1024 * 1024);
    received.push(response.data);
    size += response.data.length;
  }
  assert.deepEqual(Buffer.concat(received), all);
});

test("idle polls finish empty and abandoned sessions close; upstream failures reveal no socket path", async (t) => {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    timer(fn, ms === 45_000 ? 200 : ms === 12_000 ? 15 : ms, ...args));
  const f = await fixture(t);
  const { id, peer } = await f.open();
  const disconnected = once(peer, "close");
  assert.equal((await f.call("read", id)).status, 204);
  await disconnected;
  assert.equal((await f.call("read", id)).status, 410);
  assert.equal((await f.call("open", null, null, "GET")).status, 405);
  assert.equal((await f.call("anywhere", id)).status, 404);
  await new Promise((resolve) => f.rfb.close(resolve));
  const unavailable = await f.call("open");
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(unavailable.data.toString(), /sock|ENOENT/);
});
