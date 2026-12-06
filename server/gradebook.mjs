import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, readJson, sendJson } from "./http.mjs";
import { serializeWrite, writePrivateJson } from "./private-json.mjs";

const scales = new Set(["polyu43", "std40"]);
const validTargets = new Set(["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D"]);
const validStatuses = new Set(["", "graded", "submitted", "unsubmitted"]);

export function isNonCreditTitle(name = "", code = "") {
  const combined = `${name} ${code}`;
  return /academic integrity|it security|online tutorial|extracurricular|orientation|\bclc\b|understanding china|uchksar|polyu1002|认识中国|香港特别行政区|学术诚信|课外课程|安全在线培训/i.test(combined);
}

function invalid(message = "成绩算分数据格式无效。") {
  throw new ApiError(400, "INVALID_GRADEBOOK", message);
}

function cleanText(value, max, allowEmpty = true) {
  if (typeof value !== "string") invalid();
  const trimmed = value.trim();
  if ((!allowEmpty && !trimmed) || [...trimmed].length > max) invalid();
  return trimmed;
}

function cleanNumber(value, min, max, allowNull = false) {
  if (allowNull && (value === null || value === "" || value === undefined)) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) invalid();
  return Math.round(num * 1000) / 1000;
}

function validateItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
  const id = cleanText(raw.id, 120, false);
  const title = cleanText(raw.title, 200, false);
  const weight = cleanNumber(raw.weight ?? 0, 0, 100, false);
  const score = cleanNumber(raw.score, 0, 10000, true);
  const maxScore = cleanNumber(raw.maxScore ?? 100, 0.01, 10000, false);
  if (score !== null && score > maxScore * 1.5) invalid("单项得分超出合理满分范围。");
  const rawStatus = typeof raw.status === "string" ? raw.status.trim() : "";
  const status = validStatuses.has(rawStatus) ? rawStatus : "";
  return status ? { id, title, weight, score, maxScore, status } : { id, title, weight, score, maxScore };
}

function validateCoursePlan(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
  const courseKey = cleanText(raw.courseKey, 160, false);
  const name = cleanText(raw.name, 200, false);
  const code = cleanText(raw.code || "", 60, true);
  const credits = cleanNumber(raw.credits ?? 3, 0, 20, false);
  const includeGpa = raw.includeGpa !== false;
  const targetGrade = validTargets.has(raw.targetGrade) ? raw.targetGrade : "A";
  const canvasCurrentScore = cleanNumber(raw.canvasCurrentScore, 0, 200, true);
  if (!Array.isArray(raw.items) || raw.items.length > 60) invalid("每门课最多添加 60 个评分项。");
  const seen = new Set();
  const items = raw.items.map(item => {
    const clean = validateItem(item);
    if (seen.has(clean.id)) invalid("评分项编号重复。");
    seen.add(clean.id);
    return clean;
  });
  return {
    courseKey,
    name,
    code,
    credits,
    includeGpa,
    targetGrade,
    ...(canvasCurrentScore !== null ? { canvasCurrentScore } : {}),
    items
  };
}

function validatePayload(body, requireRevision = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
  if (requireRevision && (!Number.isSafeInteger(body.revision) || body.revision < 0)) {
    invalid("保存算分表时需要提供当前版本号。");
  }
  const scale = scales.has(body.scale) ? body.scale : "polyu43";
  if (!Array.isArray(body.courses) || body.courses.length > 80) invalid();
  const keys = new Set();
  const courses = body.courses.map(course => {
    const clean = validateCoursePlan(course);
    if (keys.has(clean.courseKey)) invalid("课程算分项重复。");
    keys.add(clean.courseKey);
    return clean;
  });
  return { scale, courses };
}

function isUntouchedPlaceholder(items) {
  return (
    Array.isArray(items) &&
    items.length === 2 &&
    items.every(it => it.score === null && /平时作业|期末考试|期末考核/.test(it.title || ""))
  );
}

