import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { chmod, chown, link, lstat, mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer-core";
import { ApiError, readJson } from "../../server/http.mjs";
import { readCanvasFeed, readFlaggedMail } from "../../server/browser-visible.mjs";
// Resolve the deployed reader for each sync. Updating a school-page parser should
// not require restarting the browser while its owner is signed in.
const canvasReaderPath = resolve(dirname(process.argv[1]), "../../server/browser-canvas.mjs");
const canvasMaterialPath = resolve(dirname(process.argv[1]), "../../server/browser-canvas-material.mjs");

const socketPath = process.env.POLYFLOW_BROWSER_SOCKET || "/run/polyflow-browser/control.sock";
const outlook = "https://outlook.office.com/mail/";
let chrome = null;
let launching = null;
let retry = null;
let stopping = false;
let reading = false;

function json(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(body));
}

function createControl(canvasOrigin) {
  return http.createServer({ requestTimeout: 45000, headersTimeout: 5000 }, async (req, res) => {
    const canvasMaterial = req.method === "POST" && req.url === "/canvas/material";
    if (req.headers["transfer-encoding"] || (!canvasMaterial && Number(req.headers["content-length"] || 0) !== 0)) {
      return json(res, 400, { code: "BROWSER_BODY", message: "浏览器同步请求不接受附加内容。" });
    }
    if (req.method === "GET" && req.url === "/status") {
      return json(res, 200, { ready: Boolean(chrome?.connected && !stopping) });
    }
    if (req.method !== "POST" || (!canvasMaterial && !["/canvas/feed", "/canvas/courses", "/outlook/flagged"].includes(req.url))) {
      return json(res, 404, { code: "BROWSER_ROUTE", message: "没有这个浏览器接口。" });
    }
    const browser = chrome;
    if (!browser?.connected || stopping) {
      return json(res, 503, { code: "BROWSER_NOT_READY", message: "私人浏览器正在启动，请稍后重试。" });
    }
    if (reading) {
      return json(res, 409, { code: "BROWSER_BUSY", message: "私人浏览器正在读取页面，请稍后重试。" });
    }
    reading = true;
    try {
      let result;
      if (req.url === "/canvas/courses") {
        const { readCanvasCourses } = await import(pathToFileURL(await realpath(canvasReaderPath)).href);
        result = await readCanvasCourses(browser, canvasOrigin);
      }
      else if (canvasMaterial) {
        const input = await readJson(req, 64 * 1024);
        const { fetchCanvasMaterial } = await import(pathToFileURL(await realpath(canvasMaterialPath)).href);
        const fetched = await fetchCanvasMaterial(browser, canvasOrigin, input);
        if (fetched?.binary) {
          if (!res.destroyed) {
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "X-Material-Meta": Buffer.from(JSON.stringify(fetched.meta)).toString("base64url"),
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff"
            });
            res.end(fetched.binary);
          }
          return;
        }
        result = fetched;
      }
      else if (req.url === "/canvas/feed") result = { url: await readCanvasFeed(browser, canvasOrigin) };
      else result = await readFlaggedMail(browser);
      json(res, 200, result);
    } catch (error) {
      // The reader's application errors contain fixed local text. Browser/DevTools
      // exceptions can contain private URLs, DOM snippets or account details.
      if (req.url === "/canvas/courses" && ["CANVAS_BROWSER_LOGIN_REQUIRED", "BROWSER_CANVAS_INCOMPLETE"].includes(error?.code)) {
        json(res, 409, { code: error.code });
      } else if (canvasMaterial && error?.status === 409 && /^(?:CANVAS_|MATERIAL_)[A-Z_]+$/.test(error.code)) {
        json(res, 409, { code: error.code });
      } else if (error instanceof ApiError && error.status === 409) {
        json(res, 409, { code: error.code, message: error.message });
      } else {
        json(res, 502, { code: "BROWSER_READ_FAILED", message: "暂时无法读取浏览器页面，请重新打开页面后再试。" });
      }
    } finally {
      reading = false;
    }
  });
}

// A manually stopped previous process can leave its Unix socket behind. Never
// replace a live listener or a file owned by a different user.
async function cleanStaleSocket() {
  let stat;
  try { stat = await lstat(socketPath); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!stat.isSocket() || stat.uid !== process.getuid()) throw new Error("socket");
  const probe = net.createConnection(socketPath);
  try {
    await once(probe, "connect");
    throw new Error("active");
  } catch (error) {
    if (error.code !== "ECONNREFUSED") throw error;
    await unlink(socketPath);
  } finally {
    probe.destroy();
  }
}

