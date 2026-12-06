import { personalSchedule } from "./personalSchedule.js";
import { personalTasks } from "./personalTasks.js";
import { isAttendance, isResolved, state, toast } from "./store.js";
import { addDays, dayKey, fromDayKey } from "./utils.js";

function escapeIcsText(val = "") {
  return String(val || "")
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function toUtcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function compactDate(ymd) {
  return String(ymd || "").replace(/-/g, "");
}

function compactClock(hhmm) {
  return String(hhmm || "09:00").replace(":", "") + "00";
}

export function buildWorkspaceIcs() {
  const nowStamp = toUtcStamp(new Date());
  const todayStr = dayKey(new Date());
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//PolyU 控制台//Smart Study Workspace//CN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:PolyU 控制台 学习与个人日程",
    "X-WR-TIMEZONE:Asia/Hong_Kong",
    "BEGIN:VTIMEZONE",
    "TZID:Asia/Hong_Kong",
    "BEGIN:STANDARD",
    "TZOFFSETFROM:+0800",
    "TZOFFSETTO:+0800",
    "TZNAME:HKT",
    "DTSTART:19700101T000000",
    "END:STANDARD",
    "END:VTIMEZONE"
  ];

  let count = 0;

  // 1. Timed Personal Schedule blocks (with 15-minute lockscreen VALARM)
  for (const b of personalSchedule.value) {
    if (b.done || b.date < todayStr) continue;
    const d = compactDate(b.date);
    lines.push(
      "BEGIN:VEVENT",
      `UID:polyflow-sched-${b.id}@polyflow.local`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART;TZID=Asia/Hong_Kong:${d}T${compactClock(b.start)}`,
      `DTEND;TZID=Asia/Hong_Kong:${d}T${compactClock(b.end)}`,
      `SUMMARY:${escapeIcsText(b.title)}`,
      `DESCRIPTION:${escapeIcsText([b.course, b.note].filter(Boolean).join(" · ") || "PolyU 控制台 个人定制日程")}`,
      "BEGIN:VALARM",
      "TRIGGER:-PT15M",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText("即将开始：" + b.title)}`,
      "END:VALARM",
      "END:VEVENT"
    );
    count++;
  }

  // 2. Undone Personal Tasks with a target date
  for (const t of personalTasks.value) {
    if (t.done || !t.due || t.due < todayStr) continue;
    const startDay = compactDate(t.due);
    const nextDay = compactDate(dayKey(addDays(fromDayKey(t.due), 1)));
    lines.push(
      "BEGIN:VEVENT",
      `UID:polyflow-task-${t.id}@polyflow.local`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART;VALUE=DATE:${startDay}`,
      `DTEND;VALUE=DATE:${nextDay}`,
      `SUMMARY:${escapeIcsText("📌 待办：" + t.title)}`,
      `DESCRIPTION:${escapeIcsText([t.course, t.note].filter(Boolean).join(" · "))}`,
      "BEGIN:VALARM",
      "TRIGGER:PT9H",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText("今日待办提醒：" + t.title)}`,
      "END:VALARM",
      "END:VEVENT"
    );
    count++;
  }

  // 3. Upcoming unresolved Canvas assignments
  const nowMs = Date.now() - 86400_000;
  for (const a of state.assignments) {
    if (!a.due || isAttendance(a) || isResolved(a)) continue;
    const dueMs = Date.parse(a.due);
    if (!Number.isFinite(dueMs) || dueMs < nowMs) continue;
    const endDate = new Date(dueMs);
    const startDate = new Date(Math.max(nowMs, dueMs - 3600_000));
    lines.push(
      "BEGIN:VEVENT",
      `UID:polyflow-assign-${a.id}@polyflow.local`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART:${toUtcStamp(startDate)}`,
      `DTEND:${toUtcStamp(endDate)}`,
      `SUMMARY:${escapeIcsText("⏰ 截止：" + a.title)}`,
      `DESCRIPTION:${escapeIcsText([a.course, a.summary].filter(Boolean).join(" — "))}`,
      "BEGIN:VALARM",
      "TRIGGER:-PT2H",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText("作业即将截止：" + a.title)}`,
      "END:VALARM",
      "END:VEVENT"
    );
    count++;
  }

  lines.push("END:VCALENDAR");
  return { ics: lines.join("\r\n") + "\r\n", count };
}

export function downloadWorkspaceIcs() {
  const { ics, count } = buildWorkspaceIcs();
  if (!count) {
    toast("当前暂无未来待办或日程可导出");
    return false;
  }
  const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `polyflow-schedule-${dayKey(new Date())}.ics`;
  document.body?.appendChild?.(a);
  a.click();
  a.remove?.();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast(`📲 已导出 ${count} 项日程与截止提醒（含系统闹钟），打开即可导入手机/Mac 日历`);
  return true;
}
