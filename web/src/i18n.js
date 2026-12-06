import { watch } from "vue";
import { messages } from "./messages.js";
import { api, setDateLanguage } from "./utils.js";

// Notices from the sync service and older snapshots may already be formatted.
const formats = [
  [/^(\d+) 封重点邮件未读$/, "$1 unread priority messages"],
  [/^(\d+) 门课程 · (\d+) 份资料 · (\d+) 份已收藏$/, "$1 courses · $2 resources · $3 saved"],
  [/^(\d+) 天后截止$/, "Due in $1 days"], [/^已逾期 (\d+) 天$/, "$1 days overdue"],
  [/^(\d+) 天 (\d+) 小时$/, "$1d $2h"], [/^(\d+) 小时 (\d+) 分$/, "$1h $2m"],
  [/^(\d+) 分$/, "$1 points"], [/^(\d+) 页$/, "$1 pages"],
  [/^截止倒计时 · (.+)$/, "Due in {1}"], [/^还剩 (.+)$/, "Time left: {1}"],
  [/^(.+) 截止$/, "Due {1}"], [/^还有 (\d+) 项作业没有截止日期$/, "$1 assignments have no due date"],
  [/^(.+) 同步 · (\d+) 门课$/, "Synced $1 · $2 courses"],
  [/^上次同步于 (.+) · Canvas 日历$/, "Last sync $1 · Canvas Calendar"],
  [/^上次同步于 (.+)$/, "Last sync $1"], [/^上次成功同步于 (.+)$/, "Last synced $1"],
  [/^来自 (.+?) 的重点邮件(?:，上次更新于 (.+))?。打开原邮件可查看全文。$/, "Priority mail from {1}. Open the original to read the full message."],
  [/^来自(.+?)(?:，上次更新于 (.+))?。只读，不会改动你的邮箱。$/, "Read-only mail from {1}."],
  [/^打开 (.+) 的 Canvas 主页$/, "Open {1} in Canvas"], [/^查看 (.+) 的日历$/, "View calendar for $1"],
  [/^查看 (.+) 的全部安排$/, "View agenda for $1"], [/^(.+)，(\d+) 项安排$/, "$1, $2 events"],
  [/^完成 (.+)$/, "Complete {1}"], [/^重新打开 (.+)$/, "Reopen {1}"],
  [/^已将“(.+)”标记为完成$/, "Marked “{1}” as done"], [/^已重新打开“(.+)”$/, "Reopened “{1}”"],
  [/^收藏：(.+)$/, "Bookmark {1}"], [/^取消收藏：(.+)$/, "Remove bookmark: {1}"], [/^打开资料：(.+)$/, "Open {1}"],
  [/^有 (\d+) 门课程的作业列表未能完整读取。$/, "Assignment lists were incomplete for $1 courses."],
  [/^有 (\d+) 门课程的资料未能完整读取。$/, "Materials were incomplete for $1 courses."],
  [/^其中 (\d+) 项作业沿用之前的同步记录。$/, "$1 assignments were kept from the last sync."],
  [/^(\d+) 份资料沿用之前的同步记录。$/, "$1 resources were kept from the last sync."],
  [/^Canvas 显示的期限为「(.+)」。请在作业页面确认具体时间。$/, "Canvas lists the deadline as $1. Check the assignment for the exact time."]
];

