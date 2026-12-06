import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ApiError, readJson, sendJson } from "./http.mjs";
import { snapshotPayload } from "./publish-snapshot.mjs";
import { handlePersonalTasks } from "./personal-tasks.mjs";
import { handlePersonalSchedule } from "./personal-schedule.mjs";
import { handleWorkspaceState } from "./workspace-state.mjs";
import { createOwnerAuth, serveOwnerLogin } from "./owner-auth.mjs";
import { createPrivateSources } from "./private-sources.mjs";
import { readBrowser } from "./browser-client.mjs";
import { createBrowserDisplay } from "./browser-display.mjs";

const digest = (text) => createHash("sha256").update(text).digest();
const snapshotLimit = 16 * 1024 * 1024;
const socketCookieName = "__Secure-polyflow-desktop";
const socketTicketSeconds = 300;

// One owner behind an HTTPS reverse proxy. This mode never starts a desktop connector.
export function createPrivateServer({ dataRoot, appName, appVersion, institution, canvasBaseUrl, origin, password, syncKey, getKey, canvasToken, fetchCanvasToken, ai, schoolLogin = null, browserSocket = process.env.POLYFLOW_BROWSER_SOCKET }) {
  if (!origin || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) {
    throw new Error("POLYFLOW_PUBLIC_ORIGIN 需要填写完整的 HTTPS 来源，例如 https://planner.example.com");
  }
  if (!password || password.length < 16 || (syncKey && (syncKey.length < 32 || password === syncKey))) {
    throw new Error("个人密码至少 16 字符。启用设备推送时，另设至少 32 字符的设备密钥。");
  }
  const device = syncKey ? digest("Bearer " + syncKey) : null;
  const directory = join(dataRoot, "private");
  const owner = createOwnerAuth({ directory, password, syncKey });
  const sources = createPrivateSources({ directory, origin, canvasBaseUrl, getKey, canvasToken, fetchCanvasToken, browserSocket, schoolLogin });
  const handleDisplay = createBrowserDisplay(browserSocket ? join(dirname(browserSocket), "display.sock") : null);
  const queues = new Map();
  const pathFor = (source) => join(directory, source + ".json");
  const tickets = new Map();
  const publicSite = new URL(origin);
  const desktopQuery = new URLSearchParams({
    host: publicSite.hostname, port: publicSite.port || "443", encrypt: "true",
    path: "school-browser/socket", autoconnect: "true", resize: "scale"
  });

  function issueSocketTicket() {
    const now = Date.now();
    for (const [cookie, expiresAt] of tickets) {
      if (expiresAt <= now) tickets.delete(cookie);
    }
    if (tickets.size >= 128) tickets.delete(tickets.keys().next().value);
    const cookie = socketCookieName + "=" + randomBytes(32).toString("base64url");
    tickets.set(cookie, now + socketTicketSeconds * 1000);
    return cookie + "; Path=/school-browser/socket; Max-Age=" + socketTicketSeconds + "; HttpOnly; Secure; SameSite=Strict";
  }

  async function load(source) {
    try { return JSON.parse(await readFile(pathFor(source), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }

  async function hasSnapshot(source) {
    try { return (await stat(pathFor(source))).isFile(); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  }

  async function save(source, data) {
    const previous = await load(source);
    if (previous && Date.parse(previous.fetchedAt) >= Date.parse(data.fetchedAt)) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
      await rename(temporary, pathFor(source));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  return async function handlePrivate(req, res, url) {
    const path = url.pathname;
    if (path === "/healthz" && req.method === "GET") {
      sendJson(res, 200, { ok: true, name: appName });
      return true;
    }
    if (req.method === "GET" && ["/login", "/login/campus.webp", "/login/polyu-favicon.ico"].includes(path)) {
      await serveOwnerLogin(res, path);
      return true;
    }
    if (path === "/api/auth/login" && req.method === "POST") {
      if (req.headers.origin !== origin) throw new ApiError(403, "FORBIDDEN_ORIGIN", "请从个人工作台操作。");
      await owner.login(req, res);
      return true;
    }
    const upload = /^\/api\/device-sync\/(canvas|outlook)$/.exec(path);
    if (upload && !device) throw new ApiError(404, "DEVICE_SYNC_DISABLED", "设备推送未启用。");
    const socketCheck = path === "/api/browser/socket-access" && req.method === "GET";
    // Only Nginx's WebSocket access check accepts the short-lived socket cookie.
    const socketAllowed = browserSocket && socketCheck && String(req.headers.cookie || "").split(/;\s*/).some((cookie) => tickets.get(cookie) > Date.now());
    const permitted = upload ? timingSafeEqual(digest(req.headers.authorization || ""), device)
      : socketAllowed || await owner.authorized(req, res);
    if (!permitted) {
      if (req.method === "GET" && (path === "/" || path === "/index.html") && /\btext\/html\b/i.test(req.headers.accept || "")) {
        await serveOwnerLogin(res);
        return true;
      }
      if (!upload) res.setHeader("WWW-Authenticate", ['Basic', 'realm="PolyU Console", charset="UTF-8"'].join(' '));
      throw new ApiError(401, "LOGIN_REQUIRED", "请使用个人工作台账号登录。");
    }
    if (upload) {
      if (req.method !== "PUT") throw new ApiError(405, "METHOD_NOT_ALLOWED", "请使用 PUT。");
      const source = upload[1];
      const body = await readJson(req, snapshotLimit);
      let data;
      try {
        data = snapshotPayload(source, body);
        if (!Number.isFinite(Date.parse(data.fetchedAt)) || Date.parse(data.fetchedAt) > Date.now() + 300_000) throw new Error();
      } catch {
        throw new ApiError(400, "INVALID_SNAPSHOT", "同步数据格式或时间无效。");
      }
      const pending = (queues.get(source) || Promise.resolve()).catch(() => {}).then(() => save(source, data));
      queues.set(source, pending);
      try { await pending; } finally { if (queues.get(source) === pending) queues.delete(source); }
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (!["HEAD", "GET"].includes(req.method) && req.headers.origin !== origin) {
      throw new ApiError(403, "FORBIDDEN_ORIGIN", "请从个人工作台操作。");
    }
    if (!path.startsWith("/api/")) return false;
    if (path.startsWith("/api/auth/")) {
      if (req.method !== "POST") throw new ApiError(405, "METHOD_NOT_ALLOWED", "请使用 POST。");
      if (path === "/api/auth/logout") {
        await owner.logout(req, res);
        tickets.clear();
      }
      else if (path === "/api/auth/credentials") {
        await owner.change(req, res);
        tickets.clear();
      } else throw new ApiError(404, "NOT_FOUND", "没有这个接口。");
      return true;
    }
    if (path.startsWith("/api/browser/") && !browserSocket) {
      throw new ApiError(404, "BROWSER_DISABLED", "此服务器尚未启用私人浏览器。");
    }
    if (/^\/api\/browser\/desktop\/(open|read|write|close)$/.test(path)) {
      if (req.method !== "POST") throw new ApiError(405, "METHOD_NOT_ALLOWED", "请使用 POST。");
      await handleDisplay(req, res, path);
    } else if (path === "/api/browser/ticket" && req.method === "GET") {
      if ((req.headers.origin && req.headers.origin !== origin) || ["cross-site", "same-site"].includes(req.headers["sec-fetch-site"])) {
        throw new ApiError(403, "FORBIDDEN_ORIGIN", "请从个人工作台打开服务器浏览器。");
      }
      res.writeHead(303, {
        "location": "/school-browser/vnc.html?" + desktopQuery,
        "set-cookie": issueSocketTicket(),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer"
      });
      res.end();
    } else if (socketCheck || (path === "/api/browser/access" && req.method === "GET")) {
      if (socketCheck && req.headers.origin !== origin) {
        throw new ApiError(403, "FORBIDDEN_ORIGIN", "请从个人工作台连接服务器浏览器。");
      }
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
    } else if (path === "/api/browser/canvas" && req.method === "POST") {
      const feed = await readBrowser(browserSocket, "/canvas/feed");
      await sources.connectCalendar(feed.url);
      sendJson(res, 200, { ok: true });
    } else if (path === "/api/browser/canvas/courses" && req.method === "POST") {
      await sources.importBrowserCanvas();
      sendJson(res, 200, { ok: true });
    } else if (path === "/api/browser/canvas/courses" && req.method === "DELETE") {
      await sources.disconnectBrowserCanvas();
      sendJson(res, 200, { ok: true });
    } else if (path === "/api/browser/outlook" && req.method === "POST") {
      await sources.importBrowserMail();
      sendJson(res, 200, { ok: true });
    } else if (path === "/api/browser/outlook" && req.method === "DELETE") {
      await sources.disconnectBrowserMail();
      sendJson(res, 200, { ok: true });
    } else if (/^\/api\/personal-tasks(?:\/[^/]+)?$/.test(path)) {
      await handlePersonalTasks(req, res, directory);
    } else if (/^\/api\/personal-schedule(?:\/[^/]+)?$/.test(path)) {
      await handlePersonalSchedule(req, res, directory);
    } else if (path === "/api/workspace-state") {
      await handleWorkspaceState(req, res, directory);
    } else if (await ai?.handleFeatures?.(req, res, path, {
      readSnapshot: source => sources.cached(source, () => load(source))
    })) {
      return true;
    } else if (path.startsWith("/api/ai/") && ai) {
      await ai.handle(req, res, path);
    } else if (path === "/api/integrations/canvas/calendar" && req.method === "POST") {
      const body = await readJson(req);
      await sources.connectCalendar(body?.url);
      sendJson(res, 200, {ok: true});
    } else if (path === "/api/integrations/canvas/calendar" && req.method === "DELETE") {
      await sources.disconnectCalendar();
      sendJson(res, 200, {ok: true});
    } else if ((path === "/api/outlook/authorize" || path === "/api/canvas/authorize") && req.method === "POST") {
      sendJson(res, 200, { url: path === "/api/canvas/authorize" ? sources.beginCanvas(res) : sources.beginGraph(res) });
    } else if (path === "/api/canvas/authorize" && req.method === "DELETE") {
      await sources.disconnectCanvas();
      sendJson(res, 200, { ok: true });
    } else if (["/api/integrations/outlook/graph/callback", "/api/integrations/canvas/oauth/callback"].includes(path) && req.method === "GET") {
      const isCanvas = path === "/api/integrations/canvas/oauth/callback";
      res.setHeader("cache-control", "no-store");
      res.setHeader("referrer-policy", "no-referrer");
      try {
        if (isCanvas) await sources.completeCanvas(req, res, url);
        else await sources.completeGraph(req, res, url);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        // All page text is local. OAuth parameters never enter the response or logs.
        res.writeHead(error.status, {"content-type": "text/html; charset=utf-8"});
        const provider = isCanvas ? "Canvas" : "Outlook";
        res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${provider} 授权</title><h1>${provider} 授权未完成</h1><p>请回到刚才发起连接的浏览器，从设置页重试。如果学校要求管理员批准，请联系学校 IT。</p><a href="/#settings">返回 PolyFlow 设置</a></html>`);
        return true;
      }
      res.writeHead(303, { location: isCanvas ? "/?connected=canvas#settings" : "/?connected=outlook#settings" });
      res.end();
    } else if (path === "/api/integrations/outlook" && req.method === "DELETE") {
      await sources.disconnectGraph();
      sendJson(res, 200, {ok: true});
    } else if (path === "/api/integrations/status" && req.method === "GET") {
      const [canvas, outlook, direct] = await Promise.all([hasSnapshot("canvas"), hasSnapshot("outlook"), sources.status()]);
      sendJson(res, 200, {
        app: { name: appName, version: appVersion, institution, deployment: "private-server", ownerUsername: await owner.username(), accountEditable: true, personalTasksSync: true, workspaceStateSync: true, browserEnabled: Boolean(browserSocket) },
        ...ai?.snapshot(),
        canvas: { configured: Boolean(direct.canvas || canvas), source: direct.canvas || (canvas ? "device" : null), mode: direct.canvas || "snapshot", calendarEnabled: true, baseUrl: canvasBaseUrl, bridgeEnabled: false,
          connectionId: direct.canvasConnectionId, calendarConnected: direct.calendarConnected, browserConnected: direct.browserCanvasConnected,
          browserNeedsLogin: direct.browserCanvasError?.code === "CANVAS_BROWSER_LOGIN_REQUIRED",
          oauthEnabled: direct.canvasAuth.available, oauthConnected: direct.canvasAuth.connected, oauthNeedsLogin: direct.canvasAuth.needsLogin, oauthSetupIssue: direct.canvasAuth.setupIssue },
        outlook: { configured: Boolean(direct.outlook.connected || direct.browserMailId || outlook), source: direct.outlook.connected ? "graph" : direct.browserMailId ? "browser" : outlook ? "device" : null, connectionId: direct.outlook.connectionId || direct.browserMailId || null, graphEnabled: direct.outlook.available, needsLogin: direct.outlook.needsLogin, setupIssue: direct.outlook.setupIssue, bridgeEnabled: false }
      });
    } else {
      const match = /^\/api\/(canvas|outlook)\/sync$/.exec(path);
      if (!match || req.method !== "GET") throw new ApiError(404, "NOT_FOUND", "个人服务器没有这个接口。");
      const data = await sources.refresh(match[1], url.searchParams.get("refresh") === "1") || await load(match[1]);
      if (!data && match[1] === "canvas") {
        const { browserCanvasError } = await sources.status();
        if (browserCanvasError) throw new ApiError(browserCanvasError.status, browserCanvasError.code, browserCanvasError.message);
      }
      if (!data) throw new ApiError(404, "NOT_CONNECTED", "请在连接与设置中添加数据来源。");
      sendJson(res, 200, data);
    }
    return true;
  };
}
