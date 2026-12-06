import { computed, reactive, ref } from "vue";
import { api, outlookMessageHref, readStorage } from "./utils.js";
import { state, toast } from "./store.js";
import { celebrate } from "./motion.js";

// Keep the browser's own list separate from the list on a signed-in private server.
const prefix = "polyflow-personal-task-";
const localTasks = reactive(new Map());
const serverTasks = ref([]);
const taskDefaults = { priority: "normal", course: "", note: "" };
export const taskSync = reactive({
  server: document.documentElement.dataset.deployment === "private",
  revision: -1, reading: false, writing: false, error: ""
});

function refreshLocalTask(key) {
  const id = key.slice(prefix.length);
  const task = readStorage(key, null);
  if (typeof task?.title === "string" && task.title.trim() && typeof task.date === "string") {
    localTasks.set(id, { ...taskDefaults, ...task, id });
  } else {
    localTasks.delete(id);
  }
}

try {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) refreshLocalTask(key);
  }
} catch {
  // A browser that blocks storage reports the failure when the user tries to save.
}

window.addEventListener("storage", (event) => {
  if (event.storageArea !== localStorage) return;
  if (event.key === null) localTasks.clear();
  else if (event.key.startsWith(prefix)) refreshLocalTask(event.key);
});

export const personalTasks = computed(() => {
  const source = taskSync.server ? serverTasks.value : localTasks.values();
  return [...source].sort((a, b) => Number(a.done) - Number(b.done) ||
    Number(!a.date) - Number(!b.date) || a.date.localeCompare(b.date) || b.createdAt - a.createdAt);
});

export const taskBusy = computed(() =>
  state.integration.loading || taskSync.writing || (taskSync.server && taskSync.revision < 0)
);

const endpoint = "./api/personal-tasks";
let pollTimer;
let enabled = false;

function acceptSnapshot(data) {
  if (!Array.isArray(data.tasks) || !Number.isSafeInteger(data.revision)) {
    throw new Error("服务器没有返回待办清单，请重新登录后刷新。");
  }
  // An older GET can finish after a write. Keep the most recent committed snapshot.
  if (taskSync.server && data.revision >= taskSync.revision) {
    serverTasks.value = data.tasks.map(task => ({ ...taskDefaults, ...task }));
    taskSync.revision = data.revision;
  }
}

function errorMessage(error) {
  return error.code === "PROXY_UNREACHABLE" ? "连不上个人服务器，请检查网络后重试。" : error.message;
}

export async function refreshPersonalTasks() {
  if (!taskSync.server || taskSync.reading) return;
  taskSync.reading = true;
  try {
    acceptSnapshot(await api(endpoint));
    taskSync.error = "";
  } catch (error) {
    taskSync.error = errorMessage(error);
  } finally {
    taskSync.reading = false;
  }
}

function refreshWhenVisible() {
  if (!document.hidden) refreshPersonalTasks();
}

export function enablePersonalTaskSync(useServer = true) {
  taskSync.server = useServer;
  if (!useServer) {
    clearInterval(pollTimer);
    window.removeEventListener("online", refreshWhenVisible);
    window.removeEventListener("focus", refreshWhenVisible);
    document.removeEventListener("visibilitychange", refreshWhenVisible);
    enabled = false;
    taskSync.revision = -1;
    taskSync.error = "";
    serverTasks.value = [];
    return;
  }
  if (!enabled) {
    pollTimer = setInterval(refreshWhenVisible, 30_000);
    window.addEventListener("online", refreshWhenVisible);
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    enabled = true;
  }
  return refreshPersonalTasks();
}

async function saveToServer(id, method, body, existingIsSuccess = false) {
  taskSync.writing = true;
  try {
    acceptSnapshot(await api(endpoint + "/" + id, { method, body }));
    taskSync.error = "";
    return true;
  } catch (error) {
    if (existingIsSuccess && error.code === "TASK_EXISTS") {
      await refreshPersonalTasks();
      if (serverTasks.value.some(task => task.id === id)) return true;
    }
    toast(errorMessage(error));
    if (error.code === "TASK_NOT_FOUND") await refreshPersonalTasks();
    return false;
  } finally {
    taskSync.writing = false;
  }
}

