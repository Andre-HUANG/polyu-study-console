// Raw channel for noVNC's RFB constructor. The server exchanges the RFB byte
// stream over authenticated same-origin requests; independent read and write
// lanes each have at most one request in flight.
const base = "/api/browser/desktop/";
const batchSize = 32 * 1024;
const writeLimit = 1024 * 1024;
const readLimit = 1024 * 1024;

export class HttpDisplay {
  binaryType = "arraybuffer";
  protocol = "";
  readyState = "connecting";
  bufferedAmount = 0;
  onmessage = null;
  onerror = null;
  onclose = null;
  #onopen = null;
  #started = false;
  #fetch;
  #session = null;
  #shutdown = new AbortController();
  #batches = [];
  #writing = false;
  #onPageHide = () => this.close();

  constructor(fetchImpl = globalThis.fetch.bind(globalThis)) {
    if (globalThis.location && globalThis.location.protocol !== "https:") {
      throw new Error("远程浏览器需要 HTTPS。");
    }
    this.#fetch = fetchImpl;
    globalThis.addEventListener?.("pagehide", this.#onPageHide, { once: true });
  }

  get onopen() { return this.#onopen; }
  set onopen(listener) {
    this.#onopen = listener;
    // Websock.attach first installs onmessage, then onopen and onclose.
    if (listener && !this.#started && this.readyState === "connecting") {
      this.#started = true;
      queueMicrotask(() => this.#connect());
    }
  }

  async #post(action, session, body, consume) {
    // An open that races a manual close must be allowed to return its session
    // ID so it can be released. The independent close request survives unload.
    const activeIO = action === "read" || action === "write";
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (activeIO) {
      if (this.#shutdown.signal.aborted) throw new Error("Display closed");
      this.#shutdown.signal.addEventListener("abort", abort, { once: true });
    }
    const timeout = setTimeout(abort, 30_000);
    const headers = session ? { "X-PolyFlow-Display": session } : {};
    if (body) headers["Content-Type"] = "application/octet-stream";
    try {
      const response = await this.#fetch(base + action, {
        method: "POST", mode: "same-origin", credentials: "same-origin",
        redirect: "error", cache: "no-store", referrerPolicy: "same-origin",
        keepalive: action === "close", signal: controller.signal, headers, body
      });
      if (!response.ok) throw new Error("Display request failed");
      if (consume) return await consume(response);
      await response.body?.cancel();
    } finally {
      clearTimeout(timeout);
      if (activeIO) this.#shutdown.signal.removeEventListener("abort", abort);
    }
  }

  async #connect() {
    if (this.readyState !== "connecting") return;
    try {
      const { sessionId } = await this.#post("open", null, undefined, (res) => res.json());
      if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(sessionId)) {
        throw new Error("Invalid display session");
      }
      if (this.readyState !== "connecting") {
        this.#release(sessionId);
        return;
      }
      this.#session = sessionId;
      this.readyState = "open";
      this.#onopen?.({ type: "open" });
      while (this.readyState === "open") {
        await this.#post("read", sessionId, undefined, (res) => this.#receive(res));
      }
    } catch {
      this.#finish(false);
    }
  }

  async #receive(response) {
    if (response.status === 204) return;
    if (response.status !== 200 || !/^application\/octet-stream(?:;|$)/i.test(response.headers.get("Content-Type") || "") ||
        Number(response.headers.get("Content-Length")) > readLimit || !response.body) {
      await response.body?.cancel();
      throw new Error("Unexpected display response");
    }
    const reader = response.body.getReader();
    let total = 0;
    try {
      while (this.readyState === "open") {
        const { value, done } = await reader.read();
        if (done) return;
        total += value.byteLength;
        if (total > readLimit) throw new Error("Display read limit exceeded");
        if (this.readyState === "open" && value.byteLength) {
          // Only expose this chunk's exact byte range, including when a browser
          // supplies a view into a larger underlying buffer.
          const data = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength ?
            value.buffer : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
          this.onmessage?.({ type: "message", data });
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  send(value) {
    if (this.readyState !== "open") throw new Error("Display is not open");
    let bytes;
    if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
    else throw new TypeError("Expected binary RFB data");
    if (this.bufferedAmount + bytes.byteLength > writeLimit) {
      this.#finish(false);
      return;
    }
    if (!bytes.byteLength) return;
    this.bufferedAmount += bytes.byteLength;
    // Copy immediately: noVNC reuses its send buffer as soon as send returns.
    for (let offset = 0; offset < bytes.length;) {
      let batch = this.#batches.at(-1);
      if (!batch || batch.used === batchSize) {
        batch = { data: new Uint8Array(batchSize), used: 0 };
        this.#batches.push(batch);
      }
      const size = Math.min(batchSize - batch.used, bytes.length - offset);
      batch.data.set(bytes.subarray(offset, offset + size), batch.used);
      batch.used += size;
      offset += size;
    }
    if (!this.#writing) {
      this.#writing = true;
      queueMicrotask(() => this.#flush());
    }
  }

  async #flush() {
    try {
      while (this.readyState === "open" && this.#batches.length) {
        const batch = this.#batches.shift();
        try {
          await this.#post("write", this.#session, batch.data.subarray(0, batch.used));
        } finally {
          batch.data.fill(0);
        }
        if (this.readyState === "open") this.bufferedAmount -= batch.used;
      }
    } catch {
      // A failed POST may already have sent the bytes; replay would duplicate input.
      this.#finish(false);
    } finally {
      this.#writing = false;
    }
  }

  close() { this.#finish(true); }

  #release(session) {
    this.#post("close", session).catch(() => {});
  }

  #finish(clean) {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.#shutdown.abort();
    globalThis.removeEventListener?.("pagehide", this.#onPageHide);
    for (const batch of this.#batches) batch.data.fill(0);
    this.#batches = [];
    this.bufferedAmount = 0;
    if (this.#session) this.#release(this.#session);
    this.#session = null;
    queueMicrotask(() => {
      if (!clean) this.onerror?.({ type: "error" });
      this.onclose?.({ type: "close", code: clean ? 1000 : 1006, reason: "", wasClean: clean });
    });
  }
}
