import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ApiError, readJson, sendJson } from "./http.mjs";
import { serializeWrite, writePrivateJson } from "./private-json.mjs";

const stateFields = ["completed", "saved", "profile", "preferences"];
const preferenceFields = ["chineseFirst", "deadlineAlerts", "conciseSummary", "autoAi", "language"];
// Both ID lists can contain 2,000 strings of 160 Unicode characters, including JSON escapes.
const maxBodyBytes = 8 * 1024 * 1024;

function invalid(message) {
  throw new ApiError(400, "INVALID_WORKSPACE_STATE", message);
}

function checkFields(object, fields) {
  if (!object || typeof object !== "object" || Array.isArray(object) ||
      Object.keys(object).some(key => !fields.includes(key))) {
    invalid("工作台状态包含无效字段。");
  }
}

function boundedText(value, max) {
  return typeof value === "string" && value.length <= 2 * max && [...value].length <= max;
}

function idList(items) {
  if (!Array.isArray(items) || items.length > 2000) invalid("每份清单最多可保存 2000 个编号。");
  const ids = new Set();
  for (const item of items) {
    if (!boundedText(item, 160) || !item.trim()) {
      invalid("每个编号必须为 1 至 160 个字符。");
    }
    ids.add(item.trim());
  }
  return [...ids];
}

function statePatch(body) {
  checkFields(body, stateFields);
  const patch = {};
  if ("completed" in body) patch.completed = idList(body.completed);
  if ("saved" in body) patch.saved = idList(body.saved);
  if ("profile" in body) {
    checkFields(body.profile, ["displayName", "subtitle"]);
    for (const [field, value] of Object.entries(body.profile)) {
      const max = field === "displayName" ? 40 : 80;
      if (!boundedText(value, max)) invalid("个人资料字段类型或长度无效。");
    }
    patch.profile = body.profile;
  }
  if ("preferences" in body) {
    checkFields(body.preferences, preferenceFields);
    if (Object.entries(body.preferences).some(([key, value]) => key === "language" ? !["zh", "en"].includes(value) : typeof value !== "boolean")) {
      invalid("偏好设置值无效。");
    }
    patch.preferences = body.preferences;
  }
  return patch;
}

async function loadState(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {
      completed: [], saved: [], profile: { displayName: "同学", subtitle: "自托管学习空间" },
      preferences: {}, updatedAt: null
    };
  }
  const { updatedAt, ...fields } = JSON.parse(raw);
  try {
    const state = statePatch(fields);
    if (Object.keys(state).length === stateFields.length && Object.keys(state.profile).length === 2 &&
        typeof updatedAt === "string" && Number.isFinite(Date.parse(updatedAt))) {
      return { ...state, updatedAt };
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
  }
  throw new Error("Invalid stored workspace state");
}

// updatedAt can be identical for two writes in the same millisecond. Tag the
// representation itself so a stale replacement can always be distinguished.
const entityTag = state => '"' + createHash("sha256").update(JSON.stringify(state)).digest("base64url") + '"';

export async function handleWorkspaceState(request, response, directory) {
  const file = join(directory, "workspace-state.json");
  if (request.method === "GET") {
    const state = await loadState(file);
    response.setHeader("ETag", entityTag(state));
    sendJson(response, 200, state);
    return;
  }
  if (!["PUT", "PATCH"].includes(request.method)) throw new ApiError(405, "METHOD_NOT_ALLOWED", "不支持这个工作台操作。");
  const patch = statePatch(await readJson(request, maxBodyBytes));
  const state = await serializeWrite(file, async () => {
    const current = await loadState(file);
    const condition = request.headers?.["if-match"];
    if (condition !== undefined && condition !== "*" && !condition.split(",").map(tag => tag.trim()).includes(entityTag(current))) {
      throw new ApiError(412, "WORKSPACE_STATE_CHANGED", "另一台设备刚刚更新了工作台，请合并后重试。");
    }
    const next = {
      ...current, ...patch,
      profile: { ...current.profile, ...patch.profile },
      preferences: { ...current.preferences, ...patch.preferences }
    };
    if (JSON.stringify(next) === JSON.stringify(current)) return current;
    next.updatedAt = new Date().toISOString();
    await writePrivateJson(file, next);
    return next;
  });
  response.setHeader("ETag", entityTag(state));
  sendJson(response, 200, state);
}
