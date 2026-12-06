import { makeTranslator, searchableText } from "./i18n.js";
import { reactive, computed, watch } from "vue";
import { enablePersonalTaskSync, refreshPersonalTasks, personalTasks } from "./personalTasks.js";
import { enablePersonalScheduleSync, refreshPersonalSchedule } from "./personalSchedule.js";
import { createWorkspaceSync, preferenceDefaults } from "./workspaceState.js";
import { demoAssignments, demoMaterials, demoMails, demoEvents } from "./demo.js";
import { api, daysUntil, readStorage, writeStorage, dayKey, fmt } from "./utils.js";
import { celebrate } from "./motion.js";

const ROUTES = ["home", "assignments", "materials", "calendar", "grades", "inbox", "settings"];
const DEMO_COUNTS = { courses: 5, assignments: 7, materials: 7 };
export const mailRanges = ["50", "100", "200", "all"];
const savedMailRange = readStorage("polyflow-outlook-range", "50");
const initialMailRange = mailRanges.includes(savedMailRange) ? savedMailRange : "50";
export const privateServer = document.documentElement.dataset.deployment === "private";

function demoCourses() {
  const courses = new Map();
  for (const a of demoAssignments()) {
    const id = new URL(a.source).pathname.split("/")[2];
    courses.set(id, { id, name: a.course, code: a.code });
  }
  return [...courses.values()];
}

export const state = reactive({
  route: "home",
  routeParams: {},
  courses: privateServer ? [] : demoCourses(),
  assignments: privateServer ? [] : demoAssignments(),
  materials: privateServer ? [] : demoMaterials(),
  mails: privateServer ? [] : demoMails(),
  events: privateServer ? [] : demoEvents(),
  canvasEvents: [],
  profile: { displayName: "同学", subtitle: "自托管学习空间", ...readStorage("polyflow-profile", {}) },
  app: { name: "PolyU 控制台", institution: "Your University", version: "3.0.0", browserEnabled: false, workspaceStateSync: false },
  translations: Object.create(null),
  workspaceError: "",
  completed: new Set(readStorage("polyflow-completed", [])),
  saved: new Set(readStorage("polyflow-saved", privateServer ? [] : ["m6"])),
  preferences: {
    ...preferenceDefaults,
    ...readStorage("polyflow-preferences", {})
  },
  theme: readStorage("polyflow-theme", "system"),
  demoDismissed: readStorage("polyflow-demo-dismissed", false),
  integration: {
    loading: true,
    reachable: false,
    ai: { provider: "deepseek", label: "DeepSeek", configured: false, model: "deepseek-chat", reasoningEffort: null, mock: false },
    aiConfig: { editable: false, providers: {}, openaiModels: [] },
    canvas: { configured: false, mode: "demo", baseUrl: "https://canvas.example.edu", bridgeEnabled: false, source: null, account: null },
    outlook: { configured: false, source: null, account: null, lastSync: null, bridgeEnabled: false }
  },
  mailSync: {
    busy: false, connecting: null, lastSync: null, error: null, errorCode: null, warnings: [],
    range: initialMailRange, loadedRange: null, inboxTotal: null, inboxComplete: false
  },
  mailBrief: {
    schedule: { enabled: false, time: "08:00" }, result: null, autoError: null,
    running: false, refreshing: false, saving: false, error: null
  },
  canvasSync: { busy: false, connecting: false, lastSync: null, error: null, errorCode: null, warning: null, counts: privateServer ? { courses: 0, assignments: 0, materials: 0 } : { ...DEMO_COUNTS } },
  aiBusy: null,
  overlay: null, // { type: 'assignment'|'search'|'calendar'|'canvas'|'outlook', id? }
  toast: null,
  menuOpen: false,
  profileMenu: false,
  inbox: { filter: "all", selected: null, showTranslation: true, readerOpen: false }
});

// ---------- derived ----------
export const isAttendance = (a) => a?.category === "attendance" || /class[\s_-]*attendance|课堂出席|出席记录/i.test(a?.title || "");
export const isSubmitted = (a) => Boolean(a?.isSubmitted || ["submitted", "graded", "pending_review"].includes(a?.submissionState));
export const browserSubmissionUnknown = (a) => state.integration.canvas.source === "browser" && !isSubmitted(a) &&
  !["missing", "unsubmitted"].includes(a?.submissionState);
export const isComplete = (a) => state.completed.has(a.id);
export const isResolved = (a) => isComplete(a) || isSubmitted(a);
export const isUrgent = (a) => !isResolved(a) && a.due && daysUntil(a.due) <= 2 && daysUntil(a.due) >= -1;

