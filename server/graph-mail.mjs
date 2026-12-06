import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "./http.mjs";
import { encryptCredential, decryptCredential } from "./credential-crypto.mjs";

const callbackPath = "/api/integrations/outlook/graph/callback";
const flowCookie = "__Host-polyflow-graph";
const scope = "offline_access https://graph.microsoft.com/Mail.Read";
const graphOrigin = "https://graph.microsoft.com";
const inbox = "/v1.0/me/mailFolders/inbox/messages";
const limit = 40;
const guid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const digest = (value) => createHash("sha256").update(value).digest("base64url");

async function microsoftJson(fetchImpl, url, options) {
  let response;
  try {
    response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(15_000), redirect: "error" });
  } catch {
    throw new ApiError(502, "GRAPH_UNREACHABLE", "服务器暂时连不上 Microsoft 365，请稍后再试。");
  }
  const body = await response.json().catch(() => null);
  if (response.status === 429 || response.status >= 500) {
    throw new ApiError(503, "GRAPH_UNAVAILABLE", "Microsoft 365 暂时无法处理请求，请稍后重试。");
  }
  if (response.ok && (!body || typeof body !== "object")) {
    throw new ApiError(502, "GRAPH_RESPONSE_INVALID", "Microsoft 365 返回的数据格式异常。");
  }
  return { response, body };
}

async function priorityMail(fetchImpl, accessToken) {
  const rows = new Map();
  const select = "id,subject,from,receivedDateTime,isRead,importance,flag,bodyPreview,webLink";
  for (const condition of ["flag/flagStatus eq 'flagged'", "importance eq 'high'"]) {
    // Exchange requires the sort property to be first in a combined filter and orderby.
    let page = new URL(inbox, graphOrigin);
    page.search = new URLSearchParams({
      $select: select, $filter: "receivedDateTime ge 1900-01-01T00:00:00Z and " + condition,
      $orderby: "receivedDateTime desc", $top: String(limit)
    }).toString();
    let count = 0;
    const visited = new Set();
    while (page && count < limit) {
      if (page.origin !== graphOrigin || page.username || page.password || visited.has(page.href) || visited.size > limit) {
        throw new ApiError(502, "GRAPH_RESPONSE_INVALID", "Microsoft Graph 返回了无效的分页地址。");
      }
      visited.add(page.href);
      const { response, body } = await microsoftJson(fetchImpl, page, {
        headers: { authorization: "Bearer " + accessToken, Prefer: 'IdType="ImmutableId"' }
      });
      if (response.status === 401) throw new ApiError(401, "GRAPH_ACCESS_EXPIRED", "Microsoft 365 要求刷新授权。");
      if (response.status === 403) throw new ApiError(403, "GRAPH_ACCESS_DENIED", "Microsoft 365 拒绝读取此邮箱，请检查学校的应用许可和邮箱权限。");
      if (!response.ok || !Array.isArray(body?.value)) throw new ApiError(502, "GRAPH_MAIL_ERROR", "Microsoft Graph 无法读取重点邮件。");
      for (const item of body.value.slice(0, limit - count)) {
        count++;
        if (!item?.id || !Number.isFinite(Date.parse(item.receivedDateTime))) {
          throw new ApiError(502, "GRAPH_RESPONSE_INVALID", "Microsoft Graph 返回的邮件记录不完整。");
        }
        const flagged = item.flag?.flagStatus === "flagged";
        const important = item.importance === "high";
        if (!flagged && !important) continue;
        rows.set(item.id, {
          id: "graph-" + digest(item.id), subject: item.subject || "（无主题）",
          sender: item.from?.emailAddress?.name || item.from?.emailAddress?.address || "未知发件人",
          receivedAt: new Date(item.receivedDateTime).toISOString(), flagged, important, unread: item.isRead === false,
          preview: String(item.bodyPreview || "").slice(0, 300),
          link: typeof item.webLink === "string" && /^https:\/\/(?:outlook\.office(?:365)?\.com|outlook\.cloud\.microsoft)\//i.test(item.webLink) ? item.webLink : null
        });
      }
      page = body["@odata.nextLink"] && count < limit ? new URL(body["@odata.nextLink"]) : null;
    }
  }
  const mails = [...rows.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, limit);
  return { fetchedAt: new Date().toISOString(), mails, events: [], counts: { mails: mails.length, unread: mails.filter((m) => m.unread).length, events: 0 } };
}

