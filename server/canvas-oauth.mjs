import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "./http.mjs";
import { encryptCredential, decryptCredential } from "./credential-crypto.mjs";

const callbackPath = "/api/integrations/canvas/oauth/callback";
const cookie = "__Host-polyflow-canvas";
const ttl = 600_000;
const scopes = [
  "/api/v1/courses", "/api/v1/courses/:course_id/assignments",
  "/api/v1/courses/:course_id/assignments/:assignment_id/submissions/:user_id",
  "/api/v1/courses/:course_id/modules", "/api/v1/courses/:course_id/modules/:module_id/items"
].map((path) => "url:GET|" + path).join(" ");

function httpsOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.hash && !url.search) return url.origin;
  } catch { /* configuration validation */ }
  return null;
}

const reauthorize = () => new ApiError(401, "CANVAS_OAUTH_REAUTH", "Canvas 需要重新授权，请在设置中使用学校账号登录。");

// Only the authenticated private workspace owner can start, complete or remove this connection.
export function createCanvasOAuth({ directory, origin, canvasBaseUrl, getKey, env = process.env, fetchImpl = fetch }) {
  const issuer = httpsOrigin(canvasBaseUrl);
  const site = httpsOrigin(origin);
  const clientId = env.CANVAS_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.CANVAS_OAUTH_CLIENT_SECRET?.trim();
  const setupIssue = !site || !issuer ? "请配置个人工作台和学校 Canvas 的 HTTPS 来源。"
    : !clientId || !clientSecret ? "请在服务器配置学校签发的 Canvas OAuth 客户端 ID 和密钥。"
    : null;
  const redirectUri = site + callbackPath;
  const tokenEndpoint = issuer + "/login/oauth2/token";
  const file = join(directory, "canvas-oauth-credential.json");
  const flows = new Map();
  let previous = Promise.resolve();

  function requireSetup() {
    if (setupIssue) throw new ApiError(503, "CANVAS_OAUTH_SETUP", setupIssue);
  }

  // Serialize token renewal with account changes and revocation. Atomic replacement
  // also lets status readers observe a complete record while a write is in progress.
  function serial(action) {
    const job = previous.then(action);
    previous = job.catch(() => {});
    return job;
  }

  async function read() {
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    try {
      const saved = decryptCredential(JSON.parse(text), await getKey());
      return saved.issuer === issuer && saved.clientId === clientId ? saved : null;
    } catch {
      throw new ApiError(500, "CANVAS_OAUTH_CREDENTIAL", "无法读取已保存的 Canvas 授权，请检查服务器加密密钥或重新授权。");
    }
  }

  async function write(record) {
    const encrypted = encryptCredential({ ...record, issuer, clientId }, await getKey());
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify(encrypted), { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
    return record;
  }

  async function tokenRequest(options) {
    try {
      return await fetchImpl(tokenEndpoint, { ...options, redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new ApiError(502, "CANVAS_OAUTH_NETWORK", "服务器暂时连不上学校 Canvas 的授权服务。");
    }
  }

  async function exchange(fields, current) {
    const response = await tokenRequest({
      method: "POST", headers: { accept: "application/json" },
      body: new URLSearchParams({ ...fields, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri })
    });
    const data = await response.json().catch(() => null);
    if (response.status === 429 || response.status >= 500) {
      throw new ApiError(503, "CANVAS_OAUTH_UNAVAILABLE", "学校 Canvas 授权服务暂时不可用，请稍后再试。");
    }
    if (!response.ok) {
      if (data?.error === "invalid_grant") throw reauthorize();
      if (["invalid_client", "unauthorized_client", "invalid_scope", "invalid_request"].includes(data?.error)) {
        throw new ApiError(503, "CANVAS_OAUTH_CLIENT", "请检查学校开发者密钥、回调地址及 Canvas 只读权限配置。");
      }
      throw new ApiError(403, "CANVAS_OAUTH_DENIED", "学校 Canvas 拒绝了授权，请检查学校的应用许可。");
    }
    if (typeof data?.access_token !== "string" || !data.access_token || String(data.token_type).toLowerCase() !== "bearer") {
      throw new ApiError(502, "CANVAS_OAUTH_RESPONSE", "学校 Canvas 返回的授权信息不完整。");
    }
    const expires = data.expires_in === undefined ? null : Number(data.expires_in);
    // Modern Canvas keys expire and return a reusable refresh_token only on initial consent.
    // Older non-expiring keys may omit both fields.
    const refreshToken = data.refresh_token || current?.refreshToken || null;
    if ((expires !== null && (!Number.isFinite(expires) || expires <= 0 || !refreshToken)) ||
        (refreshToken !== null && typeof refreshToken !== "string")) {
      throw new ApiError(502, "CANVAS_OAUTH_RESPONSE", "学校 Canvas 返回的授权有效期或续期信息不完整。");
    }
    return write({
      connectionId: current?.connectionId || randomUUID(), accessToken: data.access_token, refreshToken,
      expiresAt: expires === null ? null : Date.now() + expires * 1000
    });
  }

  async function renew(record) {
    try {
      if (!record.refreshToken) throw reauthorize();
      return await exchange({ grant_type: "refresh_token", refresh_token: record.refreshToken }, record);
    } catch (error) {
      if (error.code === "CANVAS_OAUTH_REAUTH") await write({ connectionId: record.connectionId, needsLogin: true });
      throw error;
    }
  }

  async function currentAccess() {
    requireSetup();
    const record = await read();
    if (!record?.accessToken || record.needsLogin) throw reauthorize();
    return record.expiresAt !== null && record.expiresAt <= Date.now() + 60_000 ? renew(record) : record;
  }

  async function revoke(record) {
    if (!record?.accessToken) return;
    // Canvas revokes the app token. Omit expire_sessions to preserve the owner's school login.
    const request = (token) => tokenRequest({ method: "DELETE", headers: { authorization: "Bearer " + token } });
    let response = await request(record.accessToken);
    await response.body?.cancel();
    if (response.status === 401 && record.refreshToken) {
      try {
        const fresh = await renew(record);
        response = await request(fresh.accessToken);
        await response.body?.cancel();
      } catch (error) {
        if (error.code === "CANVAS_OAUTH_REAUTH") return; // The grant was already revoked by Canvas.
        throw error;
      }
    }
    if (!response.ok && !(response.status === 401 && !record.refreshToken)) {
      throw new ApiError(502, "CANVAS_OAUTH_REVOKE", "Canvas 尚未确认撤销，请稍后重试，或在学校 Canvas 的个人设置中撤销授权。");
    }
  }

  return {
    async status() {
      try {
        const record = setupIssue ? null : await read();
        return { available: !setupIssue, connected: Boolean(record), connectionId: record?.connectionId || null,
          needsLogin: Boolean(record?.needsLogin), setupIssue };
      } catch (error) {
        if (error.code !== "CANVAS_OAUTH_CREDENTIAL") throw error;
        return { available: true, connected: false, connectionId: null, needsLogin: true, setupIssue: error.message };
      }
    },
    begin(res) {
      requireSetup();
      const now = Date.now();
      for (const [key, flow] of flows) if (flow.until <= now) flows.delete(key);
      if (flows.size >= 32) flows.delete(flows.keys().next().value);
      const state = randomBytes(32).toString("base64url");
      const binding = randomBytes(32).toString("base64url");
      flows.set(state, { binding, until: now + ttl });
      res.setHeader("Set-Cookie", cookie + "=" + binding + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600");
      const url = new URL("/login/oauth2/auth", issuer);
      url.search = new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirectUri, scope: scopes, state });
      return url.href;
    },
    async complete(req, res, url) {
      requireSetup();
      const params = url.searchParams;
      const state = params.get("state");
      const attempt = flows.get(state);
      const cookies = String(req.headers.cookie || "").split(/;\s*/);
      if (url.pathname !== callbackPath || !attempt || attempt.until <= Date.now() ||
          !cookies.includes(cookie + "=" + attempt.binding)) {
        throw new ApiError(400, "CANVAS_OAUTH_STATE", "授权请求已过期或浏览器不匹配，请从当前设备重新发起。");
      }
      flows.delete(state);
      res.setHeader("Set-Cookie", cookie + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
      if (params.has("error") || !params.get("code")) {
        throw new ApiError(400, "CANVAS_OAUTH_CANCELED", "学校 Canvas 授权未完成，请返回个人工作台重新连接。");
      }
      await serial(() => exchange({ grant_type: "authorization_code", code: params.get("code") }));
    },
    sync(readCanvas) {
      return serial(async () => {
        let record = await currentAccess();
        try {
          return await readCanvas(record.accessToken);
        } catch (error) {
          if (error.status !== 401) throw error;
        }
        record = await renew(record);
        try { return await readCanvas(record.accessToken); }
        catch (error) {
          if (error.status !== 401) throw error;
          await write({ ...record, needsLogin: true });
          throw reauthorize();
        }
      });
    },
    disconnect() {
      flows.clear();
      return serial(async () => {
        await revoke(await read());
        await rm(file, { force: true });
      });
    }
  };
}
