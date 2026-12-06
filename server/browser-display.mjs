import net from "node:net";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { isAbsolute } from "node:path";
import { finished } from "node:stream/promises";
import { ApiError, sendJson } from "./http.mjs";

const base = "/api/browser/desktop/";
const inputLimit = 1024 * 1024;
const backlogLimit = 8 * 1024 * 1024;
const idleMs = 45_000;
const pollMs = 12_000;
const gone = () => new ApiError(410, "DISPLAY_CLOSED", "浏览器画面连接已结束，请重新连接。");
const busy = () => new ApiError(409, "DISPLAY_BUSY", "上一次画面请求尚未结束。");
const tooLarge = () => new ApiError(413, "DISPLAY_SIZE", "单次浏览器输入数据过大。");

function reply(res, bytes = null) {
  res.writeHead(bytes ? 200 : 204, {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(bytes);
}

async function readInput(req) {
  if (Number(req.headers["content-length"]) > inputLimit) {
    req.resume();
    throw tooLarge();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > inputLimit) {
      req.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// Called only by the private router after owner authentication and Origin validation.
// The only upstream is the operator's Unix-domain RFB socket.
export function createBrowserDisplay(socketPath) {
  let active;

  function close(session) {
    if (active === session) active = null;
    clearTimeout(session.idle);
    session.abort.abort();
    session.socket.destroy();
    if (session.writer && !session.writer.complete) session.writer.destroy();
    session.wake?.();
  }

  function touch(session) {
    clearTimeout(session.idle);
    session.idle = setTimeout(() => close(session), idleMs).unref();
  }

  async function open(res) {
    if (active) close(active);
    const socket = new net.Socket({ readableHighWaterMark: backlogLimit });
    const session = { id: randomBytes(32).toString("base64url"), socket, abort: new AbortController() };
    active = session;
    // Pull in readable mode so the Unix socket applies backpressure when a slow
    // client has not collected its remaining frame bytes.
    socket.on("readable", () => session.wake?.());
    socket.on("error", () => close(session));
    socket.on("close", () => close(session));
    socket.on("end", () => close(session));
    try {
      const signal = AbortSignal.any([session.abort.signal, AbortSignal.timeout(5000)]);
      socket.connect({ path: socketPath });
      await once(socket, "connect", { signal });
    } catch {
      close(session);
      throw new ApiError(503, "DISPLAY_UNAVAILABLE", "服务器上的私人浏览器画面暂时不可用。");
    }
    if (active !== session || res.destroyed) {
      close(session);
      throw gone();
    }
    touch(session);
    sendJson(res, 200, { sessionId: session.id });
  }

  async function read(session, res) {
    if (session.reading) throw busy();
    session.reading = true;
    try {
      if (!session.socket.readableLength) {
        await new Promise((resolve) => {
          function wake() {
            clearTimeout(timer);
            res.off("close", wake);
            session.wake = null;
            resolve();
          }
          const timer = setTimeout(wake, pollMs).unref();
          session.wake = wake;
          res.once("close", wake);
        });
      }
      if (res.destroyed) return;
      if (active !== session) throw gone();
      const size = Math.min(session.socket.readableLength, inputLimit);
      const bytes = size ? session.socket.read(size) : null;
      const flushed = finished(res, { cleanup: true });
      reply(res, bytes);
      try { await flushed; }
      catch { if (bytes) close(session); } // Lost frame bytes require a new RFB handshake.
    } finally {
      session.reading = false;
    }
  }

  async function write(session, req, res) {
    if (session.writer) throw busy();
    session.writer = req;
    try {
      const bytes = await readInput(req);
      if (active !== session || session.socket.destroyed) throw gone();
      if (bytes.length) {
        await new Promise((resolve, reject) => {
          session.socket.write(bytes, (error) => error ? reject(gone()) : resolve());
        });
      }
      reply(res);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, "DISPLAY_INPUT", "浏览器输入请求已中断，请重新连接。");
    } finally {
      session.writer = null;
    }
  }

  return async function handleDisplay(req, res, path) {
    if (!socketPath || !isAbsolute(socketPath)) throw new ApiError(404, "DISPLAY_DISABLED", "私人浏览器画面未启用。");
    if (req.method !== "POST") throw new ApiError(405, "METHOD_NOT_ALLOWED", "请使用 POST。");
    if (path === base + "open") return open(res);
    if (![base + "read", base + "write", base + "close"].includes(path)) {
      throw new ApiError(404, "NOT_FOUND", "私人浏览器没有这个接口。");
    }
    const session = active;
    if (!session || req.headers["x-polyflow-display"] !== session.id) throw gone();
    touch(session);
    if (path === base + "read") return read(session, res);
    if (path === base + "write") return write(session, req, res);
    close(session);
    reply(res);
  };
}
