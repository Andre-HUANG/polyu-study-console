import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ApiError, readJson, sendJson } from "./http.mjs";
import { serializeWrite, writePrivateJson } from "./private-json.mjs";

const derive = promisify(scrypt);
const cookieName = "__Secure-polyflow-owner";
const month = 30 * 24 * 60 * 60;
const cookieFlags = "; Path=/; HttpOnly; Secure; SameSite=Lax";
const digest = text => createHash("sha256").update(text).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));
const signed = (secret, text) => createHmac("sha256", Buffer.from(secret, "hex")).update(text).digest("base64url");
const cleanName = value => typeof value === "string" ? value.trim() : "";
function validName(name) {
  const length = [...name].length;
  return length >= 2 && length <= 40 && !/[:\p{Cc}]/u.test(name);
}

function currentToken(req) {
  return (req.headers.cookie || "").split(/;\s*/).find(pair => pair.startsWith(cookieName + "="))?.slice(cookieName.length + 1) || "";
}

function validToken(token, record) {
  if (!record.sessionSecret) return false;
  const parts = /^([0-9a-f]{48})\.(\d{1,13})\.([01])\.([a-zA-Z0-9_-]{43})$/.exec(token);
  if (!parts || Number(parts[2]) <= Date.now()) return false;
  return equal(parts[4], signed(record.sessionSecret, [parts[1], parts[2], parts[3]].join("."))) &&
    record.sessions?.[parts[1]] === Number(parts[2]);
}

function newSession(record, remember) {
  const now = Date.now();
  record.sessionSecret ||= randomBytes(32).toString("hex");
  // Expire sessions independently, including after a restart or explicit sign-out.
  record.sessions = Object.fromEntries(Object.entries(record.sessions || {}).filter(([, expires]) => expires > now).slice(-63));
  const id = randomBytes(24).toString("hex");
  const expires = now + month * 1000;
  record.sessions[id] = expires;
  const payload = id + "." + expires + "." + (remember ? "1" : "0");
  return cookieName + "=" + payload + "." + signed(record.sessionSecret, payload) + cookieFlags + (remember ? "; Max-Age=" + month : "");
}

function throttle() {
  const attempts = [];
  return function reserve(res) {
    const now = Date.now();
    while (attempts.length && attempts[0].expires <= now) attempts.shift();
    if (attempts.length >= 12) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((attempts[0].expires - now) / 1000))));
      throw new ApiError(429, "AUTH_RATE_LIMIT", "尝试次数过多，请稍后再试。");
    }
    const pending = { expires: now + 60_000 };
    attempts.push(pending);
    return () => {
      const index = attempts.indexOf(pending);
      if (index >= 0) attempts.splice(index, 1);
    };
  };
}

