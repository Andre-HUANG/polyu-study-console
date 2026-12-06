import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decryptCredential, encryptCredential } from "./credential-crypto.mjs";
import { ApiError, readJson, sendJson } from "./http.mjs";
import { writePrivateJson } from "./private-json.mjs";

const samlScript = fileURLToPath(new URL("../bridge/canvas_saml_login.py", import.meta.url));

export function maskSchoolUsername(username) {
  const clean = String(username || "").trim();
  if (!clean) return "";
  const atIndex = clean.indexOf("@");
  const core = atIndex > 0 ? clean.slice(0, atIndex) : clean;
  const suffix = atIndex > 0 ? clean.slice(atIndex) : "";
  if (core.length <= 2) return core[0] + "***" + suffix;
  if (core.length <= 5) return core.slice(0, 2) + "***" + suffix;
  return core.slice(0, 3) + "****" + core.slice(-2) + suffix;
}

function runPythonSaml(mode, payload, envExtra = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      process.env.PYTHON_BIN || "python3",
      ["-I", "-B", samlScript, mode],
      {
        timeout: 42_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, ...envExtra }
      },
      (err, stdout) => {
        if (err && !stdout) {
          rejectPromise(new ApiError(502, "SCHOOL_PYTHON_TIMEOUT", "Python 登录或课件拉取超时，请稍后重试。"));
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout));
        } catch {
          rejectPromise(new ApiError(502, "SCHOOL_PYTHON_ERROR", "Python 登录模块返回格式异常。"));
        }
      }
    );
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(JSON.stringify(payload), "utf8"));
  });
}

