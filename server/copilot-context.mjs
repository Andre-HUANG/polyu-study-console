// A read-only projection for Ask PolyFlow. The model receives display data and
// opaque citation IDs. Navigation targets stay in the server-side source list.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const list = value => Array.isArray(value) ? value : [];
const table = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const clip = (value, max = 320) => typeof value === "string" ? value.trim().slice(0, max) : "";
const identifier = value => typeof value === "number" && Number.isSafeInteger(value) ? String(value)
  : typeof value === "string" && value.length <= 500 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : "";
const normalize = value => value.normalize("NFKC").toLowerCase();
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const dayFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong", year:"numeric", month:"2-digit", day:"2-digit" });
const timeFormatter = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hong_Kong", hour:"2-digit", minute:"2-digit", hour12:false });
const weekdayFormatter = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Hong_Kong", weekday:"long" });
const submittedStates = new Set(["graded", "submitted", "pending_review"]);

async function stored(directory, name) {
  try { return JSON.parse(await readFile(join(directory, name), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return {}; }
}

function hkDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value)) return "";
  const date = new Date(value);
  return Number.isFinite(+date) ? dayFormatter.format(date) : "";
}

function canvasLink(value, baseUrl, courseId) {
  if (typeof value !== "string" || !value || value.length > 3500 || /[\\\u0000-\u0020]/.test(value)) return "";
  try {
    const url = new URL(value);
    if (url.origin !== new URL(baseUrl).origin || url.protocol !== "https:" || url.username || url.password) return "";
    const match = /^\/courses\/(\d+)\/(?:modules\/items\/\d+|files\/\d+(?:\/download)?|pages\/[^/]+|external_tools\/\d+)\/?$/.exec(url.pathname);
    if (!match || (courseId && /^\d+$/.test(courseId) && match[1] !== courseId)) return "";
    // Encoded separators/traversal can change the resource after decoding.
    let encoded = url.pathname;
    for (let depth = 0; encoded.includes("%"); depth++) {
      if (depth === 4 || /%(?:2f|2e|5c|3f|23|0[0-9a-f]|1[0-9a-f]|7f)/i.test(encoded)) return "";
      encoded = decodeURIComponent(encoded);
    }
    return url.origin + url.pathname;
  } catch { return ""; }
}

const segment = new Intl.Segmenter("zh", { granularity: "word" });
const noise = new Set("the of for me what do are is in a my which with can where to on how our show find list 请 帮我 什么 哪些 一下 有哪些 当前 这个 那个 这周 今天 近期 我们 这门 那门 一个 一个的".split(" "));
function keywords(question) {
  const terms = new Set();
  for (const item of segment.segment(normalize(question).slice(0, 2500))) {
    if (item.isWordLike && item.segment.length >= 2 && !noise.has(item.segment)) terms.add(item.segment);
  }
  // Bigrams also catch abbreviations/substrings within a longer translated course title.
  for (const [run] of normalize(question).slice(0, 2500).matchAll(/\p{Script=Han}{2,}/gu)) {
    for (let i = 1; i < run.length; i++) {
      const pair = run.slice(i - 1, i + 1);
      if (!noise.has(pair)) terms.add(pair);
    }
  }
  return [...terms].slice(0, 100);
}

const intentions = {
  course: /\bcourses?\b|overview|课程|哪门课|概况|概览|备考|复习/i,
  assignment: /assignments?|quizzes|homework|deadlines?|作业|测验|考试|截止|备考|复习/i,
  material: /materials?|handouts?|syllab|slides?|resources?|lectures?|课件|资料|讲义|大纲|幻灯片|备考|复习/i,
  task: /tasks?|to.do|personal|待办|清单|最该做/i,
  event: /calendar|events?|meetings?|schedule|plan|timetable|日程|日历|会议|时间表|排期|计划|安排|几点/i,
  mail: /\b(?:mail|e-?mails?|inbox)\b|邮件|邮箱|简报/i
};
const pages = {
  assignments: ["assignment","course"], materials: ["material","course"], calendar: ["event","task","assignment"],
  inbox: ["mail"], home: [], settings: []
};

function priority(record, terms, intent, pageKinds, today) {
  const title = normalize([record.title, record.titleZh, record.titleEn, record.code].filter(Boolean).join(" "));
  const course = normalize([record.course, record.courseZh, record.courseEn, record.module, record.moduleZh, record.moduleEn].filter(Boolean).join(" "));
  const detail = normalize([record.summary, record.excerpt, record.action, record.sender, record.place].filter(Boolean).join(" "));
  let score = intent.has(record.kind) ? 12 : 0;
  if (pageKinds.includes(record.kind)) score += 10;
  for (const term of terms) {
    if (title.includes(term)) score += 13;
    if (course.includes(term)) score += 11;
    if (detail.includes(term)) score += 3;
  }
  if (record.saved) score++;
  const when = hkDate(record.due || record.date || record.start);
  const days = when ? (Date.parse(when) - Date.parse(today)) / 86400000 : NaN;
  if (Number.isFinite(days) && !record.done && !record.submitted && days >= -2 && days <= 14) score += Math.max(1, 8 - Math.abs(days) / 2);
  return score;
}