export function statusOf(a) {
  if (isSubmitted(a)) return a.submissionState === "graded" ? "已评分" : "已提交";
  if (isComplete(a)) return "已完成";
  return null;
}

const byDue = (a, b) => (a.due ? new Date(a.due) : Infinity) - (b.due ? new Date(b.due) : Infinity);

export const pending = computed(() =>
  state.assignments
    .filter((a) => !isResolved(a) && !isAttendance(a) && a.due && daysUntil(a.due) >= -30 && daysUntil(a.due) <= 365)
    .sort(byDue)
);
export const upcoming = computed(() => pending.value.filter((a) => daysUntil(a.due) >= 0));
export const undated = computed(() => state.assignments.filter((a) => !isResolved(a) && !isAttendance(a) && !a.due));
export const unreadCount = computed(() => state.mails.filter((m) => m.unread).length);
export const priorityMails = computed(() => state.mails.filter((m) => m.flagged || m.important));
export const isLive = computed(() => state.integration.canvas.configured);
export const calendarOnly = computed(() => state.integration.canvas.source === "calendar");
export const agendaEvents = computed(() => [...state.events, ...state.canvasEvents]);
/** Canvas session expired or never completed: retrying will not help, the user has to sign in again. */
export const mailLive = computed(() => state.integration.outlook.configured);
export const outlookNeedsLogin = computed(() => ["AUTH_EXPIRED", "LOGIN_REQUIRED"].includes(state.mailSync.errorCode));
export const browserCanvasNeedsLogin = computed(() => privateServer && state.app.browserEnabled &&
  (state.integration.canvas.browserNeedsLogin || state.canvasSync.errorCode === "CANVAS_BROWSER_LOGIN_REQUIRED"));
export const needsLogin = computed(() => ["AUTH_EXPIRED", "LOGIN_REQUIRED", "CANVAS_NOT_CONFIGURED"].includes(state.canvasSync.errorCode));

// ---------- persistence ----------
const workspace = createWorkspaceSync(state, privateServer);
export const refreshWorkspaceState = workspace.refresh;
watch(() => [...state.completed], (v) => writeStorage("polyflow-completed", v));
watch(() => [...state.saved], (v) => writeStorage("polyflow-saved", v));
for (const field of ["preferences", "profile"]) {
  watch(() => ({ ...state[field] }), (current, previous) => {
    writeStorage("polyflow-" + field, current);
    for (const [key, value] of Object.entries(current)) {
      if (value !== previous[key]) workspace.changed(field, key, value);
    }
  }, { flush: "sync" });
}
watch(() => state.theme, (v) => {
  writeStorage("polyflow-theme", v);
  applyTheme();
});

