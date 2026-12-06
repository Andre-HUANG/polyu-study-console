import { createHash } from "node:crypto";
import { ApiError } from "./http.mjs";

const maxBytes = 16 * 1024 * 1024;
const invalidFeed = () => new ApiError(502, "CANVAS_CALENDAR_INVALID", "Canvas 未返回完整的 iCalendar 日历，请检查日历订阅链接。");

function checkedFeed(value, campus) {
  let url;
  try { url = new URL(value); } catch { /* handled below without disclosing the feed URL */ }
  if (!url || url.protocol !== "https:" || url.origin !== campus.origin || url.username || url.password ||
      url.hash || !/^\/feeds\/calendars\/[\w.~-]+$/.test(url.pathname)) {
    throw new ApiError(400, "CANVAS_CALENDAR_URL", "请使用学校 Canvas 日历中复制的 HTTPS Calendar Feed 地址。");
  }
  return url;
}

async function downloadFeed(url, campus) {
  const signal = AbortSignal.timeout(20_000);
  try {
    for (let i = 0; i < 4; i++) {
      const response = await fetch(url, { headers: { accept: "text/calendar, text/plain;q=0.9" }, redirect: "manual", signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (!location) throw invalidFeed();
        url = checkedFeed(new URL(location, url), campus);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if ([401, 403, 404, 410].includes(response.status)) {
          throw new ApiError(422, "CANVAS_CALENDAR_ACCESS", "学校未提供这份日历。请在 Canvas 的 Calendar Feed 里重新复制当前订阅地址。");
        }
        throw new ApiError(502, "CANVAS_CALENDAR_HTTP", `Canvas 日历暂时无法读取（HTTP ${response.status}）。`);
      }
      const chunks = [];
      let size = 0;
      if (!response.body) throw invalidFeed();
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new ApiError(502, "CANVAS_CALENDAR_TOO_LARGE", "学校日历超过单次读取上限。");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString("utf8");
    }
    throw invalidFeed();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Fetch errors can contain the complete private subscription link.
    throw new ApiError(502, "CANVAS_CALENDAR_NETWORK", "服务器连接学校日历失败，请稍后再试。");
  }
}

function readEvents(text) {
  // Unfold before splitting content lines. Never merge VALARM or VTIMEZONE fields into a VEVENT.
  const lines = text.replace(/^\uFEFF/, "").replace(/\r?\n[ \t]/g, "").trim().split(/\r?\n/);
  if (lines[0]?.toUpperCase() !== "BEGIN:VCALENDAR" || lines.at(-1)?.toUpperCase() !== "END:VCALENDAR") throw invalidFeed();
  const stack = [];
  const events = new Map();
  let event, timezone = "Asia/Hong_Kong";
  for (const line of lines) {
    const match = /^((?:[^":]|"[^"]*")*):(.*)$/.exec(line);
    if (!match) continue;
    const [, head, value] = match;
    const key = head.split(";", 1)[0].toUpperCase();
    if (key === "BEGIN") {
      stack.push(value.toUpperCase());
      if (stack.at(-1) === "VEVENT") event = {};
    } else if (key === "END") {
      if (stack.pop() !== value.toUpperCase()) throw invalidFeed();
      if (value.toUpperCase() === "VEVENT" && event) {
        if (!event.UID?.value) throw invalidFeed();
        const id = event.UID.value + "\n" + (event["RECURRENCE-ID"]?.value || "");
        const previous = events.get(id);
        const sequence = Number(event.SEQUENCE?.value || 0);
        const earlier = Number(previous?.SEQUENCE?.value || 0);
        if (!previous || sequence > earlier || (sequence === earlier && (event.DTSTAMP?.value || "") >= (previous.DTSTAMP?.value || ""))) {
          events.set(id, event);
        }
        event = null;
      }
    } else if (stack.at(-1) === "VEVENT" && ["UID","RECURRENCE-ID","SEQUENCE","DTSTAMP","STATUS","DTSTART","DTEND","SUMMARY","URL","LOCATION","RRULE"].includes(key)) {
      event[key] = { head, value };
    } else if (stack.at(-1) === "VCALENDAR" && key === "X-WR-TIMEZONE" && value) {
      timezone = value;
    }
  }
  if (stack.length) throw invalidFeed();
  return { events, timezone };
}

function unescapeText(value = "") {
  return value.replace(/\\([nN,;\\])/g, (_, c) => /n/i.test(c) ? "\n" : c).trim();
}

function localInstant(wall, timezone) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, timeZoneName: "longOffset" });
  } catch {
    throw new ApiError(502, "CANVAS_CALENDAR_TIMEZONE", "学校日历包含无法识别的时区。");
  }
  function offset(ms) {
    const part = formatter.formatToParts(ms).find((p) => p.type === "timeZoneName").value;
    const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(part);
    return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * 60_000 : 0;
  }
  // RFC 5545 uses the first occurrence of a repeated wall time and the offset
  // preceding a skipped wall time. Probe both sides of a DST transition.
  const before = offset(wall - 36 * 3_600_000);
  const after = offset(wall + 36 * 3_600_000);
  const candidates = [before, after].filter((o) => offset(wall - o) === o);
  return new Date(wall - (candidates.length ? Math.max(...candidates) : before)).toISOString();
}

