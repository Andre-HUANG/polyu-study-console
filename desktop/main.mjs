import { app, BrowserWindow, dialog, nativeTheme, session, shell } from "electron";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const productName = "PolyU 控制台";
const port = "41733";
const host = "127.0.0.1";
const origin = "http://" + host + ":" + port;
const desktopKey = randomBytes(32).toString("hex");
const windowPreferences = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webviewTag: false,
  devTools: false
};
let mainWindow;
let backend;

app.setName(productName);
app.enableSandbox();

function isWorkspace(url) {
  try { return new URL(url).origin === origin; }
  catch { return false; }
}

function openExternal(url) {
  try {
    const target = new URL(url);
    if (target.protocol === "https:" && !target.username && !target.password) {
      shell.openExternal(target.href).catch(() => {});
    }
  } catch {
    // Ignore links without a valid HTTPS URL.
  }
}

function keepNavigationLocal(contents) {
  const check = (event, url) => {
    const target = typeof url === "string" ? url : event.url;
    if (isWorkspace(target)) return;
    event.preventDefault();
    openExternal(target);
  };
  contents.on("will-navigate", check);
  contents.on("will-redirect", check);
  contents.setWindowOpenHandler(({ url }) => {
    if (isWorkspace(url)) return { action: "allow" };
    openExternal(url);
    return { action: "deny" };
  });
}

async function start() {
  const profile = app.getPath("userData");
  const dataDir = join(profile, "workspace");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  Object.assign(process.env, {
    APP_NAME: productName,
    APP_INSTITUTION: "香港理工大学",
    HOST: host,
    PORT: port,
    POLYFLOW_PRIVATE_SERVER: "0",
    POLYFLOW_UI: "vue",
    PYTHONDONTWRITEBYTECODE: "1",
    POLYFLOW_DATA_DIR: dataDir,
    POLYFLOW_CONFIG_FILE: join(profile, ".env.local"),
    POLYFLOW_DESKTOP_KEY: desktopKey
  });
  if (app.isPackaged) {
    process.env.PYTHON_BIN = join(process.resourcesPath, "python", "bin", "python3");
  }
  try {
    ({ server: backend } = await import("../server.mjs"));
  } finally {
    delete process.env.POLYFLOW_DESKTOP_KEY;
  }

  const workspace = session.fromPartition("persist:workspace");
  workspace.setPermissionCheckHandler(() => false);
  workspace.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  await workspace.setProxy({ mode: "direct" });
  workspace.webRequest.onBeforeSendHeaders({ urls: [origin + "/*"] }, (details, reply) => {
    details.requestHeaders["X-PolyU-Desktop-Key"] = desktopKey;
    reply({ requestHeaders: details.requestHeaders });
  });
  app.setAboutPanelOptions({ applicationName: productName, applicationVersion: app.getVersion() });
  app.on("web-contents-created", (_event, contents) => {
    if (contents.session === workspace) keepNavigationLocal(contents);
  });
  mainWindow = new BrowserWindow({
    title: productName,
    width: 1320,
    height: 880,
    minWidth: 680,
    minHeight: 535,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#17181b" : "#f6f4f3",
    webPreferences: { ...windowPreferences, session: workspace }
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => { mainWindow = null; });
  await mainWindow.loadURL(origin + "/");
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => {
    backend?.close();
    backend?.closeAllConnections();
  });
  app.whenReady().then(start).catch(error => {
    console.error("Unable to start PolyU Console:", error);
    dialog.showErrorBox(productName, error.code === "EADDRINUSE"
      ? "桌面版的本地端口 41733 正被占用。释放该端口后可重新打开控制台。"
      : "无法启动工作台。请检查应用是否完整，并确认当前用户可以写入应用数据目录。");
    app.quit();
  });
}