export function createSchoolLogin({ directory, canvasBaseUrl, getKey, envExtra = {} }) {
  const storePath = resolve(directory, "school-login.json");
  const cookieJarPath = resolve(directory, "school-cookies.json");
  const scratchDir = resolve(directory, "material-cache");
  const attemptTimestamps = [];

  function checkOrigin() {
    let u;
    try { u = new URL(canvasBaseUrl); } catch {
      throw new ApiError(400, "INVALID_CANVAS_ORIGIN", "服务器尚未配置有效的学校 Canvas 地址。");
    }
    const allowLoopback = (envExtra.POLYFLOW_ALLOW_LOOPBACK_IDP || process.env.POLYFLOW_ALLOW_LOOPBACK_IDP) === "1" &&
      u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname);
    if (u.protocol !== "https:" && !allowLoopback) {
      throw new ApiError(400, "INVALID_CANVAS_ORIGIN", "学校 Canvas 地址必须使用 HTTPS。");
    }
    return u.origin;
  }

  async function readStoredRecord() {
    try {
      return JSON.parse(await readFile(storePath, "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async function hasCredentials() {
    try {
      const st = await stat(storePath);
      return st.isFile();
    } catch {
      return false;
    }
  }

  async function readStatus() {
    const record = await readStoredRecord();
    if (!record?.envelope) {
      return {
        configured: false,
        maskedUsername: "",
        accountName: "",
        verifiedAt: "",
        updatedAt: ""
      };
    }
    return {
      configured: true,
      maskedUsername: record.maskedUsername || "",
      accountName: record.accountName || "",
      verifiedAt: record.verifiedAt || "",
      updatedAt: record.updatedAt || ""
    };
  }

  async function loadDecrypted() {
    const record = await readStoredRecord();
    if (!record?.envelope) return null;
    const key = await getKey();
    return { record, creds: decryptCredential(record.envelope, key) };
  }

  async function saveAndVerify(rawUsername, rawPassword) {
    const now = Date.now();
    while (attemptTimestamps.length && attemptTimestamps[0] <= now - 60_000) attemptTimestamps.shift();
    if (attemptTimestamps.length >= 10) {
      throw new ApiError(429, "SCHOOL_LOGIN_RATE_LIMIT", "登录验证尝试过于频繁，请一分钟后再试。");
    }
    attemptTimestamps.push(now);

    let username = String(rawUsername || "").trim();
    let password = String(rawPassword || "");

    if (!password) {
      const existing = await loadDecrypted().catch(() => null);
      if (existing?.creds?.password && (!username || username === existing.creds.username)) {
        username = existing.creds.username;
        password = existing.creds.password;
      }
    }

    if (!username || username.length > 120 || /[\r\n\x00-\x1f]/.test(username)) {
      throw new ApiError(400, "INVALID_SCHOOL_USERNAME", "请输入有效的学校账号（NetID / 学号）。");
    }
    if (!password || password.length > 256) {
      throw new ApiError(400, "INVALID_SCHOOL_PASSWORD", "请输入学校登录密码。");
    }

    const canvasOrigin = checkOrigin();
    await mkdir(directory, { recursive: true, mode: 0o700 });

    const verifyRes = await runPythonSaml("verify", {
      canvasOrigin,
      username,
      password,
      cookieJarPath
    }, envExtra);

    if (!verifyRes?.ok) {
      const status = verifyRes?.code === "INVALID_SCHOOL_CREDENTIALS" ? 400 : 409;
      throw new ApiError(status, verifyRes?.code || "SCHOOL_LOGIN_FAILED", verifyRes?.message || "学校账号登录验证未通过。");
    }

    const key = await getKey();
    const timestamp = new Date().toISOString();
    const stored = {
      updatedAt: timestamp,
      verifiedAt: timestamp,
      maskedUsername: maskSchoolUsername(username),
      accountName: String(verifyRes.accountName || "").slice(0, 120),
      envelope: encryptCredential({ username, password }, key)
    };
    await writePrivateJson(storePath, stored);

    return {
      ok: true,
      configured: true,
      maskedUsername: stored.maskedUsername,
      accountName: stored.accountName,
      courseCount: Number(verifyRes.courseCount) || 0,
      verifiedAt: stored.verifiedAt,
      updatedAt: stored.updatedAt
    };
  }

  async function clearCredentials() {
    await rm(storePath, { force: true }).catch(() => {});
    await rm(cookieJarPath, { force: true }).catch(() => {});
    return {
      ok: true,
      configured: false,
      maskedUsername: "",
      accountName: "",
      verifiedAt: "",
      updatedAt: ""
    };
  }

  async function fetchMaterial(sourceUrl, maxBytes) {
    const loaded = await loadDecrypted();
    if (!loaded?.creds?.username || !loaded?.creds?.password) {
      throw new ApiError(409, "SCHOOL_LOGIN_UNCONFIGURED", "尚未配置学校账号，请先填写学号与密码。");
    }
    const canvasOrigin = checkOrigin();
    await mkdir(scratchDir, { recursive: true, mode: 0o700 });
    const tempOut = join(scratchDir, `saml-${randomUUID()}.tmp`);

    try {
      const res = await runPythonSaml("material", {
        canvasOrigin,
        url: sourceUrl,
        username: loaded.creds.username,
        password: loaded.creds.password,
        cookieJarPath,
        outPath: tempOut,
        maxBytes
      }, envExtra);

      if (!res?.ok) {
        throw new ApiError(409, res?.code || "MATERIAL_DOWNLOAD_FAILED", res?.message || "无法通过 Python 拉取该课件。");
      }

      if (res.reauthenticated) {
        const refreshedRecord = {
          ...loaded.record,
          verifiedAt: new Date().toISOString()
        };
        writePrivateJson(storePath, refreshedRecord).catch(() => {});
      }

      if (res.kind === "external" || res.kind === "html" || res.kind === "too_large") {
        return res;
      }

      const binary = await readFile(tempOut);
      return {
        binary,
        meta: {
          kind: "file",
          filename: res.filename || "material",
          mime: res.mime || "application/octet-stream",
          size: binary.length
        }
      };
    } finally {
      await rm(tempOut, { force: true }).catch(() => {});
    }
  }

  async function fetchGrades() {
    const loaded = await loadDecrypted();
    if (!loaded?.creds?.username || !loaded?.creds?.password) {
      throw new ApiError(409, "SCHOOL_LOGIN_UNCONFIGURED", "请先在「连接与设置」填写学校账号与密码，即可由 Python 自动同步各科真实出分。");
    }
    const canvasOrigin = checkOrigin();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const res = await runPythonSaml("grades", {
      canvasOrigin,
      username: loaded.creds.username,
      password: loaded.creds.password,
      cookieJarPath
    }, envExtra);

    if (!res?.ok) {
      throw new ApiError(409, res?.code || "GRADES_FETCH_FAILED", res?.message || "无法通过 Python 同步 Canvas 成绩。");
    }
    if (res.reauthenticated) {
      writePrivateJson(storePath, { ...loaded.record, verifiedAt: new Date().toISOString() }).catch(() => {});
    }
    return {
      courses: Array.isArray(res.courses) ? res.courses : [],
      gradedItemsCount: Number(res.gradedItemsCount) || 0
    };
  }

  async function syncCanvas() {
    const loaded = await loadDecrypted();
    if (!loaded?.creds?.username || !loaded?.creds?.password) {
      throw new ApiError(409, "SCHOOL_LOGIN_UNCONFIGURED", "请先在「连接与设置」填写学校账号与密码。");
    }
    const canvasOrigin = checkOrigin();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const res = await runPythonSaml("sync", {
      canvasOrigin,
      username: loaded.creds.username,
      password: loaded.creds.password,
      cookieJarPath
    }, envExtra);

    if (!res?.ok) {
      throw new ApiError(409, res?.code || "CANVAS_SYNC_FAILED", res?.message || "无法通过 Python 同步课程与作业。");
    }
    if (res.reauthenticated) {
      writePrivateJson(storePath, { ...loaded.record, verifiedAt: new Date().toISOString() }).catch(() => {});
    }
    const { ok: _ok, reauthenticated: _re, ...snapshot } = res;
    return snapshot;
  }

  async function handle(req, res, path) {
    if (path !== "/api/school-login") return false;
    if (req.method === "GET") {
      sendJson(res, 200, await readStatus());
      return true;
    }
    if (req.method === "POST") {
      const body = await readJson(req, 16 * 1024);
      sendJson(res, 200, await saveAndVerify(body?.username, body?.password));
      return true;
    }
    if (req.method === "DELETE") {
      sendJson(res, 200, await clearCredentials());
      return true;
    }
    throw new ApiError(405, "METHOD_NOT_ALLOWED", "不支持的请求方法。");
  }

  return {
    handle,
    readStatus,
    hasCredentials,
    saveAndVerify,
    clearCredentials,
    fetchMaterial,
    fetchGrades,
    syncCanvas
  };
}
