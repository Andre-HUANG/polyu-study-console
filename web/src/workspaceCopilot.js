import { reactive } from "vue";

const endpoint = "./api/copilot/";
const scopes = ["all", "page", "study", "life"];

export const scopeOptions = [
  { id: "all", label: "全部工作台", icon: "layers" },
  { id: "page", label: "优先当前页面", icon: "grid" },
  { id: "study", label: "课程、作业与课件", icon: "graduation" },
  { id: "life", label: "待办、日程与邮件", icon: "calendar" }
];

export const sourceKinds = {
  course: ["课程", "graduation"], assignment: ["作业", "task"], material: ["课件", "file"],
  task: ["待办", "check"], mail: ["邮件", "mail"], event: ["日程", "calendar"]
};

const fields = {
  courses: ["id", "name", "code"],
  assignments: ["id", "courseId", "title", "titleEn", "course", "code", "category", "due", "submissionState", "isSubmitted", "summary"],
  materials: ["id", "courseId", "title", "course", "code", "type", "moduleName", "meta", "source"],
  personalTasks: ["id", "title", "date", "priority", "course", "done"],
  personalSchedule: ["id", "title", "date", "start", "end", "course", "note", "done"],
  events: ["id", "title", "course", "time", "date", "start", "end", "place"],
  mails: ["id", "subject", "sender", "receivedAt", "preview", "body", "summary", "flagged", "important"]
};

// Send bounded, explicit fields to the local connector. Browser storage, credentials,
// private HTML and unrelated mail content never enter the local request by accident.
export function projectLocalContext(state, tasks, scope, schedule = []) {
  const context = {}, names = new Set();
  const rowsByKind = {};
  if (scope !== "life") {
    Object.assign(rowsByKind, { courses: state.courses, assignments: state.assignments, materials: state.materials });
    context.completed = [...state.completed].slice(0, 2000);
    context.saved = [...state.saved].slice(0, 2000);
  }
  if (scope !== "study") {
    Object.assign(rowsByKind, {
      personalTasks: tasks,
      ...(schedule.length ? { personalSchedule: schedule } : {}),
      events: [...state.events, ...state.canvasEvents],
      mails: state.mails.filter(m => m.flagged || m.important)
    });
  }
  const encoder = new TextEncoder();
  for (const [kind, rows] of Object.entries(rowsByKind)) {
    const list = [];
    let bytes = 0;
    for (const record of rows) {
      const row = {};
      for (const key of fields[kind]) {
        let value = record[key];
        if (key === "summary" && Array.isArray(value)) value = value.join("\n");
        if (typeof value === "string") row[key] = value.slice(0, key === "body" ? 1200 : 600);
        else if (typeof value === "number" || typeof value === "boolean") row[key] = value;
      }
      bytes += encoder.encode(JSON.stringify(row)).length;
      if (bytes > 240_000) break;
      list.push(row);
      for (const text of [row.name, row.course, row.title, row.moduleName, row.meta]) if (text) names.add(text);
    }
    context[kind] = list;
  }
  context.translations = Object.create(null);
  let translationBytes = 0;
  for (const name of names) {
    const pair = state.translations?.[name];
    if (typeof pair?.en !== "string" || typeof pair?.zh !== "string") continue;
    const value = { zh: pair.zh.slice(0, 900), en: pair.en.slice(0, 900) };
    translationBytes += encoder.encode(JSON.stringify([name, value])).length;
    if (translationBytes > 200_000) break;
    context.translations[name] = value;
  }
  return context;
}

export function safeMaterialHref(href, base) {
  if (!href || !base) return "";
  try {
    const link = new URL(href), canvas = new URL(base);
    if (link.protocol !== "https:" || link.origin !== canvas.origin || link.username || link.password ||
        !/^\/courses\/[1-9]\d*\/(?:files|modules|pages)(?:\/|$)/.test(link.pathname)) return "";
    return link.href;
  } catch { return ""; }
}

export async function suggestionTaskId(messageId, index) {
  const value = new TextEncoder().encode("polyflow-copilot-task/" + messageId + "/" + index);
  const digest = await crypto.subtle.digest("SHA-256", value);
  return Array.from(new Uint8Array(digest).slice(0, 16), b => b.toString(16).padStart(2, "0")).join("");
}

