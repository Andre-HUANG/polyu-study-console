import { request } from "node:http";
import { ApiError } from "./http.mjs";
import { browserViewMessages } from "./browser-visible.mjs";
import { MAX_MATERIAL_BYTES, materialBrowserMessages } from "./browser-canvas-material.mjs";

// A fixed Unix socket connects the workspace to its owner's isolated Chrome session.
export function readBrowser(socketPath, path) {
  if (!socketPath) throw new ApiError(404, "BROWSER_DISABLED", "此服务器尚未启用私人浏览器。");
  const courses = path === "/canvas/courses";
  const timeout = courses ? 155_000 : 20_000;
  const limit = (courses ? 12 : 1) * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const unavailable = () => new ApiError(503, "BROWSER_UNAVAILABLE", "服务器 Chrome 暂时未就绪，请稍后重试。");
    const req = request({ socketPath, path, method: "POST", signal: AbortSignal.timeout(timeout) }, (res) => {
      let size = 0;
      const chunks = [];
      res.on("error", () => reject(unavailable()));
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > limit) return req.destroy(new Error("response limit"));
        chunks.push(chunk);
      });
      res.on("end", () => {
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return reject(unavailable()); }
        if (res.statusCode === 200) {
          if (path === "/canvas/feed") {
            if (typeof data?.url !== "string") return reject(unavailable());
          } else {
            if (!Number.isFinite(Date.parse(data?.fetchedAt))) return reject(unavailable());
            const lists = courses ? ["courses", "assignments", "materials"] : ["mails"];
            if (lists.some((field) => !Array.isArray(data[field]))) return reject(unavailable());
          }
          return resolve(data);
        }
        if (res.statusCode === 409) {
          if (courses && data?.code === "CANVAS_BROWSER_LOGIN_REQUIRED") {
            return reject(new ApiError(409, data.code, "学校要求重新验证。请在服务器 Chrome 完成登录，工作台会自动重试。"));
          }
          if (courses && data?.code === "BROWSER_CANVAS_INCOMPLETE") {
            return reject(new ApiError(409, data.code, "暂时未能完整读取 Canvas 课程或作业页面，请稍后再试。"));
          }
          if (courses && data?.code === "BROWSER_BUSY") {
            return reject(new ApiError(409, data.code, "服务器 Chrome 正在同步，请稍后再试。"));
          }
          const message = Object.hasOwn(browserViewMessages, data?.code) ? browserViewMessages[data.code]
            : "请在服务器 Chrome 中打开相应的页面，再重试读取。";
          return reject(new ApiError(409, "BROWSER_VIEW_REQUIRED", message));
        }
        reject(unavailable());
      });
    });
    req.on("error", () => reject(unavailable()));
    req.end();
  });
}

export function readBrowserMaterial(socketPath, input) {
  if (!socketPath) throw new ApiError(404, "BROWSER_DISABLED", "此服务器尚未启用私人浏览器。");
  const body = Buffer.from(JSON.stringify(input || {}));
  const headers = { "content-type": "application/json", "content-length": body.length };
  const limit = MAX_MATERIAL_BYTES + 512 * 1024;
  return new Promise((resolve, reject) => {
    const unavailable = () => new ApiError(503, "BROWSER_UNAVAILABLE", "服务器 Chrome 暂时未就绪，请稍后重试。");
    const req = request({ socketPath, path: "/canvas/material", headers, method: "POST", signal: AbortSignal.timeout(55_000) }, (res) => {
      let size = 0;
      const chunks = [];
      res.on("error", () => reject(unavailable()));
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > limit) return req.destroy(new Error("material response limit"));
        chunks.push(chunk);
      });
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        const rawMeta = res.headers["x-material-meta"];
        if (res.statusCode === 200 && typeof rawMeta === "string") {
          try {
            const meta = JSON.parse(Buffer.from(rawMeta, "base64url").toString("utf8"));
            return resolve({ binary: buffer, meta });
          } catch {
            return reject(unavailable());
          }
        }
        let data;
        try { data = JSON.parse(buffer.toString("utf8")); }
        catch { return reject(unavailable()); }
        if (res.statusCode === 200) return resolve(data);
        if (res.statusCode === 409) {
          if (data?.code === "BROWSER_BUSY") {
            return reject(new ApiError(409, "BROWSER_BUSY", "服务器 Chrome 正在同步，请稍后重试。"));
          }
          if (Object.hasOwn(materialBrowserMessages, data?.code)) {
            return reject(new ApiError(409, data.code, materialBrowserMessages[data.code]));
          }
        }
        reject(unavailable());
      });
    });
    req.on("error", () => reject(unavailable()));
    req.end(body);
  });
}