function present(text, language, translations) {
  if (language === "en" && /[a-z]/i.test(text) && !/\p{Script=Han}/u.test(text)) return text;
  const pair = Object.hasOwn(translations, text) ? translations[text] : undefined;
  return clip(pair?.[language]) || text;
}

function aliases(record, key, translations) {
  const raw = record[key];
  if (!raw || !Object.hasOwn(translations, raw)) return;
  for (const [lang, suffix] of [["zh","Zh"], ["en","En"]]) {
    const value = clip(translations[raw]?.[lang]);
    if (value && value !== raw) record[key + suffix] = value;
  }
}

function bodyExcerpt(row, terms) {
  const text = clip(row.body || row.preview || row.summary, 40000);
  if (text.length <= 1000 || !terms.length) return text.slice(0, 1000);
  const normalized = text.toLowerCase();
  const hits = terms.map(term => normalized.indexOf(term)).filter(index => index >= 0);
  const start = hits.length ? Math.max(0, Math.min(...hits) - 140) : 0;
  return (start ? "…" : "") + text.slice(start, start + 1000);
}

export async function buildCopilotContext({ directory, privateMode = false, canvasBaseUrl, readSnapshot, context,
  question = "", scope = "all", currentRoute = "home", language = "zh", budget = 90_000, now = Date.now() }) {
  const study = scope !== "life", life = scope !== "study";
  // Local sessions can use their currently displayed demo/browser data. A private
  // owner's request body can never substitute or extend their authorized server snapshot.
  const local = privateMode ? {} : table(context);
  const [canvas, outlook, workspace, tasks, schedule, persistedTranslations] = await Promise.all([
    privateMode ? readSnapshot("canvas") : local,
    privateMode && life ? readSnapshot("outlook") : local,
    privateMode && study ? stored(directory, "workspace-state.json") : local,
    privateMode && life ? stored(directory, "personal-tasks.json") : { tasks: local.personalTasks || local.tasks },
    privateMode && life ? stored(directory, "personal-schedule.json") : { items: local.personalSchedule || local.schedule },
    stored(directory, "translations.json")
  ]);
  const translations = Object.assign(Object.create(null), table(local.translations), table(persistedTranslations));
  const courses = list(canvas?.courses), assignments = list(canvas?.assignments), materials = list(canvas?.materials);
  const completed = new Set(list(workspace.completed)), saved = new Set(list(workspace.saved));
  const byCourseName = new Map();
  for (const c of courses) {
    if (c?.name) byCourseName.set(c.name, identifier(c.id));
    if (c?.code) byCourseName.set(c.code, identifier(c.id));
  }
  const byId = new Map(courses.map(c => [identifier(c?.id), clip(c?.name)]));
  const courseIdFor = row => identifier(row.courseId) || byCourseName.get(row.course) || byCourseName.get(row.code) || identifier(row.course);
  const submitted = a => a.isSubmitted === true || submittedStates.has(a.submissionState);
  const attendance = a => a.category === "attendance" || /class[\s_-]*attendance|课堂出席|出席记录/i.test(a.title);
  const terms = keywords(question);
  const today = dayFormatter.format(new Date(now));
  const intent = new Set(Object.entries(intentions).filter(([, regex]) => regex.test(question)).map(([key]) => key));
  const pageKinds = scope === "page" ? pages[currentRoute] || [] : [];
  const candidates = new Map();
  const counts = {};
  if (study) Object.assign(counts, { courses:0, assignments:0, materials:0 });
  if (life) Object.assign(counts, { personalTasks:0, events:0, mails:0 });

  function add(kind, row, titleValue, details, navigation, countKey, namespace = "") {
    const recordId = identifier(row.id), title = clip(titleValue);
    if (!recordId || !title) return;
    const id = [kind, namespace, recordId].filter(Boolean).join(":");
    if (candidates.has(id)) return;
    const record = { id, kind, title };
    const englishTitle = clip(row.titleEn || row.subjectEn);
    if (englishTitle && englishTitle !== title) record.titleEn = englishTitle;
    for (const [key, value] of Object.entries(details)) if (value !== "" && value != null) record[key] = value;
    aliases(record, "title", translations);
    aliases(record, "course", translations);
    aliases(record, "module", translations);
    const course = present(record.course || "", language, translations);
    const subtitle = [course, present(record.module || "", language, translations), record.sender, record.due || record.date || record.start]
      .filter(Boolean).join(" · ").slice(0, 360);
    const displayTitle = language === "en" && /\p{Script=Han}/u.test(title) && record.titleEn
      ? record.titleEn : present(title, language, translations);
    const source = { id, kind, recordId, title:displayTitle, subtitle, course, ...navigation };
    candidates.set(id, { record, source, position:counts[countKey], score: priority(record, terms, intent, pageKinds, today) });
    counts[countKey]++;
  }

  if (study) {
    const open = new Map(), files = new Map();
    for (const a of assignments) if (a && !submitted(a) && !completed.has(a.id) && (privateMode || !a.done) && !attendance(a)) {
      const key = courseIdFor(a); open.set(key, (open.get(key) || 0) + 1);
    }
    for (const m of materials) if (m) {
      const key = courseIdFor(m); files.set(key, (files.get(key) || 0) + 1);
    }
    for (const c of courses) if (c) {
      const id = identifier(c.id);
      add("course", c, c.name, { code:clip(c.code, 60), openAssignments:open.get(id) || 0, materials:files.get(id) || 0 },
        {route:"assignments", courseId:id}, "courses");
    }
    for (const a of assignments) if (a) {
      const courseId = courseIdFor(a);
      const manual = completed.has(a.id) || (!privateMode && a.done === true);
      add("assignment", a, a.title, { course:byId.get(courseId) || clip(a.course || a.code), due:clip(a.due, 60),
        submissionState:clip(a.submissionState, 60) || "unknown", submitted:submitted(a), done:manual || submitted(a), manuallyCompleted:manual,
        category:clip(a.category, 50), summary:clip([a.summary,a.description,...list(a.requirements)].filter(v => typeof v === "string").join("\n"), 1200) },
        {route:"assignments", courseId}, "assignments");
    }
    for (const m of materials) if (m) {
      const courseId = courseIdFor(m);
      const moduleName = clip(m.moduleName || m.meta).replace(/\s*[·•]\s*Canvas\s*$/i, "").trim();
      let cachedText = "";
      if (m.id && m.source) {
        const hash = createHash("sha256").update(`${m.id}\n${m.source}`).digest("hex");
        try {
          const parsed = JSON.parse(await readFile(join(directory, "material-cache", `${hash}.json`), "utf8"));
          if (typeof parsed?.text === "string") cachedText = parsed.text;
        } catch {}
      }
      add("material", m, m.title, { course:byId.get(courseId) || clip(m.course || m.code), type:clip(m.type, 40), module:moduleName,
        saved:saved.has(m.id) || (!privateMode && m.saved === true), ...(cachedText ? { excerpt:bodyExcerpt({ body:cachedText }, terms) } : {}) },
        {route:"materials", courseId, href:canvasLink(m.source || m.href, canvasBaseUrl, courseId)}, "materials");
    }
  }
  if (life) {
    for (const t of list(tasks?.tasks)) if (t) {
      const date = hkDate(t.date);
      add("task", t, t.title, { course:clip(t.course), date, priority:clip(t.priority, 20), done:t.done === true, summary:clip(t.note, 500) },
        {route:date ? "calendar" : "home", date}, "personalTasks");
    }
    const calendarGroups = privateMode
      ? [["personal", schedule?.items], ["canvas", canvas?.events], ["outlook", outlook?.events]]
      : [["personal", schedule?.items], ["local", local.events], ["canvas", local.canvasEvents]];
    for (const [provider, events] of calendarGroups) for (const e of list(events)) if (e) {
      const date = hkDate(e.start && /^\d{4}-\d{2}-\d{2}/.test(e.start) ? e.start : e.date);
      add("event", e, e.title, {course:clip(e.course), date, start:clip(e.start || e.time, 60), end:clip(e.end, 60),
        done:e.done === true ? true : undefined, summary:clip(e.note, 500), place:clip(e.place || e.location, 160)},
        {route:"calendar", date}, "events", provider);
    }
    for (const m of list(outlook?.mails)) if (m && (m.flagged === true || m.important === true)) {
      add("mail", m, m.subject || m.title, {sender:clip(m.sender, 180), date:clip(m.receivedAt, 80), excerpt:bodyExcerpt(m, terms),
        summary:clip(Array.isArray(m.summary) ? m.summary.join(" ") : m.summary, 600), coverage:m.body ? "body" : "preview"}, {route:"inbox"}, "mails", "inbox");
    }
  }

  // Interleave equally ranked items across sources so a large library cannot
  // crowd every task and mail out of a general workspace question.
  const ordered = [...candidates.values()].sort((a,b) => b.score - a.score || a.position - b.position);
  const currentInstant = new Date(now);
  const overview = {
    today, currentTime: timeFormatter.format(currentInstant), weekday: weekdayFormatter.format(currentInstant),
    timezone:"Asia/Hong_Kong", counts, availableRecords:ordered.length
  };
  if (study && canvas?.warning) overview.canvasPartial = true;
  const limit = Math.min(90_000, Math.max(0, Number(budget) || 0));
  const records = [], sources = [];
  let used = bytes({overview, records}) + 40; // reserve room for includedRecords
  for (const { record, source } of ordered) {
    const size = bytes(record) + 1;
    if (used + size > limit) continue;
    records.push(record); sources.push(source);
    used += size;
  }
  overview.includedRecords = records.length;
  return { overview, records, sources };
}
