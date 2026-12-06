import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { HttpDisplay } from "../deploy/private-browser/http-display.js";

const sessionId = "test-display-session";
function fixture(t) {
  const calls = [];
  const events = [];
  const display = new HttpDisplay((url, options) => new Promise((resolve, reject) => {
    const action = url.slice("/api/browser/desktop/".length);
    const data = options.body && Uint8Array.from(options.body);
    assert.equal(url, "/api/browser/desktop/" + action);
    assert.equal(options.method, "POST");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.referrerPolicy, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers["X-PolyFlow-Display"], action === "open" ? undefined : sessionId);
    calls.push({ action, options, data, resolve, reject });
    if (action === "close") resolve(new Response(null, { status: 204 }));
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  t.after(() => display.close());
  display.onerror = () => events.push("error");
  display.onclose = (e) => events.push(e.wasClean ? "closed" : "failed");
  async function call(action, index = 0) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const entry = calls.filter((c) => c.action === action)[index];
      if (entry) return entry;
      await nextTurn();
    }
    assert.fail("Missing request for " + action);
  }
  function attach() {
    display.onopen = () => events.push("open");
    display.onmessage = (e) => events.push([...new Uint8Array(e.data)]);
  }
  async function connect() {
    attach();
    (await call("open")).resolve(Response.json({ sessionId }));
    await call("read");
  }
  return { calls, events, display, call, connect, attach };
}

test("noVNC raw channel, ordered fragmented RFB reads, 204 keepalive and explicit release", async (t) => {
  const { display, call, connect, events } = fixture(t);
  const available = [...Object.keys(display), ...Object.getOwnPropertyNames(Object.getPrototypeOf(display))];
  for (const prop of ["send", "close", "binaryType", "onerror", "onmessage", "onopen", "onclose", "protocol", "readyState"]) {
    assert.ok(available.includes(prop));
  }
  assert.equal(display.readyState, "connecting");
  await connect();
  assert.equal(display.readyState, "open");
  (await call("read")).resolve(new Response(null, { status: 204 }));
  const chunk = new Uint8Array([88, 82, 70, 66, 99]);
  const stream = new ReadableStream({ start(c) {
    c.enqueue(chunk.subarray(1, 4));
    c.enqueue(new Uint8Array([32, 48, 48, 51]));
    c.close();
  } });
  (await call("read", 1)).resolve(new Response(stream, { headers: { "Content-Type": "application/octet-stream" } }));
  await call("read", 2);
  assert.deepEqual(events, ["open", [82, 70, 66], [32, 48, 48, 51]]);
  display.close();
  assert.equal((await call("close")).options.keepalive, true);
  await nextTurn();
  assert.equal(display.readyState, "closed");
  assert.deepEqual(events.slice(-1), ["closed"]);
});

test("copies reused noVNC buffers immediately, batches writes, waits for ACK and preserves input ordering", async (t) => {
  const { display, connect, call, calls } = fixture(t);
  await connect();
  const original = new Uint8Array([44, 1, 2, 55]);
  display.send(original.subarray(1, 3));
  original.fill(0);
  display.send(new Uint8Array([3, 4]).buffer);
  const first = await call("write");
  assert.equal(first.options.headers["Content-Type"], "application/octet-stream");
  assert.deepEqual([...first.data], [1, 2, 3, 4]);
  const large = new Uint8Array(40 * 1024).fill(73);
  large[32768] = 94;
  display.send(large);
  await nextTurn();
  assert.equal(calls.filter((c) => c.action === "write").length, 1);
  assert.equal(display.bufferedAmount, large.length + 4);
  first.resolve(new Response(null, { status: 204 }));
  const second = await call("write", 1);
  assert.deepEqual(second.data, large.subarray(0, 32768));
  second.resolve(new Response(null, { status: 204 }));
  const third = await call("write", 2);
  assert.deepEqual(third.data, large.subarray(32768));
  third.resolve(new Response(null, { status: 204 }));
  await nextTurn();
  assert.equal(display.bufferedAmount, 0);
});

test("close during open discards the eventual open response and releases the exact late session", async (t) => {
  const { display, attach, call, events, calls } = fixture(t);
  attach();
  const opening = await call("open");
  display.close();
  opening.resolve(Response.json({ sessionId }));
  await call("close");
  await nextTurn();
  assert.deepEqual(calls.map((c) => c.action), ["open", "close"]);
  assert.deepEqual(events, ["closed"]);
});

test("failed writes are never replayed, queued input is cleared, and late responses cannot deliver messages", async (t) => {
  const { display, connect, call, calls, events } = fixture(t);
  await connect();
  const reading = await call("read");
  display.send(new Uint8Array([1]));
  const writing = await call("write");
  display.send(new Uint8Array([2]));
  writing.resolve(new Response(null, { status: 502 }));
  await call("close");
  reading.resolve(new Response(new Uint8Array([3]), { headers: { "Content-Type": "application/octet-stream" } }));
  await nextTurn();
  assert.equal(display.readyState, "closed");
  assert.equal(display.bufferedAmount, 0);
  assert.equal(calls.filter((c) => c.action === "write").length, 1);
  assert.deepEqual(events, ["open", "error", "failed"]);
});

test("oversized input or display response never exhausts the client's queue", async (t) => {
  const a = fixture(t);
  await a.connect();
  a.display.send(new Uint8Array(1024 * 1024 + 1));
  await a.call("close");
  assert.equal(a.calls.filter((c) => c.action === "write").length, 0);
  const b = fixture(t);
  await b.connect();
  (await b.call("read")).resolve(new Response(new Uint8Array(1024 * 1024 + 1), {
    headers: { "Content-Type": "application/octet-stream" }
  }));
  await b.call("close");
  await nextTurn();
  assert.deepEqual(b.events, ["open", "error", "failed"]);
});