export async function suggestionScheduleId(messageId, index) {
  const value = new TextEncoder().encode("polyflow-copilot-schedule/" + messageId + "/" + index);
  const digest = await crypto.subtle.digest("SHA-256", value);
  return Array.from(new Uint8Array(digest).slice(0, 16), b => b.toString(16).padStart(2, "0")).join("");
}

function uuid() { return crypto.randomUUID(); }

// A pending answer survives an uncertain write. Its stable message IDs let us
// recognize a completed PUT without asking the model or creating a second turn.
export function createConversation({ request, route, language, context, addTask, addSchedule, nextId = uuid }) {
  const model = reactive({
    revision: -1, scope: "all", messages: [], draft: "", busy: "", failure: "", notice: "", lastScheduleDate: "", pending: null
  });
  let controller;
  function apply(data) {
    if (!Number.isSafeInteger(data?.revision) || data.revision < 0 || !scopes.includes(data.scope) || !Array.isArray(data.messages)) {
      throw new Error("INVALID_COPILOT_STATE");
    }
    if (data.revision >= model.revision) {
      model.revision = data.revision;
      model.scope = data.scope;
      model.messages = data.messages;
    }
  }
  async function read() { apply(await request(endpoint + "state")); }
  async function write(messages, scope = model.scope) {
    apply(await request(endpoint + "state", { method: "PUT", body: { revision: model.revision, messages, scope } }));
  }
  function report(error, fallback) {
    if (error?.status === 409) model.failure = "conflict";
    else if (error?.status === 401) model.failure = "login";
    else if (error?.status === 429) model.failure = "limit";
    else if (["AI_NOT_CONFIGURED", "NOT_CONFIGURED"].includes(error?.code)) model.failure = "unconfigured";
    else model.failure = fallback;
  }
  async function load() {
    if (model.busy) return;
    model.busy = "load";
    try {
      await read();
      if (model.pending?.reply && model.messages.some(m => m.id === model.pending.reply.id)) {
        model.pending = null;
        model.failure = "";
      } else if (model.pending && model.revision !== model.pending.base) model.failure = "conflict";
      else if (!model.pending) model.failure = "";
    } catch (error) { report(error, "load"); }
    finally { model.busy = ""; }
  }
  async function setScope(value) {
    if (!scopes.includes(value) || value === model.scope || model.busy || model.pending || model.revision < 0) return;
    model.busy = "scope";
    model.failure = model.notice = "";
    try { await write(model.messages, value); }
    catch (error) { report(error, "settings"); }
    finally { model.busy = ""; }
  }
  async function persistTurn() {
    const turn = model.pending;
    model.busy = "save";
    if (turn.base !== model.revision) { model.failure = "conflict"; return; }
    try {
      await write([...model.messages, turn.user, turn.reply]);
      model.pending = null;
      model.failure = "";
    } catch (error) { report(error, "save"); }
  }
  async function ask(text = model.draft) {
    const question = text.trim();
    if (!question || question.length > 3000 || model.revision < 0 || model.busy || model.pending) return;
    const scope = model.scope;
    const user = { id: nextId(), role: "user", content: question, scope };
    model.pending = { base: model.revision, user, reply: null };
    model.draft = model.notice = model.failure = "";
    model.busy = "ask";
    const abort = new AbortController();
    controller = abort;
    try {
      const body = { question, scope, currentRoute: route(), language: language() };
      if (context) body.context = context(scope);
      const result = await request(endpoint + "ask", { method: "POST", body, signal: abort.signal });
      if (abort.signal.aborted) throw abort.signal.reason;
      if (!result?.answer?.trim()) throw new Error("INVALID_COPILOT_ANSWER");
      model.pending.reply = {
        id: nextId(), role: "assistant", content: result.answer, scope,
        sources: result.sources || [], suggestedTasks: result.suggestedTasks || [],
        ...(result.suggestedSchedule?.length ? { suggestedSchedule: result.suggestedSchedule } : {})
      };
      await persistTurn();
    } catch (error) {
      if (abort.signal.aborted) {
        model.pending = null;
        model.draft = question;
        model.notice = "stopped";
      } else report(error, "ask");
    } finally { controller = null; model.busy = ""; }
  }
  async function retry() {
    if (model.busy) return;
    const turn = model.pending;
    if (!turn) return load();
    const conflict = model.failure === "conflict";
    model.busy = "load";
    try {
      await read();
      if (turn.reply && model.messages.some(m => m.id === turn.reply.id)) {
        model.pending = null;
        model.failure = "";
        return;
      }
      if (turn.base !== model.revision && !conflict) { model.failure = "conflict"; return; }
      if (turn.reply && turn.base === model.revision) { await persistTurn(); return; }
    } catch (error) { report(error, "load"); return; }
    finally { model.busy = ""; }
    model.pending = null;
    await ask(turn.user.content);
  }
  async function dismissPending() {
    if (model.busy) return;
    const stale = model.failure === "conflict";
    model.draft = model.pending?.user.content || model.draft;
    model.pending = null;
    model.failure = "";
    if (stale) await load();
  }
  async function clear() {
    if (model.busy || model.revision < 0) return;
    model.busy = "clear";
    try {
      apply(await request(endpoint + "state", { method: "DELETE", body: { revision: model.revision } }));
      model.pending = null;
      model.draft = model.failure = "";
      model.notice = "cleared";
    } catch (error) { report(error, "settings"); }
    finally { model.busy = ""; }
  }
  async function addSuggestion(message, index) {
    const task = message.suggestedTasks?.[index];
    if (!task || task.added || model.busy || model.pending) return;
    model.busy = "task";
    model.failure = model.notice = "";
    try {
      const requestId = await suggestionTaskId(message.id, index);
      if (!await addTask(task.title, task.date || "", { course: task.course || "", priority: task.priority }, requestId)) return;
      // The task is persisted first. A stale transcript cannot undo a task or
      // recreate a conversation cleared on another device.
      await read();
      const current = model.messages.find(m => m.id === message.id);
      if (current?.suggestedTasks?.[index]?.title === task.title && !current.suggestedTasks[index].added) {
        const next = model.messages.map(m => m.id !== current.id ? m : { ...m,
          suggestedTasks: m.suggestedTasks.map((item, n) => n === index ? { ...item, added: true } : item) });
        await write(next);
      }
      model.notice = "added";
    } catch (error) { report(error, "task"); }
    finally { model.busy = ""; }
  }
  async function addScheduleSuggestions(message, indices) {
    const raw = Array.isArray(indices) ? indices : [indices];
    const targets = [...new Set(raw)].filter(i => Number.isInteger(i) && message.suggestedSchedule?.[i] && !message.suggestedSchedule[i].added);
    if (!targets.length || !addSchedule || model.busy || model.pending) return false;
    model.busy = "schedule";
    model.failure = model.notice = "";
    try {
      const added = new Set();
      let firstDate = "";
      for (const index of targets) {
        const item = message.suggestedSchedule[index];
        const requestId = await suggestionScheduleId(message.id, index);
        if (await addSchedule(item, requestId)) {
          added.add(index);
          if (!firstDate && item.date) firstDate = item.date;
        }
      }
      if (!added.size) return false;
      await read();
      const current = model.messages.find(m => m.id === message.id);
      if (current?.suggestedSchedule?.length) {
        const changed = current.suggestedSchedule.some((item, n) => added.has(n) && !item.added);
        if (changed) {
          const next = model.messages.map(m => m.id !== current.id ? m : { ...m,
            suggestedSchedule: m.suggestedSchedule.map((item, n) => added.has(n) ? { ...item, added: true } : item) });
          await write(next);
        }
      }
      model.lastScheduleDate = firstDate;
      model.notice = "scheduleAdded";
      return true;
    } catch (error) { report(error, "schedule"); return false; }
    finally { model.busy = ""; }
  }
  function stop() { if (model.busy === "ask") controller?.abort(); }
  return { model, load, setScope, ask, retry, clear, addSuggestion, addScheduleSuggestions, stop, dismissPending };
}