export function makeTranslator(state) {
  function lookup(raw) {
    if (typeof raw !== "string") return raw ?? "";
    const lang = state.preferences.language === "en" ? "en" : "zh";
    if (Object.hasOwn(messages, raw)) return lang === "zh" ? raw : messages[raw];
    const pair = Object.hasOwn(state.translations, raw) && state.translations[raw];
    // Canvas course and file names retain their original English spelling and capitalization.
    if (pair?.[lang]) return lang === "en" && /[A-Za-z]/.test(raw) && !/\p{Script=Han}/u.test(raw) ? raw : pair[lang];
    if (lang === "zh") return raw;
    if (!/[\u3400-\u9fff]/u.test(raw)) return raw;
    for (const [pattern, format] of formats) {
      const match = pattern.exec(raw);
      if (match) return format.replace(/\$(\d+)|\{(\d+)\}/g, (_, literal, nested) =>
        literal ? match[literal] || "" : lookup(match[nested] || ""));
    }
    const notices = raw.match(/[^。]+。/g);
    if (notices?.length > 1 && notices.join("") === raw) return notices.map(lookup).join(" ");
    return raw;
  }
  const singular = { assignments: "assignment", courses: "course", files: "file", resources: "resource", tasks: "task",
    dates: "date", messages: "message", emails: "email", items: "item", events: "event", days: "day", points: "point",
    "personal tasks": "personal task", "priority messages": "priority message", "unread priority messages": "unread priority message" };
  function quantity(text) {
    return text.replace(/\b1 (assignments|courses|files|resources|personal tasks|tasks|dates|unread priority messages|priority messages|messages|emails|items|events|days|points)\b/g,
      (_, unit) => "1 " + singular[unit]);
  }
  return (raw, ...args) => {
    const text = lookup(raw);
    const result = args.length ? String(text).replace(/\{(\d+)\}/g, (marker, id) =>
      Number(id) < args.length ? String(lookup(args[id])) : marker) : text;
    if (state.preferences.language !== "en" || typeof result !== "string" || (!args.length && result === raw)) return result;
    if (args.length === 1 && args[0] === 1 && Object.hasOwn(singular, result)) return singular[result];
    return quantity(result);
  };
}

export function translationTexts(state, tasks) {
  const texts = new Set();
  function add(value) {
    if (typeof value === "string" && value.trim() && [...value].length <= 300) texts.add(value);
  }
  for (const c of state.courses) add(c.name);
  for (const a of state.assignments) { add(a.title); add(a.course); }
  for (const m of state.materials) {
    add(m.title); add(m.course); add(m.moduleName);
    if (m.meta) add(m.meta.replace(/\s*[·•]\s*Canvas\s*$/i, "").trim());
  }
  for (const t of tasks) { add(t.title); add(t.course); }
  return [...texts];
}

export function searchableText(cache, raw) {
  if (!raw) return "";
  const pair = Object.hasOwn(cache, raw) && cache[raw];
  return [raw, pair?.zh, pair?.en].filter(Boolean).join(" ");
}

export function initializeLanguage(app, state, tasks) {
  const translate = makeTranslator(state);
  app.config.globalProperties.$t = translate;
  setDateLanguage(() => state.preferences.language);
  watch(() => state.app?.name || "PolyU 控制台", name => { document.title = name; }, { immediate: true });
  watch(() => state.preferences.language, lang => {
    document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
  }, { immediate: true, flush: "sync" });

  let running = false;
  let initialized = false;
  let retry = 0;
  let timer;
  async function fillCache() {
    if (running || !state.integration.reachable) return;
    running = true;
    try {
      if (!initialized) {
        const reply = await api("./api/translations");
        state.translations = Object.assign(Object.create(null), reply.items);
        initialized = true;
      }
      if (!state.integration.ai.configured) return;
      for (;;) {
        const texts = translationTexts(state, tasks.value).filter(text => !Object.hasOwn(state.translations, text)).slice(0, 50);
        if (!texts.length) break;
        const result = await api("./api/ai/translate-batch", { method: "POST", body: { texts } });
        if (texts.some(text => !Object.hasOwn(result.items, text))) throw new Error("Incomplete translation cache");
        state.translations = Object.assign(Object.create(null), state.translations, result.items);
      }
      retry = 0;
    } catch {
      // Keep originals visible offline. A transient failure or rate limit retries in the background.
      retry = Math.min(300_000, retry ? retry * 2 : 60_000);
      clearTimeout(timer);
      timer = setTimeout(fillCache, retry);
    } finally { running = false; }
  }
  watch(() => [state.integration.reachable, state.integration.ai.configured, translationTexts(state, tasks.value)],
    () => { clearTimeout(timer); timer = setTimeout(fillCache, 180); }, { immediate: true });
}