export function applyTheme() {
  const root = document.documentElement;
  if (state.theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", state.theme);
}

// ---------- routing (hash) ----------
function readRoute() {
  const [route, query] = location.hash.replace(/^#\/?/, "").split("?");
  if (route === "mail-reader") {
    history.replaceState(history.state, "", "#inbox");
    state.route = "inbox";
    state.routeParams = {};
    return;
  }
  state.routeParams = Object.fromEntries(new URLSearchParams(query));
  state.route = ROUTES.includes(route) ? route : "home";
}
export function initRouter() {
  readRoute();
  window.addEventListener("hashchange", () => {
    readRoute();
    state.menuOpen = false;
    window.scrollTo({ top: 0 });
  });
}
export function go(route, params = {}) {
  const query = new URLSearchParams(params).toString();
  const target = "#" + route + (query ? "?" + query : "");
  if (location.hash !== target) location.hash = target;
  else readRoute();
  state.menuOpen = false;
}

// ---------- ui ----------
let toastTimer;
/** Shows a short notice. `tone: "success"` adds a check mark; `action: { label, run }` adds one button such as Undo. */
export function toast(message, { tone = "", action = null } = {}) {
  clearTimeout(toastTimer);
  state.toast = { message, key: Date.now(), tone, action };
  toastTimer = setTimeout(() => (state.toast = null), action ? 5200 : 3000);
}
export function runToastAction() {
  const action = state.toast?.action;
  clearTimeout(toastTimer);
  state.toast = null;
  action?.run();
}
export function open(type, id) {
  state.profileMenu = false;
  state.overlay = { type, id };
}
export function close() {
  state.overlay = null;
}

// ---------- local actions ----------
export function toggleComplete(id) {
  const a = state.assignments.find((x) => x.id === id);
  if (state.completed.has(id)) {
    state.completed.delete(id);
    toast(`已重新打开“${a?.title || "任务"}”`);
  } else {
    if (state.app.workspaceStateSync && state.completed.size >= 2000) return toast("已保存 2000 项完成记录，可先移除旧记录。");
    state.completed.add(id);
    celebrate();
    toast(`已将“${a?.title || "任务"}”标记为完成`, {
      tone: "success", action: { label: "撤销", run: () => state.completed.has(id) && toggleComplete(id) }
    });
  }
  workspace.changed("completed", id, state.completed.has(id));
}
export function toggleSaved(id) {
  if (state.saved.has(id)) {
    state.saved.delete(id);
    toast("已取消收藏");
  } else {
    if (state.app.workspaceStateSync && state.saved.size >= 2000) return toast("已收藏 2000 份资料，可先取消部分收藏。");
    state.saved.add(id);
    toast("已收藏");
  }
  workspace.changed("saved", id, state.saved.has(id));
}
export function openMaterial(m) {
  if (m?.id) {
    open("material", m.id);
    return;
  }
  if (m?.source) window.open(m.source, "_blank", "noopener");
  else toast(`演示资料：连接 Canvas 后可直接打开“${m?.title}”`);
}
export function openMail(id) {
  const mail = state.mails.find((m) => m.id === id);
  if (!mail) return;
  if ((state.inbox.filter === "priority" && !mail.flagged && !mail.important) || state.inbox.filter === "unread") {
    state.inbox.filter = "all";
  }
  mail.unread = false;
  state.inbox.selected = id;
  state.inbox.readerOpen = true;
  state.inbox.showTranslation = state.preferences.chineseFirst;
  close();
  go("inbox");
  autoAi(mail);
}

/** Optional: generate summary (and translation) when a real mail is opened. Off by default. */
export function autoAi(mail) {
  if (!mail?.live || !state.preferences.autoAi || !state.integration.ai.configured || state.aiBusy) return;
  if (!mail.summary) {
    rewriteMail("summarize", mail).then(() => {
      if (!mail.translation && state.preferences.chineseFirst) rewriteMail("translate", mail);
    });
  } else if (!mail.translation && state.preferences.chineseFirst) {
    rewriteMail("translate", mail);
  }
}
export function dismissDemo() {
  state.demoDismissed = true;
  writeStorage("polyflow-demo-dismissed", true);
}
export function saveName(name) {
  const value = name.trim().slice(0, 40);
  if (!value) return toast("名字不能为空");
  state.profile.displayName = value;
  toast("名字已保存");
}
export async function copySummary(mail) {
  const t = makeTranslator(state);
  const bullets = lines => lines.map(line => "• " + line).join("\n");
  const sections = [mail.subject, bullets(mail.summary)];
  if (mail.deadlines?.length) sections.push(t("截止时间") + "\n" + bullets(mail.deadlines));
  if (mail.actions?.length) sections.push(t("要做的事") + "\n" + bullets(mail.actions));
  const text = sections.join("\n\n");
  try {
    await navigator.clipboard.writeText(text);
    toast("摘要已复制");
  } catch {
    toast("浏览器没有允许访问剪贴板");
  }
}

// ---------- server ----------
let canvasConnection = 0;
let outlookConnection = 0;

function clearCanvasSnapshot() {
  canvasConnection++;
  state.courses = [];
  state.assignments = [];
  state.materials = [];
  state.canvasEvents = [];
  Object.assign(state.canvasSync, { busy: false, lastSync: null, error: null, errorCode: null, warning: null, counts: { courses: 0, assignments: 0, materials: 0 } });
}

function clearOutlookSnapshot() {
  outlookConnection++;
  state.mails = [];
  state.events = [];
  Object.assign(state.mailSync, {
    busy: false, lastSync: null, error: null, errorCode: null, warnings: [],
    loadedRange: null, inboxTotal: null, inboxComplete: false
  });
  Object.assign(state.mailBrief, { result: null, autoError: null, error: null, running: false, refreshing: false });
  state.inbox.readerOpen = false;
  state.inbox.selected = null;
}

let statusRequest = 0;
let aiConfigRevision = 0;

function applyAiStatus(data) {
  Object.assign(state.integration.ai, data.ai);
  Object.assign(state.integration.aiConfig, data.aiConfig);
}
function privateConnectionChanged(previous, current) {
  return privateServer && current && (current.source !== previous.source ||
    current.configured !== previous.configured || current.connectionId !== previous.connectionId);
}

export async function loadStatus() {
  const current = ++statusRequest;
  const aiRevision = aiConfigRevision;
  try {
    const data = await api("./api/integrations/status");
    if (current !== statusRequest) return;
    Object.assign(state.app, data.app || {}, {
      browserEnabled: data.app?.browserEnabled === true,
      workspaceStateSync: privateServer && data.app?.workspaceStateSync === true
    });
    enablePersonalTaskSync(Boolean(data.app?.personalTasksSync));
    enablePersonalScheduleSync(Boolean(data.app?.personalTasksSync));
    if (aiRevision === aiConfigRevision) applyAiStatus(data);
    if ((data.canvas?.configured && !state.integration.canvas.configured) ||
        privateConnectionChanged(state.integration.canvas, data.canvas)) clearCanvasSnapshot();
    if ((data.outlook?.configured && !state.integration.outlook.configured) ||
        privateConnectionChanged(state.integration.outlook, data.outlook)) clearOutlookSnapshot();
    state.integration.canvas = { ...state.integration.canvas, ...data.canvas };
    if (data.canvas?.source === "browser" && data.canvas.calendarConnected === false) state.canvasEvents = [];
    if (data.outlook) state.integration.outlook = { ...state.integration.outlook, ...data.outlook };
    state.integration.reachable = true;
    await workspace.configure();
  } catch {
    if (current !== statusRequest) return;
    state.integration.reachable = false;
  } finally {
    if (current === statusRequest) state.integration.loading = false;
  }
  if (state.integration.canvas.configured) syncCanvas({ silent: true });
  if (state.integration.outlook.configured) syncOutlook({ silent: true });
  void loadMailBrief();
}

export async function refreshWorkspace() {
  const jobs = [refreshWorkspaceState(), refreshPersonalTasks(), refreshPersonalSchedule()];
  if (isLive.value) jobs.push(syncCanvas({ force: true }));
  else if (privateServer && state.app.browserEnabled) jobs.push(syncBrowserCourses());
  if (mailLive.value) jobs.push(syncOutlook({ force: true }));
  if (!isLive.value && !mailLive.value && !state.app.browserEnabled) {
    await loadStatus();
    if (!isLive.value && !mailLive.value) toast(privateServer ? "可在连接与设置中添加学校账号" : "连接学校账号后即可同步");
  }
  await Promise.all(jobs);
}

export async function syncCanvas({ force = false, silent = false } = {}) {
  if (state.canvasSync.busy) return;
  if (!state.integration.canvas.configured) {
    if (privateServer && !silent) return go("settings");
    if (!silent) open("canvas");
    return;
  }
  const connection = canvasConnection;
  state.canvasSync.busy = true;
  state.canvasSync.error = null;
  state.canvasSync.errorCode = null;
  try {
    const data = await api(`./api/canvas/sync${force ? "?refresh=1" : ""}`);
    if (connection !== canvasConnection) return;
    if (Array.isArray(data.courses)) state.courses = data.courses;
    if (Array.isArray(data.assignments)) state.assignments = data.assignments;
    if (Array.isArray(data.materials)) state.materials = data.materials;
    const includeEvents = calendarOnly.value || (state.integration.canvas.source === "browser" && state.integration.canvas.calendarConnected);
    state.canvasEvents = (includeEvents ? data.events || [] : []).map((e) => ({
      ...toUiEvent(e), id: "canvas-event-" + e.id, course: e.course || "", assignment: null
    }));
    state.canvasSync.counts = data.counts || {
      courses: data.courses?.length || 0,
      assignments: data.assignments?.length || 0,
      materials: data.materials?.length || 0
    };
    state.canvasSync.lastSync = data.fetchedAt || new Date().toISOString();
    state.canvasSync.warning = data.warning || null;
    if (state.integration.canvas.source === "browser") {
      state.canvasSync.errorCode = data.warningCode || null;
      if (data.warningCode === "CANVAS_BROWSER_LOGIN_REQUIRED") state.integration.canvas.browserNeedsLogin = true;
      else if (force && !data.warning) state.integration.canvas.browserNeedsLogin = false;
    }
    if (!silent) toast(data.warning || `Canvas 已同步，共 ${state.canvasSync.counts.assignments} 项作业`);
  } catch (error) {
    if (connection !== canvasConnection) return;
    state.canvasSync.error = error.message;
    state.canvasSync.errorCode = error.code || null;
    if (!silent) toast(error.message);
  } finally {
    if (connection === canvasConnection) state.canvasSync.busy = false;
  }
}

// The private server owns connection credentials. Only its verified status controls the displayed source.
const privateEndpoints = {
  canvas: "./api/integrations/canvas/calendar",
  "canvas-oauth": "./api/canvas/authorize",
  outlook: "./api/integrations/outlook",
  "browser-canvas": "./api/browser/canvas",
  "browser-courses": "./api/browser/canvas/courses",
  "browser-outlook": "./api/browser/outlook"
};

export function syncBrowserCourses() {
  if (state.canvasSync.busy || state.canvasSync.connecting) return;
  if (state.integration.canvas.source === "browser") return syncCanvas({ force: true });
  return changePrivateConnection("browser-courses", "POST");
}

export async function changePrivateConnection(kind, method, body) {
  const endpoint = privateEndpoints[kind];
  const browser = kind.startsWith("browser-");
  const canvas = ["canvas", "canvas-oauth", "browser-canvas", "browser-courses"].includes(kind);
  const sync = canvas ? state.canvasSync : state.mailSync;
  if (!privateServer || !endpoint || sync.connecting) return false;
  if (browser && (!state.app.browserEnabled || !state.integration.reachable || sync.busy)) return false;
  if ((kind === "browser-canvas" || (kind === "browser-courses" && method === "POST")) && state.integration.canvas.oauthConnected) return false;
  if (kind === "browser-outlook" && state.integration.outlook.source === "graph") return false;
  sync.connecting = kind === "browser-courses" ? "courses" : browser ? "browser" : canvas ? true : "graph";
  sync.error = null;
  sync.errorCode = null;
  try {
    await api(endpoint, { method, body });
    if ((kind === "canvas" || kind === "browser-canvas") && state.integration.canvas.source === "browser") {
      // Calendar changes invalidate in-flight events while retaining browser assignments.
      canvasConnection++;
      state.canvasSync.busy = false;
      state.canvasEvents = [];
    } else {
      if (canvas) clearCanvasSnapshot();
      else clearOutlookSnapshot();
      Object.assign(state.integration[canvas ? "canvas" : "outlook"], { configured: false, source: null });
    }
    await loadStatus();
    if (kind === "browser-courses") toast(method === "DELETE" ? "已停止从服务器 Chrome 同步课程和作业" : "已同步 Canvas 课程和作业");
    else if (method === "DELETE") toast(kind === "browser-outlook" ? "已停止读取并移除导入的邮件" : "已断开直接连接");
    else toast(kind === "browser-outlook" ? "已读取当前视图中的标记邮件" : "已保存日历订阅");
    return true;
  } catch (error) {
    if ((kind === "browser-canvas" || kind === "browser-outlook") && error.code === "BROWSER_VIEW_REQUIRED") {
      sync.error = canvas ? "请在服务器 Chrome 登录 Canvas 并打开日历订阅源弹窗，再回到这里导入。"
        : "请在服务器 Chrome 登录 Outlook，并将邮件列表筛选为“已标记”后重试。";
    } else {
      sync.error = error.message;
    }
    sync.errorCode = error.code || null;
    if (kind === "browser-courses" && error.code === "CANVAS_BROWSER_LOGIN_REQUIRED") {
      Object.assign(state.integration.canvas, { browserConnected: true, browserNeedsLogin: true });
    }
    return false;
  } finally {
    sync.connecting = canvas ? false : null;
  }
}

export async function authorizeSchoolAccount(provider) {
  const canvas = provider === "canvas";
  const sync = canvas ? state.canvasSync : state.mailSync;
  const enabled = canvas ? state.integration.canvas.oauthEnabled : state.integration.outlook.graphEnabled;
  if (!privateServer || sync.connecting || !enabled) return;
  sync.connecting = canvas ? "oauth" : "graph";
  sync.error = null;
  sync.errorCode = null;
  try {
    const data = await api(canvas ? "./api/canvas/authorize" : "./api/outlook/authorize", { method: "POST" });
    const destination = new URL(data.url);
    const expectedOrigin = canvas ? new URL(state.integration.canvas.baseUrl).origin : "https://login.microsoftonline.com";
    if (destination.protocol !== "https:" || destination.origin !== expectedOrigin || destination.username || destination.password ||
        (canvas && destination.pathname !== "/login/oauth2/auth")) {
      throw new Error(canvas ? "服务器返回的 Canvas 登录地址无效。" : "服务器返回的 Microsoft 登录地址无效。");
    }
    window.location.assign(destination.href);
  } catch (error) {
    sync.error = error.message;
    sync.errorCode = error.code || null;
  } finally {
    sync.connecting = canvas ? false : null;
  }
}

function applyCanvasConnected(data, mode) {
  clearCanvasSnapshot();
  state.integration.canvas = { ...state.integration.canvas, ...data.canvas, configured: true, mode };
  state.canvasSync.error = null;
  state.canvasSync.errorCode = null;
  close();
}

export async function connectCanvasToken(baseUrl, token) {
  if (state.canvasSync.connecting) return;
  if (!baseUrl || !token) return toast("请填写 Canvas 地址和 Token");
  state.canvasSync.connecting = true;
  try {
    const data = await api("./api/integrations/canvas/connect", { method: "POST", body: { baseUrl, token } });
    applyCanvasConnected(data, "live");
    toast(`已连接 ${data.canvas?.account?.name || "Canvas"}，正在同步`);
    syncCanvas({ force: true, silent: true });
  } catch (error) {
    toast(error.message);
  } finally {
    state.canvasSync.connecting = false;
  }
}

export async function loginCanvasBridge() {
  if (state.canvasSync.connecting) return;
  state.canvasSync.connecting = true;
  try {
    const data = await api("./api/integrations/canvas/bridge/login", {
      method: "POST",
      body: { baseUrl: state.integration.canvas.baseUrl || "https://canvas.example.edu" }
    });
    applyCanvasConnected(data, "browser-session");
    toast(`已连接 Canvas：${data.canvas?.account?.name || "当前账号"}`);
    syncCanvas({ silent: true });
  } catch (error) {
    state.canvasSync.error = error.message;
    state.canvasSync.errorCode = error.code || null;
    toast(error.message);
  } finally {
    state.canvasSync.connecting = false;
  }
}

export async function disconnectCanvas() {
  try {
    const data = await api("./api/integrations/canvas", { method: "DELETE" });
    clearCanvasSnapshot();
    state.integration.canvas = { ...state.integration.canvas, ...data.canvas };
    state.canvasSync.lastSync = null;
    state.canvasSync.counts = { ...DEMO_COUNTS };
    state.courses = demoCourses();
    state.assignments = demoAssignments();
    state.materials = demoMaterials();
    close();
    toast("已断开 Canvas，服务器上的凭据已删除");
  } catch (error) {
    toast(error.message);
  }
}

async function saveAiConfig(name, request) {
  const data = await api("./api/integrations/" + name, request);
  aiConfigRevision += 1;
  applyAiStatus(data);
}

export const updateAiPreferences = changes => saveAiConfig("ai", { method: "PUT", body: changes });
export const updateAiKey = (provider, apiKey) => saveAiConfig(provider,
  apiKey === null ? { method: "DELETE" } : { method: "PUT", body: { apiKey } });

export async function testAiConnection() {
  state.aiBusy = { task: "test" };
  try {
    return await api("./api/ai/test", { method: "POST", body: {} });
  } finally {
    state.aiBusy = null;
  }
}

export async function rewriteMail(task, mail) {
  if (state.aiBusy) return;
  state.aiBusy = { task, mailId: mail.id };
  const body = { title: mail.subjectEn || mail.subject, text: mail.original.join("\n\n").slice(0, 20000) || mail.preview || mail.subject };
  try {
    if (task === "summarize") {
      const r = await api("./api/ai/summarize", { method: "POST", body });
      const result = {
        summary: r.summary, deadlines: r.deadlines || [], actions: r.actions || [],
        actionItems: Array.isArray(r.actionItems) ? r.actionItems : null
      };
      Object.assign(mail, result);
      if (r.action) mail.action = r.action;
      rememberAi(mail.id, result);
      toast("摘要已更新");
    } else {
      const r = await api("./api/ai/translate", { method: "POST", body });
      mail.translatedSubject = r.translationTitle || null;
      mail.translation = r.paragraphs;
      rememberAi(mail.id, { translation: r.paragraphs, translatedSubject: r.translationTitle || null });
      state.inbox.showTranslation = true;
      toast("翻译已更新");
    }
  } catch (error) {
    toast(error.message);
  } finally {
    state.aiBusy = null;
  }
}

// ---------- search ----------
export function search(term) {
  const q = term.trim().toLowerCase();
  const results = [];
  function match(type, id, title, meta, extra, fields = {}) {
    if ([title, meta, ...extra].some(value => searchableText(state.translations, value).toLowerCase().includes(q))) {
      results.push({ type, id, title, meta, ...fields });
    }
  }
  for (const c of state.courses) match("course", c.id || c.name, c.name, c.code, [], { color: c.name });
  for (const a of state.assignments) if (!isAttendance(a)) {
    match("assignment", a.id, a.title, a.course, [a.titleEn, a.code], { color: a.course });
  }
  for (const m of state.materials) match("material", m.id, m.title, m.course, [m.type, m.meta], { color: m.course });
  for (const m of state.mails) match("mail", m.id, m.subject, m.sender, [m.subjectEn, m.preview]);
  for (const t of personalTasks.value) match("task", t.id, t.title, t.course || "我的待办", [t.note, t.date], { date: t.date });
  if (q) results.sort((a, b) => Number(b.title.toLowerCase().includes(q)) - Number(a.title.toLowerCase().includes(q)));
  return results.slice(0, 16);
}

// ---------- Outlook / mail ----------
const AI_CACHE_KEY = "polyflow-ai-cache";
const aiCache = readStorage(AI_CACHE_KEY, {});

function rememberAi(id, patch) {
  aiCache[id] = { ...(aiCache[id] || {}), ...patch, at: Date.now() };
  const ids = Object.keys(aiCache).sort((a, b) => aiCache[b].at - aiCache[a].at);
  for (const old of ids.slice(150)) delete aiCache[old];
  writeStorage(AI_CACHE_KEY, aiCache);
}

const CODE_RE = /\b([A-Z]{3,4})\s?(\d{4}[A-Z]?)\b/;
function courseFromText(text = "") {
  const match = text.toUpperCase().match(CODE_RE);
  if (!match) return null;
  const code = `${match[1]}${match[2]}`;
  const a = state.assignments.find((x) => (x.code || "").toUpperCase().replace(/\s/g, "") === code);
  return { code, course: a?.course || code, assignment: a?.id || null };
}

function mailTime(iso) {
  if (!iso) return "";
  const diff = Math.round((new Date(`${dayKey(new Date())}T00:00:00+08:00`) - new Date(`${dayKey(iso)}T00:00:00+08:00`)) / 86400000);
  if (diff <= 0) return fmt.time.format(new Date(iso));
  if (diff === 1) return "昨天";
  if (diff < 7) return fmt.weekday.format(new Date(iso));
  return fmt.short.format(new Date(iso));
}

function initials(name = "") {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "@";
  if (/[一-鿿]/.test(words[0])) return words[0].slice(0, 1);
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
}

function toUiMail(m) {
  const paragraphs = (m.body || m.preview || "").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const match = courseFromText(`${m.subject} ${m.preview}`);
  const cached = aiCache[m.id] || {};
  return {
    id: m.id,
    live: true,
    source: initials(m.sender),
    sender: m.sender,
    senderEmail: m.senderEmail,
    subject: m.subject,
    subjectEn: m.subject,
    translatedSubject: cached.translatedSubject || null,
    body: m.body || "",
    preview: m.preview || paragraphs[0] || "",
    time: mailTime(m.receivedAt),
    receivedAt: m.receivedAt,
    unread: m.unread,
    flagged: m.flagged === true,
    important: m.important,
    tag: match?.code || "收件箱",
    original: paragraphs.length ? paragraphs : [m.preview || "（没有正文）"],
    translation: cached.translation || null,
    summary: cached.summary || null,
    deadlines: cached.deadlines || [],
    actions: cached.actions || [],
    actionItems: cached.actionItems || null,
    action: null,
    link: m.link,
    assignment: match?.assignment || null
  };
}

function toUiEvent(e) {
  const start = new Date(e.start);
  const end = e.end ? new Date(e.end) : null;
  const match = courseFromText(e.title);
  return {
    id: e.id,
    date: dayKey(start),
    time: e.allDay ? "全天" : fmt.time.format(start),
    end: e.allDay || !end ? "" : fmt.time.format(end),
    title: e.title,
    place: e.location || e.organizer || "",
    course: match?.course || "",
    assignment: match?.assignment || null,
    live: true
  };
}

function applyOutlookData(data) {
  state.mails = (data.mails || []).map(toUiMail);
  state.events = (data.events || []).map(toUiEvent);
  state.mailSync.lastSync = data.fetchedAt || new Date().toISOString();
  state.mailSync.warnings = data.warnings || [];
  state.mailSync.loadedRange = data.range ?? null;
  state.mailSync.inboxTotal = data.inboxTotal ?? null;
  state.mailSync.inboxComplete = data.inboxComplete === true;
  if (data.account) state.integration.outlook.account = data.account;
  if (!state.mails.some((m) => m.id === state.inbox.selected)) {
    state.inbox.selected = state.mails[0]?.id || null;
    state.inbox.readerOpen = false;
  }
}

export async function changeMailRange(range) {
  if (!mailRanges.includes(range) || state.mailSync.busy || range === state.mailSync.range) return;
  state.mailSync.range = range;
  writeStorage("polyflow-outlook-range", range);
  state.inbox.filter = "all";
  state.inbox.selected = null;
  state.inbox.readerOpen = false;
  await syncOutlook({ force: true });
}

export async function syncOutlook({ force = false, silent = false } = {}) {
  if (state.mailSync.busy) return;
  if (!state.integration.outlook.configured) {
    if (privateServer && !silent) return go("settings");
    if (!silent) open("outlook");
    return;
  }
  if (silent && !force && !state.mailSync.error && state.mailSync.loadedRange === "all" && state.mailSync.range === "all") return;
  const connection = outlookConnection;
  state.mailSync.busy = true;
  state.mailSync.error = null;
  state.mailSync.errorCode = null;
  try {
    const query = new URLSearchParams();
    if (force) query.set("refresh", "1");
    if (!privateServer) query.set("range", state.mailSync.range);
    const data = await api("./api/outlook/sync?" + query);
    if (connection !== outlookConnection) return;
    applyOutlookData(data);
    if (!silent) toast("已同步 " + state.mails.length + " 封邮件");
  } catch (error) {
    if (connection !== outlookConnection) return;
    state.mailSync.error = error.message;
    state.mailSync.errorCode = error.code || null;
    if (!silent) toast(error.message);
  } finally {
    if (connection === outlookConnection) state.mailSync.busy = false;
  }
}

let briefRequest = 0;
async function useBriefSnapshot(read) {
  const id = ++briefRequest;
  const connection = outlookConnection;
  const snapshot = await read();
  if (id === briefRequest && connection === outlookConnection) Object.assign(state.mailBrief, snapshot);
}

export async function loadMailBrief() {
  if (!state.integration.outlook.briefAvailable || state.mailBrief.refreshing || state.mailBrief.saving) return;
  try { await useBriefSnapshot(() => api("./api/outlook/brief")); } catch { /* keep the displayed briefing offline */ }
}

export async function refreshMailBrief() {
  const brief = state.mailBrief;
  if (brief.refreshing || brief.running || brief.saving) return;
  brief.refreshing = true;
  brief.error = null;
  try {
    await useBriefSnapshot(() => api("./api/outlook/brief/refresh", { method: "POST", body: { language: state.preferences.language } }));
  } catch (error) {
    brief.error = error.message;
  } finally {
    brief.refreshing = false;
  }
}

export async function saveMailBriefSchedule(schedule) {
  const brief = state.mailBrief;
  if (brief.saving || brief.refreshing) return;
  brief.saving = true;
  brief.error = null;
  try {
    await useBriefSnapshot(() => api("./api/outlook/brief/schedule", { method: "PUT", body: schedule }));
    toast("简报时间已保存");
  } catch (error) {
    brief.error = error.message;
  } finally {
    brief.saving = false;
  }
}

export async function loginOutlookBridge() {
  if (state.mailSync.connecting) return;
  state.mailSync.connecting = "bridge";
  try {
    const data = await api("./api/integrations/outlook/bridge/login", { method: "POST", body: { range: state.mailSync.range } });
    clearOutlookSnapshot();
    state.integration.outlook = { ...state.integration.outlook, ...data.outlook };
    state.mailSync.error = null;
    state.mailSync.errorCode = null;
    close();
    toast(`Outlook 已连接，读到 ${data.counts?.mails ?? 0} 封邮件`);
    await Promise.all([syncOutlook({ silent: true }), loadMailBrief()]);
  } catch (error) {
    toast(error.message);
    state.mailSync.error = error.message;
    state.mailSync.errorCode = error.code || null;
  } finally {
    state.mailSync.connecting = null;
  }
}

export async function disconnectOutlook() {
  try {
    const data = await api("./api/integrations/outlook", { method: "DELETE" });
    clearOutlookSnapshot();
    state.integration.outlook = { ...state.integration.outlook, ...data.outlook };
    state.mails = demoMails();
    state.events = demoEvents();
    state.mailSync.connecting = null;
    state.inbox.selected = null;
    state.inbox.readerOpen = false;
    close();
    toast("已断开 Outlook，本机保存的登录信息已删除");
  } catch (error) {
    toast(error.message);
  }
}
