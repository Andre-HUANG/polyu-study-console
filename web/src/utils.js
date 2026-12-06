const TZ = "Asia/Hong_Kong";

let currentLanguage = () => "zh";
export function setDateLanguage(getLanguage) { currentLanguage = getLanguage; }
const formats = {
  full: { month: "long", day: "numeric", weekday: "long" },
  short: { month: "short", day: "numeric" }, month: { month: "short" }, weekday: { weekday: "short" },
  time: { hour: "2-digit", minute: "2-digit", hour12: false }, monthTitle: { year: "numeric", month: "long" }
};
const formatters = new Map();
export const fmt = Object.fromEntries(Object.entries(formats).map(([key, options]) => [key, {
  format(date) {
    const locale = currentLanguage() === "en" ? "en-GB" : "zh-CN";
    const id = locale + key;
    if (!formatters.has(id)) formatters.set(id, new Intl.DateTimeFormat(locale, { timeZone: TZ, ...options }));
    return formatters.get(id).format(date);
  }
}]));

/** Calendar parts of a date in Hong Kong time. */
export function hkParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false, weekday: "short"
  }).formatToParts(new Date(date));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { y: Number(get("year")), m: Number(get("month")), d: Number(get("day")), h: Number(get("hour")) % 24, wd };
}

/** Day key (YYYY-MM-DD) in HKT. */
export function dayKey(date) {
  const { y, m, d } = hkParts(date);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Midnight HKT for a day key, as Date. */
export function fromDayKey(key) {
  return new Date(`${key}T00:00:00+08:00`);
}

export function addDays(key, n) {
  const date = fromDayKey(key);
  date.setUTCDate(date.getUTCDate() + n);
  return dayKey(date);
}

export function daysUntil(iso) {
  if (!iso) return Infinity;
  return Math.round((fromDayKey(dayKey(iso)) - fromDayKey(dayKey(new Date()))) / 86400000);
}

export function dueLabel(iso) {
  if (!iso) return "无截止时间";
  const d = daysUntil(iso);
  if (d < 0) return `已逾期 ${-d} 天`;
  if (d === 0) return "今天截止";
  if (d === 1) return "明天截止";
  if (d <= 7) return `${d} 天后截止`;
  return `${fmt.short.format(new Date(iso))} 截止`;
}

export function relativeDay(iso) {
  if (!iso) return "待定";
  const d = daysUntil(iso);
  if (d === 0) return "今天";
  if (d === 1) return "明天";
  if (d === -1) return "昨天";
  if (d > 1 && d < 7) return fmt.weekday.format(new Date(iso));
  return fmt.short.format(new Date(iso));
}

export function dateTime(iso, allDay = false) {
  if (!iso) return "无截止时间";
  const date = new Date(iso);
  return allDay ? fmt.short.format(date) : `${fmt.short.format(date)} ${fmt.time.format(date)}`;
}

export function countdown(iso) {
  if (!iso) return null;
  const ms = new Date(iso) - Date.now();
  if (ms <= 0) return { text: "已过截止时间", overdue: true };
  const hours = Math.floor(ms / 3600000);
  const days = Math.floor(hours / 24);
  if (days >= 1) return { text: `${days} 天 ${hours % 24} 小时`, days, hours: hours % 24 };
  const minutes = Math.floor((ms % 3600000) / 60000);
  return { text: `${hours} 小时 ${minutes} 分`, days: 0, hours };
}

export function greeting() {
  const h = hkParts().h;
  if (h < 5) return "夜深了";
  if (h < 12) return "早上好";
  if (h < 18) return "下午好";
  return "晚上好";
}

const COURSE_HUES = ["#2563eb", "#0d9488", "#7c3aed", "#db2777", "#ea580c", "#0284c7", "#4f46e5", "#059669", "#b45309", "#be123c"];
const courseIndex = new Map();
export function courseColor(name = "") {
  if (!name) return "#64748b";
  if (!courseIndex.has(name)) {
    let hash = 0;
    for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    const start = hash % COURSE_HUES.length;
    const used = new Set(courseIndex.values());
    const color = COURSE_HUES.map((_, i) => COURSE_HUES[(start + i) % COURSE_HUES.length]).find(hue => !used.has(hue));
    courseIndex.set(name, color || COURSE_HUES[start]);
  }
  return courseIndex.get(name);
}

export function readStorage(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage may be unavailable */
  }
}

export async function api(path, { method = "GET", body, headers = {}, withHeaders = false, signal } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method, signal,
      cache: "no-store",
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (cause) {
    if (signal?.aborted) throw signal.reason || cause;
    const error = new Error(document.documentElement.dataset.deployment === "private"
      ? "暂时连不上个人服务器，请检查网络后重试。"
      : "连不上本地服务。请用“启动 PolyU 控制台”或 npm start 启动后再试。");
    error.code = "PROXY_UNREACHABLE";
    throw error;
  }
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    const error = new Error(data.message || `请求失败（HTTP ${response.status}）`);
    error.code = data.code;
    error.status = response.status;
    throw error;
  }
  return withHeaders ? { data, headers: response.headers } : data;
}

export function outlookMessageHref(value) {
  if (typeof value !== "string" || value.length > 4000) return "";
  try {
    const url = new URL(value);
    const outlook = ["outlook.office.com", "outlook.office365.com", "outlook.cloud.microsoft"];
    return url.protocol === "https:" && outlook.includes(url.hostname) && !url.port && !url.username && !url.password
      ? url.href : "";
  } catch {
    return "";
  }
}

