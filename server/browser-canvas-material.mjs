import https from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError } from "./http.mjs";

const loginChallenges = new WeakMap();
export const MAX_MATERIAL_BYTES = 35 * 1024 * 1024;
export const materialBrowserMessages = Object.freeze({
  CANVAS_BROWSER_LOGIN_REQUIRED: "学校要求重新验证。请在服务器 Chrome 完成登录，再重新打开资料。",
  MATERIAL_NOT_ACCESSIBLE: "Canvas 暂时未开放这份资料的访问权限，或需要先完成前置模块。",
  MATERIAL_UNSUPPORTED_ROUTE: "该资料链接格式暂不支持直接抓取。",
  MATERIAL_DOWNLOAD_FAILED: "暂时无法从 Canvas 下载该文件，请稍后重试。"
});

const materialFailure = code => {
  const safe = Object.hasOwn(materialBrowserMessages, code) ? code : "MATERIAL_DOWNLOAD_FAILED";
  return new ApiError(409, safe, materialBrowserMessages[safe]);
};

function signInPage(rawUrl, origin, authOrigin) {
  let u;
  try { u = new URL(rawUrl); } catch { return true; }
  if (u.protocol !== "https:") return true;
  if (u.origin === origin) return /^\/(login|saml2)(\/|$)/i.test(u.pathname);
  if (authOrigin && u.origin === new URL(authOrigin).origin) return true;
  return /login\.microsoftonline\.com|duosecurity\.com|shibboleth|adfs|connect\.polyu\.edu\.hk|idp\./i.test(u.hostname);
}

// Executed inside the authenticated Canvas tab's isolated realm.
async function resolveInCanvas({ campusOrigin, courseId, kind, itemId, fileId, pageSlug }) {
  async function apiGet(path) {
    try {
      const res = await fetch(path, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15_000)
      });
      if (!res.ok) return { _status: res.status };
      const text = (await res.text()).trimStart().replace(/^while\(1\);/, "");
      return JSON.parse(text);
    } catch {
      return { _status: 0 };
    }
  }

  let resolvedFileId = fileId || "";
  let resolvedPageSlug = pageSlug || "";
  let fallbackTitle = "";

  if (kind === "module_item" && itemId) {
    const item = await apiGet(`/api/v1/courses/${courseId}/module_items/${itemId}`);
    if (item && !item._status) {
      fallbackTitle = item.title || "";
      if (item.type === "File" && item.content_id) {
        resolvedFileId = String(item.content_id);
      } else if (item.type === "Page" && item.page_url) {
        resolvedPageSlug = String(item.page_url);
      } else if (item.type === "ExternalUrl" || item.type === "ExternalTool") {
        return {
          kind: "external",
          title: fallbackTitle,
          externalUrl: item.external_url || item.html_url || ""
        };
      }
    }
  }

  if (resolvedFileId) {
    const fileInfo = await apiGet(`/api/v1/courses/${courseId}/files/${resolvedFileId}`);
    const altInfo = fileInfo?._status ? await apiGet(`/api/v1/files/${resolvedFileId}`) : fileInfo;
    if (altInfo && !altInfo._status && altInfo.url) {
      const downloadUrl = new URL(altInfo.url, campusOrigin).href;
      return {
        kind: "file",
        fileId: resolvedFileId,
        filename: altInfo.display_name || altInfo.filename || fallbackTitle || `file-${resolvedFileId}`,
        mime: altInfo["content-type"] || altInfo.mime_class || "application/octet-stream",
        size: Number(altInfo.size) || 0,
        downloadUrl
      };
    }
    return {
      kind: "file",
      fileId: resolvedFileId,
      filename: fallbackTitle || `file-${resolvedFileId}`,
      mime: "application/octet-stream",
      size: 0,
      downloadUrl: `${campusOrigin}/courses/${courseId}/files/${resolvedFileId}/download?download_frd=1`
    };
  }

  if (resolvedPageSlug) {
    const pageInfo = await apiGet(`/api/v1/courses/${courseId}/pages/${encodeURIComponent(resolvedPageSlug)}`);
    if (pageInfo && !pageInfo._status && typeof pageInfo.body === "string") {
      return {
        kind: "html",
        title: pageInfo.title || fallbackTitle,
        html: pageInfo.body.slice(0, 3 * 1024 * 1024)
      };
    }
  }

  return { kind: "dom_fallback" };
}

