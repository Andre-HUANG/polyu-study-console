import { computed, reactive, ref } from "vue";
import { api, readStorage } from "./utils.js";
import { state, toast } from "./store.js";
import { celebrate } from "./motion.js";

const prefix = "polyflow-personal-schedule-";
const localItems = reactive(new Map());
const serverItems = ref([]);
const scheduleDefaults = { course: "", note: "" };
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const scheduleSync = reactive({
  server: document.documentElement.dataset.deployment === "private",
  revision: -1, reading: false, writing: false, error: ""
});

function refreshLocalItem(key) {
  const id = key.slice(prefix.length);
  const item = readStorage(key, null);
  if (typeof item?.title === "string" && item.title.trim() &&
      typeof item.date === "string" && clockPattern.test(item.start || "") && clockPattern.test(item.end || "")) {
    localItems.set(id, { ...scheduleDefaults, ...item, id });
  } else {
    localItems.delete(id);
  }
}

try {
  for (let i = 0; i < localStorage?.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) refreshLocalItem(key);
  }
} catch {}

window.addEventListener?.("storage", (event) => {
  if (event.storageArea !== localStorage) return;
  if (event.key === null) localItems.clear();
  else if (event.key.startsWith(prefix)) refreshLocalItem(event.key);
});

export const personalSchedule = computed(() => {
  const source = scheduleSync.server ? serverItems.value : localItems.values();
  return [...source].sort((a, b) =>
    a.date.localeCompare(b.date) || a.start.localeCompare(b.start) ||
    a.end.localeCompare(b.end) || (a.createdAt || 0) - (b.createdAt || 0)
  );
});

export const scheduleBusy = computed(() =>
  state.integration.loading || scheduleSync.writing || (scheduleSync.server && scheduleSync.revision < 0)
);

const endpoint = "./api/personal-schedule";
let pollTimer;
let enabled = false;

function acceptSnapshot(data) {
  if (!Array.isArray(data.items) || !Number.isSafeInteger(data.revision)) {
    throw new Error("服务器没有返回个人日程，请重新登录后刷新。");
  }
  if (scheduleSync.server && data.revision >= scheduleSync.revision) {
    serverItems.value = data.items.map(item => ({ ...scheduleDefaults, ...item }));
    scheduleSync.revision = data.revision;
  }
}

function errorMessage(error) {
  return error.code === "PROXY_UNREACHABLE" ? "连不上个人服务器，请检查网络后重试。" : error.message;
}

export async function refreshPersonalSchedule() {
  if (!scheduleSync.server || scheduleSync.reading) return;
  scheduleSync.reading = true;
  try {
    acceptSnapshot(await api(endpoint));
    scheduleSync.error = "";
  } catch (error) {
    scheduleSync.error = errorMessage(error);
  } finally {
    scheduleSync.reading = false;
  }
}

function refreshWhenVisible() {
  if (!document.hidden) refreshPersonalSchedule();
}

export function enablePersonalScheduleSync(useServer = true) {
  scheduleSync.server = useServer;
  if (!useServer) {
    clearInterval(pollTimer);
    window.removeEventListener?.("online", refreshWhenVisible);
    window.removeEventListener?.("focus", refreshWhenVisible);
    document.removeEventListener?.("visibilitychange", refreshWhenVisible);
    enabled = false;
    scheduleSync.revision = -1;
    scheduleSync.error = "";
    serverItems.value = [];
    return;
  }
  if (!enabled) {
    pollTimer = setInterval(refreshWhenVisible, 30_000);
    window.addEventListener?.("online", refreshWhenVisible);
    window.addEventListener?.("focus", refreshWhenVisible);
    document.addEventListener?.("visibilitychange", refreshWhenVisible);
    enabled = true;
  }
  return refreshPersonalSchedule();
}

async function saveToServer(id, method, body, existingIsSuccess = false) {
  scheduleSync.writing = true;
  try {
    acceptSnapshot(await api(endpoint + "/" + id, { method, body }));
    scheduleSync.error = "";
    return true;
  } catch (error) {
    if (existingIsSuccess && error.code === "SCHEDULE_EXISTS") {
      await refreshPersonalSchedule();
      if (serverItems.value.some(item => item.id === id)) return true;
    }
    toast(errorMessage(error));
    if (error.code === "SCHEDULE_NOT_FOUND") await refreshPersonalSchedule();
    return false;
  } finally {
    scheduleSync.writing = false;
  }
}