function mergeCanvasCourses(existingCourses, remoteCourses) {
  const merged = existingCourses.map(c => ({ ...c, items: c.items.map(it => ({ ...it })) }));
  const byKey = new Map(merged.map(c => [c.courseKey, c]));

  for (const remote of remoteCourses) {
    const key = String(remote.courseKey || "").trim();
    if (!key) continue;
    const nonCredit = isNonCreditTitle(remote.name, remote.code);
    let target = byKey.get(key);
    if (!target && remote.code) {
      target = merged.find(c => c.code && c.code === remote.code);
    }

    const incomingItems = Array.isArray(remote.items) ? remote.items : [];
    const defaultFallback = [
      { id: randomUUID().slice(0, 12), title: "平时作业 / 小组项目", weight: 50, score: null, maxScore: 100 },
      { id: randomUUID().slice(0, 12), title: "期末考试 / 期末报告", weight: 50, score: null, maxScore: 100 }
    ];

    if (!target) {
      const created = validateCoursePlan({
        courseKey: key,
        name: remote.name || key,
        code: remote.code || "",
        credits: nonCredit ? 0 : 3,
        includeGpa: !nonCredit,
        targetGrade: "A",
        canvasCurrentScore: remote.canvasCurrentScore ?? null,
        items: incomingItems.length ? incomingItems : defaultFallback
      });
      merged.push(created);
      byKey.set(created.courseKey, created);
      continue;
    }

    if (remote.code && !target.code) target.code = remote.code;
    if (remote.canvasCurrentScore !== null && remote.canvasCurrentScore !== undefined) {
      target.canvasCurrentScore = remote.canvasCurrentScore;
    }

    const placeholder = isUntouchedPlaceholder(target.items);
    if (placeholder && nonCredit) {
      target.credits = 0;
      target.includeGpa = false;
    }

    if (!incomingItems.length) continue;

    if (placeholder) {
      target.items = incomingItems.map(validateItem);
    } else {
      const existingById = new Map(target.items.map(it => [it.id, it]));
      const existingByTitle = new Map(target.items.map(it => [it.title.trim().toLowerCase(), it]));
      for (const inc of incomingItems) {
        const match = existingById.get(inc.id) || existingByTitle.get(inc.title.trim().toLowerCase());
        if (match) {
          match.id = inc.id;
          if (inc.score !== null && inc.score !== undefined) {
            match.score = inc.score;
          }
          if (inc.maxScore > 0) match.maxScore = inc.maxScore;
          if (inc.status) match.status = inc.status;
        } else if (target.items.length < 60) {
          target.items.push(validateItem({ ...inc, weight: 0 }));
        }
      }
    }
  }

  return merged.slice(0, 80);
}

export function createGradebook({ directory, schoolLogin = null }) {
  const file = join(directory, "gradebook.json");

  async function readState() {
    let raw;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { revision: 0, scale: "polyu43", courses: [] };
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!Number.isSafeInteger(parsed?.revision) || parsed.revision < 1) {
      throw new Error("Invalid stored gradebook revision");
    }
    const clean = validatePayload(parsed, false);
    return { revision: parsed.revision, ...clean, updatedAt: parsed.updatedAt || null };
  }

  async function saveState(input) {
    const clean = validatePayload(input, true);
    return serializeWrite(file, async () => {
      const current = await readState();
      if (input.revision !== current.revision) {
        throw new ApiError(409, "GRADEBOOK_CONFLICT", "另一台设备刚刚更新了成绩算分表，已载入最新数据。");
      }
      const next = {
        revision: current.revision + 1,
        scale: clean.scale,
        courses: clean.courses,
        updatedAt: new Date().toISOString()
      };
      await writePrivateJson(file, next);
      return next;
    });
  }

  async function syncFromCanvas() {
    if (!schoolLogin) {
      throw new ApiError(409, "SCHOOL_LOGIN_UNCONFIGURED", "尚未启用 Python 学校账号自动登录模块。");
    }
    const remote = await schoolLogin.fetchGrades();
    return serializeWrite(file, async () => {
      const current = await readState();
      const mergedCourses = mergeCanvasCourses(current.courses, remote.courses);
      const clean = validatePayload({ scale: current.scale, courses: mergedCourses }, false);
      const next = {
        revision: current.revision + 1,
        scale: clean.scale,
        courses: clean.courses,
        updatedAt: new Date().toISOString()
      };
      await writePrivateJson(file, next);
      return {
        ...next,
        syncedCourseCount: remote.courses.length,
        gradedItemsCount: remote.gradedItemsCount
      };
    });
  }

  async function handle(req, res, path) {
    if (path === "/api/gradebook/sync-canvas" && req.method === "POST") {
      await readJson(req, 4096).catch(() => ({}));
      sendJson(res, 200, await syncFromCanvas());
      return true;
    }
    if (path !== "/api/gradebook") return false;
    if (req.method === "GET") {
      sendJson(res, 200, await readState());
      return true;
    }
    if (req.method === "PUT") {
      const body = await readJson(req, 2 * 1024 * 1024);
      sendJson(res, 200, await saveState(body));
      return true;
    }
    throw new ApiError(405, "METHOD_NOT_ALLOWED", "不支持此成绩算分操作。");
  }

  return { handle, readState, syncFromCanvas };
}