export function createOwnerAuth({ directory, username = process.env.POLYFLOW_OWNER_USERNAME || "polyflow", password, syncKey }) {
  const file = join(directory, "owner-auth.json");
  const envName = cleanName(username);
  if (!validName(envName)) throw new Error("POLYFLOW_OWNER_USERNAME 需要 2–40 个字符且不能包含冒号或控制字符。");
  const signinLimit = throttle();
  let basicCache;
  // The bootstrap password continues to come from the environment until the first
  // customization. All persistent session signing keys are independently random.
  async function read() {
    let text;
    try { text = await readFile(file, "utf8"); }
    catch (error) {
      if (error.code === "ENOENT") return { sessions: {} };
      throw error;
    }
    let record;
    try { record = JSON.parse(text); } catch { /* Never log raw credential data. */ }
    if (!record || !/^[0-9a-f]{64}$/.test(record.sessionSecret) || !record.sessions ||
        Array.isArray(record.sessions) || typeof record.sessions !== "object") throw new Error("Invalid owner session record");
    if (["username", "salt", "hash"].some(key => Object.hasOwn(record, key)) &&
        (typeof record.username !== "string" || !validName(record.username) ||
        !/^[0-9a-f]{32}$/.test(record.salt) || !/^[0-9a-f]{128}$/.test(record.hash))) throw new Error("Invalid owner credential record");
    return record;
  }
  function name(record) { return record.username ?? envName; }
  async function verify(record, supplied) {
    if (typeof supplied !== "string" || Buffer.byteLength(supplied) > Math.max(2048, Buffer.byteLength(password))) return false;
    if (!record.hash) return equal(supplied, password);
    const hash = await derive(supplied, Buffer.from(record.salt, "hex"), 64);
    return timingSafeEqual(hash, Buffer.from(record.hash, "hex"));
  }
  async function authorized(req, res, snapshot) {
    const authorization = req.headers.authorization || "";
    const match = /^Basic[ ]([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
    const token = currentToken(req);
    if (!token && !match) return false;
    const record = snapshot || await read();
    if (validToken(token, record)) return true;
    if (!match) return false;
    const fingerprint = digest(authorization);
    if (basicCache?.hash === (record.hash || "") && basicCache?.username === name(record) && timingSafeEqual(basicCache.fingerprint, fingerprint)) return true;
    const raw = Buffer.from(match[1], "base64").toString("utf8");
    const sep = raw.indexOf(":");
    const success = signinLimit(res);
    if (sep < 0 || !equal(name(record), raw.slice(0, sep)) || !(await verify(record, raw.slice(sep + 1)))) return false;
    success();
    basicCache = { fingerprint, hash: record.hash || "", username: name(record) };
    return true;
  }

  async function login(req, res) {
    const input = await readJson(req, 8192);
    const success = signinLimit(res);
    const cookie = await serializeWrite(file, async () => {
      const record = await read();
      if (!equal(cleanName(input?.username), name(record)) || !(await verify(record, input?.password))) {
        throw new ApiError(401, "INVALID_LOGIN", "账号或密码有误。");
      }
      const cookie = newSession(record, input.remember !== false);
      await writePrivateJson(file, record);
      return cookie;
    });
    success();
    res.setHeader("Set-Cookie", cookie);
    sendJson(res, 200, { ok: true });
  }
  async function change(req, res) {
    const input = await readJson(req, 8192);
    const username = cleanName(input?.username);
    const newPassword = input?.newPassword ?? "";
    if (!validName(username)) throw new ApiError(400, "INVALID_USERNAME", "账号名须为 2–40 个字符，不能含冒号或控制字符。");
    if (typeof newPassword !== "string" || (newPassword && ([...newPassword].length < 8 || [...newPassword].length > 128 || (syncKey && equal(newPassword, syncKey))))) {
      throw new ApiError(400, "INVALID_PASSWORD", "新密码须为 8–128 个字符，且须与设备同步密钥不同。");
    }
    const success = signinLimit(res);
    const cookie = await serializeWrite(file, async () => {
      const old = await read();
      if (!await authorized(req, res, old)) throw new ApiError(401, "LOGIN_REQUIRED", "请使用个人工作台账号登录。");
      if (!await verify(old, input.currentPassword)) throw new ApiError(403, "INCORRECT_PASSWORD", "当前密码有误。");
      const salt = randomBytes(16);
      const hash = await derive(newPassword || input.currentPassword, salt, 64);
      const record = { username, salt: salt.toString("hex"), hash: hash.toString("hex"),
        sessionSecret: randomBytes(32).toString("hex"), updatedAt: new Date().toISOString(), sessions: {} };
      const oldToken = currentToken(req);
      const remember = validToken(oldToken, old) ? oldToken.split(".")[2] === "1" : true;
      const cookie = newSession(record, remember);
      await writePrivateJson(file, record);
      return cookie;
    });
    success();
    basicCache = undefined;
    res.setHeader("Set-Cookie", cookie);
    sendJson(res, 200, { ok: true, ownerUsername: username });
  }
  async function logout(req, res) {
    const token = currentToken(req);
    if (token) await serializeWrite(file, async () => {
      const record = await read();
      if (!validToken(token, record)) return;
      delete record.sessions[token.split(".")[0]];
      await writePrivateJson(file, record);
    });
    res.setHeader("Set-Cookie", cookieName + "=" + cookieFlags + "; Max-Age=0");
    // Also clear credentials held in the browser's HTTP authentication cache.
    res.setHeader("Clear-Site-Data", '"cookies"');
    sendJson(res, 200, { ok: true });
  }
  return { authorized, login, change, logout, username: async () => name(await read()) };
}

const loginFile = new URL("./owner-login.html", import.meta.url);
const loginAssets = {
  "/login/campus.webp": { file: new URL("../web/assets/campus-hero.webp", import.meta.url), type: "image/webp" },
  "/login/polyu-favicon.ico": { file: new URL("../web/assets/polyu-favicon.ico", import.meta.url), type: "image/x-icon" }
};
export async function serveOwnerLogin(res, path = "/login") {
  const asset = loginAssets[path];
  if (asset) {
    const body = await readFile(asset.file);
    res.writeHead(200, { "Content-Type": asset.type, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
    res.end(body);
    return;
  }
  const nonce = randomBytes(18).toString("base64");
  const body = (await readFile(loginFile, "utf8")).replaceAll("__NONCE__", nonce);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` });
  res.end(body);
}