function inspectRenderedDom(campusOrigin) {
  const main = document.querySelector("#content, main, [role=main]") || document.body;
  const dlLink = [...main.querySelectorAll('a[href*="/files/"]')].find(a => {
    try {
      const u = new URL(a.href, campusOrigin);
      return u.origin === campusOrigin && /\/files\/\d+\/download\b/.test(u.pathname + u.search);
    } catch { return false; }
  });
  if (dlLink) {
    const u = new URL(dlLink.href, campusOrigin);
    u.searchParams.set("download_frd", "1");
    return {
      kind: "file",
      filename: (dlLink.getAttribute("download") || dlLink.innerText || "").trim() || document.title,
      mime: "application/octet-stream",
      size: 0,
      downloadUrl: u.href
    };
  }
  const wiki = main.querySelector("#wiki_page_show .show-content, .show-content.user_content, .user_content");
  if (wiki && wiki.innerText.trim()) {
    const heading = main.querySelector("h1.page-title, h1");
    return {
      kind: "html",
      title: (heading?.innerText || document.title || "").trim(),
      html: wiki.innerHTML.slice(0, 3 * 1024 * 1024)
    };
  }
  const extLink = main.querySelector('a.external[href^="https://"], #tool_form + iframe[src^="https://"], iframe#tool_content[src^="https://"]');
  if (extLink) {
    const target = extLink.getAttribute("href") || extLink.getAttribute("src") || "";
    if (target.startsWith("https://")) return { kind: "external", title: document.title, externalUrl: target };
  }
  return { kind: "unavailable" };
}

function downloadWithRedirects(initialUrl, campusOrigin, cookieHeader, maxBytes = MAX_MATERIAL_BYTES) {
  return new Promise((resolve, reject) => {
    function step(targetUrl, redirectsLeft) {
      let parsed;
      try { parsed = new URL(targetUrl); } catch { return reject(materialFailure("MATERIAL_DOWNLOAD_FAILED")); }
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        return reject(materialFailure("MATERIAL_DOWNLOAD_FAILED"));
      }
      const headers = {
        "user-agent": "Mozilla/5.0 PolyFlow/1.0",
        accept: "*/*"
      };
      if (parsed.origin === campusOrigin && cookieHeader) {
        headers.cookie = cookieHeader;
      }
      const req = https.get(parsed, { headers, timeout: 30_000 }, res => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(materialFailure("MATERIAL_DOWNLOAD_FAILED"));
          const nextUrl = new URL(res.headers.location, parsed).href;
          if (signInPage(nextUrl, campusOrigin, "")) return reject(materialFailure("CANVAS_BROWSER_LOGIN_REQUIRED"));
          return step(nextUrl, redirectsLeft - 1);
        }
        if (status === 401 || status === 403) {
          res.resume();
          return reject(materialFailure("MATERIAL_NOT_ACCESSIBLE"));
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return reject(materialFailure("MATERIAL_DOWNLOAD_FAILED"));
        }
        const declaredLength = Number(res.headers["content-length"] || 0);
        if (declaredLength > maxBytes) {
          res.destroy();
          return resolve({ tooLarge: true, size: declaredLength });
        }
        const contentType = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
        const disposition = String(res.headers["content-disposition"] || "");
        const chunks = [];
        let total = 0;
        res.on("data", chunk => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            resolve({ tooLarge: true, size: total });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          // Guard against an HTML login page masquerading as a 200 download.
          if (contentType === "text/html" && buffer.slice(0, 512).toString("utf8").includes("<form") &&
              /login|saml|password/i.test(buffer.slice(0, 2048).toString("utf8"))) {
            return reject(materialFailure("CANVAS_BROWSER_LOGIN_REQUIRED"));
          }
          let dispName = "";
          const utf8Match = /filename\*=UTF-8''([^;\r\n]+)/i.exec(disposition);
          const plainMatch = /filename="?([^";\r\n]+)"?/i.exec(disposition);
          if (utf8Match) {
            try { dispName = decodeURIComponent(utf8Match[1]); } catch {}
          } else if (plainMatch) {
            dispName = plainMatch[1];
          }
          resolve({ tooLarge: false, buffer, contentType, filename: dispName, size: buffer.length });
        });
        res.on("error", () => reject(materialFailure("MATERIAL_DOWNLOAD_FAILED")));
      });
      req.on("timeout", () => { req.destroy(); reject(materialFailure("MATERIAL_DOWNLOAD_FAILED")); });
      req.on("error", () => reject(materialFailure("MATERIAL_DOWNLOAD_FAILED")));
    }
    step(initialUrl, 5);
  });
}

