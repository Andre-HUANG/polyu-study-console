import { addDays, dayKey, outlookMessageHref } from "./utils.js";

const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const monthName = "(?:" + months.join("|") + ")[a-z]*";
const monthThenDay = new RegExp("\\b(" + monthName + ")\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:[ ,]+(\\d{4})\\b)?", "gi");
const dayThenMonth = new RegExp("(?<!:)\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(" + monthName + ")\\b\\.?(?:[ ,]+(\\d{4})\\b)?", "gi");
const comparable = value => value.normalize("NFKC").toLowerCase().replace(/\s+/g, "").replace(/[.!?。！？]+$/u, "");

function fullDay(year, month, day) {
  const date = String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
  const stamp = new Date(date + "T00:00:00Z");
  return Number.isFinite(+stamp) && stamp.toISOString().slice(0, 10) === date && year > 0 ? date : "";
}

function deadlineDate(value, receivedAt) {
  if (!value) return "";
  const normalized = value.normalize("NFKC");
  const received = receivedAt && Number.isFinite(Date.parse(receivedAt)) ? dayKey(new Date(receivedAt)) : "";
  const dates = new Set();
  function add(year, month, day) {
    if (year) return dates.add(fullDay(Number(year), Number(month), Number(day)));
    if (!received) return dates.add("");
    const receiptYear = Number(received.slice(0, 4));
    const candidates = [receiptYear - 1, receiptYear, receiptYear + 1]
      .map(y => fullDay(y, Number(month), Number(day))).filter(Boolean)
      .map(date => ({ date, distance: Math.abs(Date.parse(date) - Date.parse(received)) }))
      .sort((a, b) => a.distance - b.distance);
    dates.add(candidates[0]?.distance < 180 * 86400000 && candidates[0].distance !== candidates[1]?.distance
      ? candidates[0].date : "");
  }

  for (const [, year, month, day] of normalized.matchAll(/(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g)) add(year, month, day);
  for (const [, year, month, day] of normalized.matchAll(/(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g)) add(year, month, day);
  for (const [, month, day, year] of normalized.matchAll(monthThenDay)) add(year, months.indexOf(month.slice(0, 3).toLowerCase()) + 1, day);
  for (const [, day, month, year] of normalized.matchAll(dayThenMonth)) add(year, months.indexOf(month.slice(0, 3).toLowerCase()) + 1, day);
  for (const [, first, second, year] of normalized.matchAll(/(?<![\d./-])(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?!\d)/g)) {
    if (Number(first) > 12) add(year, second, first);
    else if (Number(second) > 12 || first === second) add(year, first, second);
    else dates.add("");
  }
  if (!dates.size && received) {
    const offsets = new Set();
    if (/(?:今天|今日|\btoday\b)/i.test(normalized)) offsets.add(0);
    if (/(?:明天|明日|\btomorrow\b)/i.test(normalized)) offsets.add(1);
    if (/(?:后天|後天)/.test(normalized)) offsets.add(2);
    if (offsets.size === 1) return addDays(received, [...offsets][0]);
  }
  return dates.size === 1 ? [...dates][0] : "";
}

function previousDeadline(action, deadlines) {
  const title = comparable(action);
  const matches = new Set();
  for (const deadline of deadlines) {
    if (typeof deadline !== "string") continue;
    const split = deadline.indexOf(" · ");
    if (split > 0 && title === comparable(deadline.slice(0, split))) matches.add(deadline.slice(split + 3).trim());
  }
  return matches.size === 1 ? [...matches][0] : "";
}

export function mailTaskSuggestions(mail) {
  if (!mail) return [];
  const items = Array.isArray(mail.actionItems) ? mail.actionItems
    : (mail.actions || []).filter(action => typeof action === "string")
      .map(title => ({ title, deadline: previousDeadline(title, mail.deadlines || []) }));
  const url = outlookMessageHref(mail.link);
  const seen = new Set();
  const tasks = [];
  for (const item of items) {
    if (typeof item?.title !== "string") continue;
    const title = item.title.trim().slice(0, 240).replace(/[\uD800-\uDBFF]$/, "").trim();
    const key = comparable(title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const deadline = typeof item.deadline === "string" ? [...item.deadline.trim()].slice(0, 280).join("") : "";
    tasks.push({ title, deadline, date: deadlineDate(deadline, mail.receivedAt), url, mailId: mail.id });
  }
  return tasks;
}

export async function mailTaskId(task) {
  const value = new TextEncoder().encode(JSON.stringify(["polyflow-mail-task", task.mailId, comparable(task.title)]));
  const digest = await crypto.subtle.digest("SHA-256", value);
  return Array.from(new Uint8Array(digest).slice(0, 16), byte => byte.toString(16).padStart(2, "0")).join("");
}