function saveLocally(item) {
  try {
    localStorage.setItem(prefix + item.id, JSON.stringify(item));
    localItems.set(item.id, item);
    return true;
  } catch {
    toast("无法保存日程，请检查浏览器的存储权限和剩余空间");
    return false;
  }
}

function validScheduleEdit(fields, partial = false) {
  const valid = Object.entries(fields).length > 0 && Object.entries(fields).every(([key, value]) => {
    if (typeof value !== "string") return false;
    if (key === "course") return [...value].length <= 80;
    if (key === "note") return [...value].length <= 280;
    if (key === "title") return Boolean(value.trim()) && value.trim().length <= 240;
    if (key === "date") {
      if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(value + "T00:00:00Z");
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    }
    if (key === "start" || key === "end") return clockPattern.test(value);
    return false;
  }) && (partial || fields.start < fields.end);
  if (!valid) toast("请检查日程标题、日期或起止时间（结束时间需晚于开始时间）。");
  return valid;
}

let draft = null;

export async function addPersonalSchedule(entry, requestId = "") {
  const title = String(entry?.title || "").trim();
  if (!title || scheduleBusy.value) return false;
  const fields = {
    title,
    date: String(entry?.date || ""),
    start: String(entry?.start || ""),
    end: String(entry?.end || ""),
    course: String(entry?.course || ""),
    note: String(entry?.note || "")
  };
  if (!validScheduleEdit(fields)) return false;
  if (requestId) {
    if (!/^[a-f0-9]{32}$/.test(requestId)) return false;
    if (scheduleSync.server) {
      return serverItems.value.some(item => item.id === requestId) || saveToServer(requestId, "PUT", fields, true);
    }
    refreshLocalItem(prefix + requestId);
    return localItems.has(requestId) || saveLocally({ ...fields, id: requestId, done: false, createdAt: Date.now() });
  }
  if (!draft || Object.entries(fields).some(([key, value]) => draft[key] !== value)) {
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");
    draft = { id, ...fields };
  }
  const saved = scheduleSync.server
    ? await saveToServer(draft.id, "PUT", fields)
    : saveLocally({ ...draft, done: false, createdAt: Date.now() });
  if (saved) draft = null;
  return saved;
}

export async function updatePersonalSchedule(id, changes) {
  if (scheduleBusy.value || !changes) return false;
  const current = personalSchedule.value.find(item => item.id === id);
  if (!current) return false;
  const merged = {
    title: "title" in changes ? String(changes.title || "").trim() : current.title,
    date: "date" in changes ? String(changes.date || "") : current.date,
    start: "start" in changes ? String(changes.start || "") : current.start,
    end: "end" in changes ? String(changes.end || "") : current.end,
    course: "course" in changes ? String(changes.course || "") : (current.course || ""),
    note: "note" in changes ? String(changes.note || "") : (current.note || "")
  };
  if (!validScheduleEdit(merged)) return false;
  let saved;
  if (scheduleSync.server) {
    saved = await saveToServer(id, "PATCH", merged);
  } else {
    refreshLocalItem(prefix + id);
    const local = localItems.get(id);
    saved = Boolean(local && saveLocally({ ...local, ...merged }));
  }
  if (saved) toast("日程已保存修改");
  return saved;
}

export async function setScheduleDone(id, done) {
  if (scheduleBusy.value) return;
  let saved;
  if (scheduleSync.server) {
    saved = await saveToServer(id, "PUT", { done });
  } else {
    refreshLocalItem(prefix + id);
    const item = localItems.get(id);
    saved = item && saveLocally({ ...item, done });
  }
  if (!saved) return;
  if (!done) return toast("已重新打开日程");
  celebrate();
  toast("日程已完成", { tone: "success", action: { label: "撤销", run: () => setScheduleDone(id, false) } });
}

export async function removePersonalSchedule(id) {
  if (scheduleBusy.value) return;
  if (scheduleSync.server) {
    if (!await saveToServer(id, "DELETE")) return;
  } else {
    try {
      localStorage.removeItem(prefix + id);
      localItems.delete(id);
    } catch {
      toast("无法删除日程，请检查浏览器的存储权限");
      return;
    }
  }
  toast("已删除日程");
}