function eventTime(property, timezone, deadline = false) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(property?.value || "");
  if (!m) throw invalidFeed();
  const date = m[1] + "-" + m[2] + "-" + m[3];
  const allDay = !m[4] || /;VALUE="?DATE"?(?:;|$)/i.test(property.head);
  const clock = allDay ? (deadline ? "23:59:59" : "00:00:00") : m.slice(4, 7).join(":");
  const iso = date + "T" + clock + "Z";
  const wall = Date.parse(iso);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== iso.slice(0, 19)) throw invalidFeed();
  const tzid = /;TZID=(?:"([^"]+)"|([^;]+))/i.exec(property.head);
  if (allDay && !deadline) return { value: date, allDay };
  const zone = allDay ? timezone : tzid?.[1] || tzid?.[2] || timezone;
  const value = (m[7] && !allDay) || zone.toUpperCase() === "UTC" ? new Date(wall).toISOString() : localInstant(wall, zone);
  return { value, allDay };
}

function eventLink(raw, campus) {
  let url;
  try { url = new URL(raw, campus); } catch { return null; }
  if (url.origin !== campus.origin || url.username || url.password) return null;
  // Construct a public-in-the-app navigation target, never a private feed or download URL.
  if (/^\/courses\/\d+\/(assignments|quizzes|discussion_topics)\/\d+\/?$/.test(url.pathname)) {
    return new URL(url.pathname, campus);
  }
  if (!/^\/calendar(?:\/|$)/.test(url.pathname)) return null;
  const link = new URL("/calendar", campus);
  for (const [key, pattern] of [
    ["event_id", /^(?:assignment_)?\d+$/], ["include_contexts", /^(?:course|group|user|account|course_section)_\d+$/],
    ["month", /^(?:0?[1-9]|1[0-2])$/], ["year", /^\d{4}$/]
  ]) {
    const value = url.searchParams.get(key);
    if (value && pattern.test(value)) link.searchParams.set(key, value);
  }
  if (/^#(?:assignment|calendar_event)_\d+$/.test(url.hash)) link.hash = url.hash;
  return link;
}

export async function syncCanvasCalendar(feedUrl, canvasBaseUrl) {
  let campus;
  try { campus = new URL(canvasBaseUrl); } catch { throw new ApiError(400, "CANVAS_CALENDAR_URL", "请先配置学校 Canvas 的 HTTPS 地址。"); }
  const url = checkedFeed(feedUrl, campus);
  const { events: entries, timezone } = readEvents(await downloadFeed(url, campus));
  const courses = new Map(), assignments = [], events = [];
  let recurring = false;
  for (const [uid, e] of entries) {
    if (e.STATUS?.value.toUpperCase() === "CANCELLED") continue;
    const source = eventLink(e.URL?.value, campus) || new URL("/calendar", campus);
    const courseId = /^\/courses\/(\d+)\//.exec(source.pathname)?.[1] || /^course_(\d+)$/.exec(source.searchParams.get("include_contexts"))?.[1];
    const assignmentId = /^\/courses\/\d+\/assignments\/(\d+)/.exec(source.pathname)?.[1] ||
      /^assignment_(\d+)$/.exec(source.searchParams.get("event_id"))?.[1] || /^#assignment_(\d+)$/.exec(source.hash)?.[1];
    const isAssignment = Boolean(assignmentId || /^(?:event-)?(?:sub-)?assignment[-_]/i.test(e.UID.value));
    const summary = unescapeText(e.SUMMARY?.value);
    const suffix = /\s+\[([^\[\]]+)\]$/.exec(summary);
    const course = suffix?.[1]?.slice(0, 160) || (courseId ? `课程 ${courseId}` : "Canvas 日历");
    const title = (suffix ? summary.slice(0, suffix.index) : summary).slice(0, 240) || "未命名事项";
    const id = "canvas-ical-" + createHash("sha256").update(campus.origin + "\n" + uid).digest("hex").slice(0, 32);
    const start = eventTime(e.DTSTART, timezone, isAssignment);
    recurring ||= Boolean(e.RRULE);
    const group = courseId || (suffix && course);
    if (group) courses.set(group, { id: group, name: course, code: course });
    if (isAssignment) {
      assignments.push({
        id, assignmentId: assignmentId || "", courseId: group || "", course, code: course,
        title, titleEn: title, due: start.value, dueAllDay: start.allDay,
        points: "日历未提供分值", submission: "请在 Canvas 查看", format: "请在 Canvas 查看",
        submissionState: "unknown", category: "assignment", live: true, source: source.href
      });
    } else {
      const end = e.DTEND ? eventTime(e.DTEND, timezone).value : "";
      events.push({ id, title, course, start: start.value, end, allDay: start.allDay,
        location: unescapeText(e.LOCATION?.value).slice(0, 200), source: source.href });
    }
  }
  return {
    sourceMode: "calendar", fetchedAt: new Date().toISOString(), courses: [...courses.values()], assignments, materials: [], events,
    counts: { courses: courses.size, assignments: assignments.length, materials: 0, events: events.length },
    ...(recurring && { warning: "订阅中包含重复规则，仅显示订阅明确列出的日期。" })
  };
}