function saveLocally(task) {
  try {
    localStorage.setItem(prefix + task.id, JSON.stringify(task));
    localTasks.set(task.id, task);
    return true;
  } catch {
    toast("无法保存待办，请检查浏览器的存储权限和剩余空间");
    return false;
  }
}

let draft = null;

export async function addPersonalTask(title, date = "", extra = {}, requestId = "") {
  const text = title.trim();
  if (!text || taskBusy.value) return false;
  const fields = { title: text, date, ...taskDefaults, ...extra };
  if (!validTaskEdit(fields)) return false;
  if (requestId) {
    if (!/^[a-f0-9]{32}$/.test(requestId)) return false;
    if (taskSync.server) return serverTasks.value.some(task => task.id === requestId) ||
      saveToServer(requestId, "PUT", fields, true);
    refreshLocalTask(prefix + requestId);
    return localTasks.has(requestId) || saveLocally({ ...fields, id: requestId, done: false, createdAt: Date.now() });
  }
  // Retrying the same draft must not add a duplicate if the server saved it before the connection dropped.
  if (!draft || Object.entries(fields).some(([key, value]) => draft[key] !== value)) {
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");
    draft = { id, ...fields };
  }
  const saved = taskSync.server
    ? await saveToServer(draft.id, "PUT", fields)
    : saveLocally({ ...draft, done: false, createdAt: Date.now() });
  if (saved) draft = null;
  return saved;
}

function validTaskEdit(fields) {
  const valid = Object.entries(fields).length > 0 && Object.entries(fields).every(([key, value]) => {
    if (key === "priority") return ["high", "normal", "low"].includes(value);
    if (typeof value !== "string") return false;
    if (key === "course") return [...value].length <= 80;
    if (key === "note") return [...value].length <= 280;
    if (key === "sourceUrl") return value === "" || outlookMessageHref(value) === value;
    if (key === "title") return value.trim() && value.trim().length <= 240;
    if (key === "date") {
      if (value === "") return true;
      if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(value + "T00:00:00Z");
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    }
    return false;
  });
  if (!valid) toast("请检查待办的标题、日期、优先级或课程。");
  return valid;
}

export async function updatePersonalTask(id, changes) {
  if (taskBusy.value || !changes || !validTaskEdit(changes)) return false;
  const fields = { ...changes };
  if (fields.title) fields.title = fields.title.trim();
  let saved;
  if (taskSync.server) {
    saved = await saveToServer(id, "PATCH", fields);
  } else {
    refreshLocalTask(prefix + id);
    const task = localTasks.get(id);
    saved = Boolean(task && saveLocally({ ...task, ...fields }));
  }
  if (saved) toast("待办已保存修改");
  return saved;
}

export async function setTaskDone(id, done) {
  if (taskBusy.value) return;
  let saved;
  if (taskSync.server) {
    saved = await saveToServer(id, "PUT", { done });
  } else {
    refreshLocalTask(prefix + id);
    const task = localTasks.get(id);
    saved = task && saveLocally({ ...task, done });
  }
  if (!saved) return;
  if (!done) return toast("已重新打开待办");
  celebrate();
  toast("待办已完成", { tone: "success", action: { label: "撤销", run: () => setTaskDone(id, false) } });
}

export async function removePersonalTask(id) {
  if (taskBusy.value) return;
  if (taskSync.server) {
    if (!await saveToServer(id, "DELETE")) return;
  } else {
    try {
      localStorage.removeItem(prefix + id);
      localTasks.delete(id);
    } catch {
      toast("无法删除待办，请检查浏览器的存储权限");
      return;
    }
  }
  toast("已删除待办");
}