// This connector is called after the private router authenticates the single workspace owner.
export function createGraphMail({ directory, origin, getKey, env = process.env, fetchImpl = fetch }) {
  const clientId = env.MS_GRAPH_CLIENT_ID?.trim();
  const clientSecret = env.MS_GRAPH_CLIENT_SECRET?.trim();
  const tenant = env.MS_GRAPH_TENANT_ID?.trim() || "organizations";
  const setupIssue = !clientId || !clientSecret ? "请在服务器配置 Microsoft Entra 应用的客户端 ID 和密码。"
    : !guid.test(clientId) || !(guid.test(tenant) || tenant === "organizations") ? "请检查应用 ID 和租户 ID，使用 Entra 提供的 GUID 或 organizations。" : null;
  const authority = "https://login.microsoftonline.com/" + tenant + "/oauth2/v2.0/";
  const redirectUri = origin + callbackPath;
  const file = join(directory, "graph-credential.json");
  let pending;
  let access;
  let lastJob = Promise.resolve();
  let inflightSync;

  function requireSetup() {
    if (setupIssue) throw new ApiError(503, "GRAPH_NOT_CONFIGURED", setupIssue);
  }

  function serial(job) {
    const result = lastJob.then(job);
    lastJob = result.catch(() => {});
    return result;
  }

  async function readCredential() {
    let contents;
    try { contents = await readFile(file, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    try {
      const record = decryptCredential(JSON.parse(contents), await getKey());
      return record.clientId === clientId && record.tenant === tenant ? record : null;
    } catch {
      throw new ApiError(500, "GRAPH_CREDENTIAL_UNREADABLE", "服务器无法解密 Microsoft 授权，请检查加密密钥或重新授权。");
    }
  }

  async function storeCredential(record) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = file + "." + randomUUID() + ".tmp";
    const envelope = encryptCredential({ ...record, clientId, tenant }, await getKey());
    try {
      await writeFile(temporary, JSON.stringify(envelope), { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function exchange(fields) {
    const { response, body } = await microsoftJson(fetchImpl, authority + "token", {
      method: "POST", body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, scope, ...fields })
    });
    if (!response.ok) {
      if (["invalid_grant", "interaction_required", "consent_required"].includes(body?.error)) {
        throw new ApiError(401, "GRAPH_REAUTH_REQUIRED", "Microsoft 365 要求重新授权，请在设置中连接学校 Outlook。");
      }
      if (["invalid_client", "unauthorized_client", "invalid_scope"].includes(body?.error)) {
        throw new ApiError(503, "GRAPH_CLIENT_CONFIG", "请检查服务器配置的 Entra 应用密码、委托权限和 Web 回调地址。");
      }
      throw new ApiError(502, "GRAPH_AUTH_ERROR", "Microsoft 365 未能完成授权，请检查学校的应用许可。");
    }
    if (typeof body.access_token !== "string" || !body.access_token || String(body.token_type).toLowerCase() !== "bearer") {
      throw new ApiError(502, "GRAPH_RESPONSE_INVALID", "Microsoft 365 返回的授权不完整。");
    }
    return body;
  }

  async function acceptTokens(tokens, record) {
    const refreshToken = tokens.refresh_token || record?.refreshToken;
    if (typeof refreshToken !== "string" || !refreshToken) {
      throw new ApiError(502, "GRAPH_OFFLINE_GRANT_MISSING", "Microsoft 365 未授予离线访问，请检查应用权限并重新授权。");
    }
    if (refreshToken !== record?.refreshToken) {
      await storeCredential({ refreshToken, connectionId: record?.connectionId || randomUUID() });
    }
    access = { token: tokens.access_token, until: Date.now() + (Number(tokens.expires_in) || 0) * 1000 };
  }

  async function refresh() {
    const record = await readCredential();
    if (!record?.refreshToken) throw new ApiError(401, "GRAPH_REAUTH_REQUIRED", "请先在设置中授权连接学校 Outlook。");
    try {
      const tokens = await exchange({ grant_type: "refresh_token", refresh_token: record.refreshToken });
      await acceptTokens(tokens, record);
    } catch (error) {
      if (error.code === "GRAPH_REAUTH_REQUIRED") {
        access = null;
        await storeCredential({ needsLogin: true, connectionId: record.connectionId });
      }
      throw error;
    }
  }

  async function syncMail() {
    requireSetup();
    if (!access || access.until < Date.now() + 60_000) await refresh();
    try { return await priorityMail(fetchImpl, access.token); }
    catch (error) {
      if (error.code !== "GRAPH_ACCESS_EXPIRED") throw error;
      access = null;
      await refresh();
      return priorityMail(fetchImpl, access.token);
    }
  }

  return {
    async status() {
      let record;
      try { record = setupIssue ? null : await readCredential(); }
      catch (error) {
        if (error.code !== "GRAPH_CREDENTIAL_UNREADABLE") throw error;
        return { available: true, connected: false, connectionId: null, needsLogin: true, setupIssue: error.message };
      }
      return {
        available: !setupIssue, connected: Boolean(record), connectionId: record?.connectionId || null,
        needsLogin: Boolean(record?.needsLogin), setupIssue
      };
    },
    begin(res) {
      requireSetup();
      const state = randomBytes(32).toString("base64url");
      const binding = randomBytes(32).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      pending = { state, binding, verifier, until: Date.now() + 600_000 };
      res.setHeader("Set-Cookie", flowCookie + "=" + binding + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600");
      const url = new URL(authority + "authorize");
      url.search = new URLSearchParams({
        client_id: clientId, response_type: "code", response_mode: "query", scope, redirect_uri: redirectUri,
        state, code_challenge: digest(verifier), code_challenge_method: "S256", prompt: "select_account"
      }).toString();
      return url.href;
    },
    async complete(req, res, url) {
      requireSetup();
      const params = url.searchParams;
      const flow = pending;
      const cookies = String(req.headers.cookie || "").split(/;\s*/);
      if (!flow || flow.until <= Date.now() || flow.state !== params.get("state") || !cookies.includes(flowCookie + "=" + flow.binding)) {
        throw new ApiError(400, "GRAPH_FLOW_INVALID", "授权请求已过期或浏览器不匹配，请从此设备的设置重新发起。");
      }
      pending = null;
      res.setHeader("Set-Cookie", flowCookie + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
      if (params.has("error") || !params.get("code")) throw new ApiError(400, "GRAPH_AUTH_CANCELED", "Microsoft 授权未完成，请确认学校组织允许此应用。");
      return serial(async () => {
        const tokens = await exchange({ grant_type: "authorization_code", code: params.get("code"), redirect_uri: redirectUri, code_verifier: flow.verifier });
        await acceptTokens(tokens);
      });
    },
    sync() {
      if (!inflightSync) inflightSync = serial(syncMail).finally(() => { inflightSync = null; });
      return inflightSync;
    },
    disconnect() {
      pending = null;
      return serial(async () => { await rm(file, { force: true }); access = null; });
    }
  };
}