async function seedChromePreferences(profile) {
  const directory = join(profile, "Default");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, "Preferences");
  try { await lstat(target); return; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const prefs = {
    credentials_enable_service: false,
    credentials_enable_autosignin: false,
    profile: { password_manager_enabled: false },
    autofill: { profile_enabled: false, credit_card_enabled: false }
  };
  // Install once, without replacing any preferences Chrome has already written.
  const temporary = join(directory, ".initial-preferences-" + randomUUID());
  try {
    await writeFile(temporary, JSON.stringify(prefs), { flag: "wx", mode: 0o600 });
    try { await link(temporary, target); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

function configuredOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Expected an HTTPS origin in the browser service configuration");
  }
  return url.origin;
}

async function openMissingTabs(browser, campus, schoolLogin) {
  const pages = await browser.pages();
  const empty = pages.find((page) => ["about:blank", "chrome://newtab/", "chrome://new-tab-page/"].includes(page.url()));
  const origins = pages.map((page) => { try { return new URL(page.url()).origin; } catch { return ""; } });
  const newProfile = !pages.length || (pages.length === 1 && empty);
  const hasSchool = origins.includes(campus) || Boolean(schoolLogin && origins.includes(schoolLogin));
  const hasMail = origins.some((origin) => ["https://outlook.office.com", "https://outlook.cloud.microsoft", "https://login.microsoftonline.com"].includes(origin));
  let schoolTab;
  const navigate = (page, url) => page.goto(url, { waitUntil: "domcontentloaded", timeout: 18_000 }).catch(() => {});
  if (!hasSchool) {
    schoolTab = empty || await browser.newPage();
    await navigate(schoolTab, campus + "/courses");
  }
  if (!hasMail) await navigate(await browser.newPage(), outlook);
  if (newProfile && schoolTab) await schoolTab.bringToFront();
}

async function main() {
  const home = process.env.HOME;
  if (!home || !isAbsolute(home) || !isAbsolute(socketPath) || process.getuid() === 0) throw new Error("service account");
  process.umask(0o077);
  const campus = configuredOrigin(process.env.CANVAS_BASE_URL || "https://canvas.example.edu");
  const schoolLogin = process.env.CANVAS_AUTH_ORIGIN && configuredOrigin(process.env.CANVAS_AUTH_ORIGIN);
  const profile = join(home, "chrome-profile");
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const owned = await lstat(profile);
  if (!owned.isDirectory() || owned.uid !== process.getuid()) throw new Error("profile");
  await chmod(profile, 0o700);
  await seedChromePreferences(profile);
  const socketDir = await lstat(dirname(socketPath));
  if (!socketDir.isDirectory() || socketDir.uid !== process.getuid() || (socketDir.mode & 0o022)) {
    throw new Error("runtime directory");
  }
  await cleanStaleSocket();
  const server = createControl(campus);
  server.listen(socketPath);
  await once(server, "listening");
  await chown(socketPath, process.getuid(), socketDir.gid);
  await chmod(socketPath, 0o660);

  function scheduleLaunch() {
    if (!stopping && !retry) {
      retry = setTimeout(() => { retry = null; start(); }, 5000);
    }
  }

  async function launch() {
    try {
      const browser = await puppeteer.launch({
        executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome-stable",
        // Keep Chrome's normal security and credential-storage defaults. Some
        // automation defaults relax browser protections for test environments.
        ignoreDefaultArgs: true,
        headless: false,
        defaultViewport: null,
        pipe: true,
        timeout: 30000,
        protocolTimeout: 20000,
        dumpio: false,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        args: [
          "--user-data-dir=" + profile, "--enable-automation", "--disable-sync",
          "--no-first-run", "--no-default-browser-check", "--start-maximized", "--restore-last-session"
        ]
      });
      if (stopping) { await browser.close(); return; }
      chrome = browser;
      // Let Chrome restore its own tabs/session; seed only missing services.
      openMissingTabs(browser, campus, schoolLogin).catch(() => {});
      browser.once("disconnected", () => {
        if (chrome === browser) chrome = null;
        scheduleLaunch();
      });
    } catch {
      if (!stopping) console.error("Private Chrome could not start; retrying.");
      scheduleLaunch();
    }
  }

  function start() {
    if (!stopping && !launching && !chrome) launching = launch().finally(() => { launching = null; });
  }
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(retry);
    server.close();
    server.closeAllConnections();
    // Allow Chrome to flush its own profile before the service manager stops it.
    await Promise.race([
      Promise.allSettled([launching, chrome?.close()]),
      delay(8000, undefined, { ref: false })
    ]);
    process.exit(0);
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  start();
}

main().catch(() => {
  console.error("Private browser service could not initialize its settings or control socket.");
  process.exit(1);
});