export async function fetchCanvasMaterial(browser, canvasOrigin, input, authOrigin = process.env.CANVAS_AUTH_ORIGIN || "") {
  const origin = new URL(canvasOrigin).origin;
  if (!input?.url || typeof input.url !== "string" || !URL.canParse(input.url)) {
    throw materialFailure("MATERIAL_UNSUPPORTED_ROUTE");
  }
  const target = new URL(input.url);
  if (target.origin !== origin || target.protocol !== "https:" || target.username || target.password) {
    throw materialFailure("MATERIAL_UNSUPPORTED_ROUTE");
  }
  const match = /^\/courses\/([1-9]\d{0,19})\/(modules\/items\/([1-9]\d{0,19})|files\/([1-9]\d{0,19})(?:\/download)?|pages\/([^/?#]+)|external_tools\/([1-9]\d{0,19}))\/?$/.exec(target.pathname);
  if (!match) throw materialFailure("MATERIAL_UNSUPPORTED_ROUTE");

  const courseId = match[1];
  const itemId = match[3] || "";
  const fileId = match[4] || "";
  const pageSlug = match[5] ? decodeURIComponent(match[5]) : "";
  const kind = itemId ? "module_item" : fileId ? "file" : pageSlug ? "page" : "external_tool";

  if (kind === "external_tool") {
    return { kind: "external", externalUrl: target.href, title: "" };
  }

  // Reuse an already-authenticated Canvas tab when possible (~50ms API resolution without opening a tab).
  const openPages = await browser.pages();
  const warmTab = openPages.find(p => {
    try {
      const u = new URL(p.url());
      return u.origin === origin && !signInPage(u.href, origin, authOrigin);
    } catch { return false; }
  });

  if (warmTab) {
    try {
      const quick = await warmTab.mainFrame().isolatedRealm().evaluate(resolveInCanvas, {
        campusOrigin: origin, courseId, kind, itemId, fileId, pageSlug
      });
      if (quick && quick.kind !== "dom_fallback" && quick.kind !== "unavailable") {
        if (quick.kind === "external" || quick.kind === "html") return quick;
        if (quick.size > MAX_MATERIAL_BYTES) {
          return { kind: "too_large", filename: quick.filename, size: quick.size, externalUrl: target.href };
        }
        const cookies = await warmTab.cookies(origin);
        const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join("; ");
        const downloaded = await downloadWithRedirects(quick.downloadUrl, origin, cookieHeader, MAX_MATERIAL_BYTES);
        if (downloaded.tooLarge) {
          return { kind: "too_large", filename: quick.filename, size: downloaded.size, externalUrl: target.href };
        }
        return {
          binary: downloaded.buffer,
          meta: {
            kind: "file",
            filename: downloaded.filename || quick.filename || "material",
            mime: downloaded.contentType || quick.mime || "application/octet-stream",
            size: downloaded.buffer.length
          }
        };
      }
    } catch {
      // Fall through to an isolated background tab if the open tab navigated mid-flight.
    }
  }

  const page = await browser.defaultBrowserContext().newPage({ background: true });
  let keepLogin = false;
  async function waitIfSigningIn(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && signInPage(page.url(), origin, authOrigin)) {
      const remain = Math.max(200, deadline - Date.now());
      let timedOut = false;
      await page.waitForFunction(
        campus => location.origin === campus && !/^\/(login|saml2)(\/|$)/i.test(location.pathname),
        { timeout: remain, polling: 160 },
        origin
      ).then(h => h.dispose()).catch(err => {
        if (err?.name === "TimeoutError") timedOut = true;
      });
      if (timedOut || !signInPage(page.url(), origin, authOrigin)) break;
      await delay(150);
    }
    if (signInPage(page.url(), origin, authOrigin)) {
      throw materialFailure("CANVAS_BROWSER_LOGIN_REQUIRED");
    }
  }
  try {
    await page.goto(`${origin}/courses/${courseId}`, { waitUntil: "domcontentloaded", timeout: 16_000 });
    if (signInPage(page.url(), origin, authOrigin)) {
      await waitIfSigningIn(9000);
    }

    let resolved = await page.mainFrame().isolatedRealm().evaluate(resolveInCanvas, {
      campusOrigin: origin, courseId, kind, itemId, fileId, pageSlug
    });

    if (!resolved || resolved.kind === "dom_fallback") {
      await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 16_000 });
      if (signInPage(page.url(), origin, authOrigin)) {
        await waitIfSigningIn(6000);
      }
      if (new URL(page.url()).origin !== origin) {
        return { kind: "external", externalUrl: page.url(), title: "" };
      }
      resolved = await page.mainFrame().isolatedRealm().evaluate(inspectRenderedDom, origin);
    }

    if (!resolved || resolved.kind === "unavailable") {
      throw materialFailure("MATERIAL_NOT_ACCESSIBLE");
    }
    if (resolved.kind === "external" || resolved.kind === "html") {
      return resolved;
    }
    if (resolved.size > MAX_MATERIAL_BYTES) {
      return { kind: "too_large", filename: resolved.filename, size: resolved.size, externalUrl: target.href };
    }

    const cookies = await page.cookies(origin);
    const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join("; ");
    const downloaded = await downloadWithRedirects(resolved.downloadUrl, origin, cookieHeader, MAX_MATERIAL_BYTES);
    if (downloaded.tooLarge) {
      return { kind: "too_large", filename: resolved.filename, size: downloaded.size, externalUrl: target.href };
    }
    return {
      binary: downloaded.buffer,
      meta: {
        kind: "file",
        filename: downloaded.filename || resolved.filename || "material",
        mime: downloaded.contentType || resolved.mime || "application/octet-stream",
        size: downloaded.buffer.length
      }
    };
  } catch (error) {
    if (error?.code === "CANVAS_BROWSER_LOGIN_REQUIRED" || signInPage(page.url(), origin, authOrigin)) {
      const prior = loginChallenges.get(browser);
      const existing = (await browser.pages().catch(() => [])).some(other =>
        other !== page && signInPage(other.url(), origin, authOrigin) &&
        (other === prior || (authOrigin && URL.canParse(other.url()) && new URL(other.url()).origin === authOrigin))
      );
      if (!existing) {
        loginChallenges.set(browser, page);
        keepLogin = true;
      }
    }
    throw error;
  } finally {
    if (!keepLogin) await page.close().catch(() => {});
  }
}
