import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, readJson, sendJson } from "./http.mjs";
import { serializeWrite, writePrivateJson } from "./private-json.mjs";

const defaults = { course: "", note: "" };
const draftFields = ["title", "date", "start", "end", ...Object.keys(defaults)];
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

async function snapshot(file) {
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    if (!Number.isSafeInteger(data.revision) || !Array.isArray(data.items)) throw new Error("Invalid schedule list");
    data.items = data.items.map(item => ({ ...defaults, ...item }));
    return data;
  } catch (error) {
    if (error.code === "ENOENT") return { revision: 0, items: [] };
    throw error;
  }
}

export function validScheduleDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000")) return false;
  const parsed = new Date(date + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export function validClockRange(start, end) {
  return typeof start === "string" && typeof end === "string" &&
    clockPattern.test(start) && clockPattern.test(end) && start < end;
}

function scheduleFields(body, creating, current = null) {
  const allowed = creating ? draftFields : [...draftFields, "done"];
  if (!body || typeof body !== "object" || Array.isArray(body) || !Object.keys(body).length ||
      Object.keys(body).some(field => !allowed.includes(field))) {
    throw new ApiError(400, "INVALID_SCHEDULE", "日程格式无效。");
  }
  const fields = { ...body };
  if (creating || "title" in fields) {
    const title = typeof fields.title === "string" ? fields.title.trim() : "";
    if (!title || title.length > 240) throw new ApiError(400, "INVALID_SCHEDULE", "请输入 1 至 240 个字符的日程名称。");
    fields.title = title;
  }
  if (creating || "date" in fields) {
    if (!validScheduleDate(fields.date)) throw new ApiError(400, "INVALID_SCHEDULE", "请输入有效的日程日期。");
  }
  if (creating || "start" in fields || "end" in fields) {
    const start = "start" in fields ? fields.start : current?.start;
    const end = "end" in fields ? fields.end : current?.end;
    if (!validClockRange(start, end)) {
      throw new ApiError(400, "INVALID_SCHEDULE", "请输入有效的起止时间（结束时间需晚于开始时间）。");
    }
  }
  if ("done" in fields && typeof fields.done !== "boolean") {
    throw new ApiError(400, "INVALID_SCHEDULE", "完成状态必须为布尔值。");
  }
  for (const [field, max] of [["course", 80], ["note", 280]]) {
    if (field in fields && (typeof fields[field] !== "string" || [...fields[field]].length > max)) {
      throw new ApiError(400, "INVALID_SCHEDULE", "课程或备注的类型或长度无效。");
    }
  }
  return fields;
}

function updateList(items, id, method, body) {
  const index = items.findIndex(item => item.id === id);
  const item = items[index];
  if (method === "DELETE") {
    if (!item) return false;
    items.splice(index, 1);
    return true;
  }
  const toggle = method === "PUT" && Object.hasOwn(body ?? {}, "done") && !Object.hasOwn(body, "title");
  if (method === "PATCH" || toggle) {
    if (!item) throw new ApiError(404, "SCHEDULE_NOT_FOUND", "这条日程已删除。");
    const changes = scheduleFields(body, false, item);
    if (Object.entries(changes).every(([field, value]) => item[field] === value)) return false;
    Object.assign(item, changes);
    return true;
  }
  const draft = scheduleFields(body, true);
  if (item) {
    if (Object.entries(draft).every(([field, value]) => item[field] === value)) return false;
    throw new ApiError(409, "SCHEDULE_EXISTS", "该日程编号已使用，请重新添加。");
  }
  if (items.length >= 2000) throw new ApiError(400, "SCHEDULE_LIMIT", "日程最多保存 2000 条，请先清理旧记录。");
  items.push({ id, ...defaults, ...draft, done: false, createdAt: Date.now() });
  return true;
}

export async function handlePersonalSchedule(request, response, dataRoot) {
  const path = request.url.split("?")[0];
  const match = /^\/api\/personal-schedule(?:\/([a-f0-9]{32}))?$/.exec(path);
  if (!match) throw new ApiError(404, "NOT_FOUND", "日程地址不存在。");
  let id = match[1];
  const file = join(dataRoot, "personal-schedule.json");
  if (!id && request.method === "GET") {
    sendJson(response, 200, await snapshot(file));
    return;
  }
  if (!id && request.method === "POST") id = randomUUID().replaceAll("-", "");
  else if (!id || !["PUT", "PATCH", "DELETE"].includes(request.method)) {
    throw new ApiError(405, "METHOD_NOT_ALLOWED", "不支持这个日程操作。");
  }
  const body = request.method === "DELETE" ? null : await readJson(request);
  const data = await serializeWrite(file, async () => {
    const current = await snapshot(file);
    if (updateList(current.items, id, request.method, body)) {
      current.revision++;
      await writePrivateJson(file, current);
    }
    return current;
  });
  sendJson(response, 200, data);
}
