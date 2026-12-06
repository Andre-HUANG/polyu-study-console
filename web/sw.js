// Cache the Vue shell on the first visit. Account responses stay on the network.
const CACHE_NAME = "polyflow-vue-v3.0.0-mail-tasks";
const files = [
  "index.html", "styles/app.css", "styles/dashboard.css", "styles/courses.css", "styles/account.css", "styles/grades.css", "styles/copilot.css", "styles/polish.css", "manifest.webmanifest", "assets/polyu-favicon.ico", "assets/campus-hero.webp", "assets/icon-512.png",
  "assets/icon-192.png", "assets/polyu-campus.json", "vendor/vue.esm-browser.prod.js", "vendor/three.module.min.js", "src/main.js", "src/App.js", "src/i18n.js", "src/messages.js",
  "src/store.js", "src/mailActions.js", "src/utils.js", "src/demo.js", "src/personalTasks.js", "src/personalSchedule.js", "src/gradebook.js", "src/schoolLogin.js", "src/focusTimer.js", "src/icsExport.js", "src/workspaceState.js", "src/workspaceCopilot.js", "src/courseFilters.js", "src/schedule.js", "src/motion.js", "src/campus/campusState.js", "src/campus/campusModel.js", "src/campus/campusScene.js", "src/campus/campusGeometry.js", "src/campus/campusLandmarks.js",
  ...["CalendarView", "AssignmentsView", "HomeView", "InboxView", "MaterialsView", "GradesView", "SettingsView"].map((name) => "src/views/" + name + ".js"),
  ...["AssignmentRow", "CampusHero", "DeadlineRail", "AiSettings", "FocusTimerCapsule", "Icon", "LiveWidgets", "MailBrief", "MaterialCard", "MaterialReaderModal", "MilestoneBoard", "Overlays", "PersonalTasks", "PrivateConnections", "OwnerAccount", "SchoolLoginCard", "StudyMetric", "WorkspaceCopilot", "ui"].map((name) => "src/components/" + name + ".js")
];
const assets = new Set(files.map((file) => new URL(file, self.registration.scope).href));
const entry = new URL("index.html", self.registration.scope).href;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const shell = await fetch(new Request(entry, { cache: "reload", credentials: "same-origin" }));
    if (shell.ok && !shell.headers.get("cache-control")?.includes("no-store")) {
      await cache.addAll([...assets].map(url => new Request(url, { cache: "reload", credentials: "same-origin" })));
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const old = (await caches.keys()).filter((key) => key.startsWith("polyflow-vue-") && key !== CACHE_NAME);
    await Promise.all(old.map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  const home = request.mode === "navigate" &&
    (url.pathname === new URL(self.registration.scope).pathname || url.pathname === new URL(entry).pathname);
  if (!home && !assets.has(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const key = home ? entry : url.href;
    try {
      const response = await fetch(request);
      if (response.headers.get("cache-control")?.includes("no-store")) await cache.delete(key);
      else if (response.ok && !response.redirected) await cache.put(key, response.clone()).catch(() => {});
      return response;
    } catch {
      return await cache.match(key) || Response.error();
    }
  })());
});
