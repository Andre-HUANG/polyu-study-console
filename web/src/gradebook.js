import { computed, reactive } from "vue";
import { api, readStorage, writeStorage } from "./utils.js";
import { privateServer, state, toast } from "./store.js";

const STORAGE_KEY = "polyflow-gradebook-v1";

// Official PolyU 4.3 Grade Point scale (A+ = 4.3, A = 4.0, A- = 3.7 ...) and Standard 4.0 scale.
export const GRADE_SCALES = {
  polyu43: {
    id: "polyu43",
    label: "港理工 PolyU 4.3 制",
    maxGpa: 4.3,
    bands: [
      { letter: "A+", min: 90, gp: 4.3 },
      { letter: "A", min: 85, gp: 4.0 },
      { letter: "A-", min: 80, gp: 3.7 },
      { letter: "B+", min: 75, gp: 3.3 },
      { letter: "B", min: 70, gp: 3.0 },
      { letter: "B-", min: 65, gp: 2.7 },
      { letter: "C+", min: 60, gp: 2.3 },
      { letter: "C", min: 55, gp: 2.0 },
      { letter: "C-", min: 50, gp: 1.7 },
      { letter: "D+", min: 45, gp: 1.3 },
      { letter: "D", min: 40, gp: 1.0 },
      { letter: "F", min: 0, gp: 0.0 }
    ]
  },
  std40: {
    id: "std40",
    label: "通用 4.0 制",
    maxGpa: 4.0,
    bands: [
      { letter: "A", min: 90, gp: 4.0 },
      { letter: "A-", min: 85, gp: 3.7 },
      { letter: "B+", min: 80, gp: 3.3 },
      { letter: "B", min: 75, gp: 3.0 },
      { letter: "B-", min: 70, gp: 2.7 },
      { letter: "C+", min: 65, gp: 2.3 },
      { letter: "C", min: 60, gp: 2.0 },
      { letter: "D", min: 50, gp: 1.0 },
      { letter: "F", min: 0, gp: 0.0 }
    ]
  }
};

export function gradeForScore(percent, scaleId = "polyu43") {
  const scale = GRADE_SCALES[scaleId] || GRADE_SCALES.polyu43;
  if (!Number.isFinite(percent)) return null;
  const clamped = Math.max(0, percent);
  return scale.bands.find(b => clamped + 1e-9 >= b.min) || scale.bands.at(-1);
}

export function evaluateCoursePlan(plan, scaleId = "polyu43") {
  const scale = GRADE_SCALES[scaleId] || GRADE_SCALES.polyu43;
  const items = Array.isArray(plan?.items) ? plan.items : [];
  let totalWeight = 0;
  let gradedWeight = 0;
  let earnedWeighted = 0;
  let gradedCount = 0;

  const evaluatedItems = items.map(item => {
    const weight = Math.max(0, Number(item.weight) || 0);
    const maxScore = Math.max(0.01, Number(item.maxScore) || 100);
    totalWeight += weight;
    const hasScore = item.score !== null && item.score !== "" && item.score !== undefined && Number.isFinite(Number(item.score));
    if (!hasScore) {
      return { ...item, weight, maxScore, hasScore: false, percent: null, weightedPoints: null };
    }
    const numScore = Math.max(0, Number(item.score));
    const percent = (numScore / maxScore) * 100;
    const weightedPoints = (percent * weight) / 100;
    gradedWeight += weight;
    earnedWeighted += weightedPoints;
    gradedCount++;
    return {
      ...item,
      score: numScore,
      weight,
      maxScore,
      hasScore: true,
      percent: Math.round(percent * 10) / 10,
      weightedPoints: Math.round(weightedPoints * 100) / 100
    };
  });

  totalWeight = Math.round(totalWeight * 100) / 100;
  gradedWeight = Math.round(gradedWeight * 100) / 100;
  earnedWeighted = Math.round(earnedWeighted * 100) / 100;
  const remainingWeight = Math.max(0, Math.round((Math.max(100, totalWeight) - gradedWeight) * 100) / 100);
  const currentPercent = gradedWeight > 0 ? Math.round((earnedWeighted / gradedWeight) * 1000) / 10 : null;
  const currentBand = currentPercent !== null ? gradeForScore(currentPercent, scaleId) : null;
  const maxPossibleTotal = Math.round((earnedWeighted + remainingWeight) * 100) / 100;
  const maxPossibleBand = gradeForScore(maxPossibleTotal, scaleId);

  const targetLetter = scale.bands.some(b => b.letter === plan?.targetGrade) ? plan.targetGrade : scale.bands[1].letter;
  const targetBand = scale.bands.find(b => b.letter === targetLetter) || scale.bands[1];
  let requiredRemainingPercent = null;
  let targetStatus = "pending"; // "achieved" | "reachable" | "stretch" | "impossible" | "pending"

  if (remainingWeight <= 0 && gradedWeight > 0) {
    requiredRemainingPercent = 0;
    targetStatus = earnedWeighted + 1e-9 >= targetBand.min ? "achieved" : "impossible";
  } else if (gradedWeight <= 0) {
    requiredRemainingPercent = targetBand.min;
    targetStatus = "pending";
  } else if (remainingWeight > 0) {
    const neededWeighted = targetBand.min - earnedWeighted;
    if (neededWeighted <= 0) {
      requiredRemainingPercent = 0;
      targetStatus = "achieved";
    } else {
      requiredRemainingPercent = Math.round((neededWeighted / remainingWeight) * 1000) / 10;
      if (requiredRemainingPercent > 100) targetStatus = "impossible";
      else if (requiredRemainingPercent >= 85) targetStatus = "stretch";
      else targetStatus = "reachable";
    }
  }

  return {
    ...plan,
    items: evaluatedItems,
    totalWeight,
    gradedWeight,
    remainingWeight,
    earnedWeighted,
    gradedCount,
    currentPercent,
    currentBand,
    maxPossibleTotal,
    maxPossibleBand,
    targetBand,
    requiredRemainingPercent,
    targetStatus
  };
}

export function isNonCreditCourseTitle(name = "", code = "") {
  return /academic integrity|it security|online tutorial|extracurricular|orientation|\bclc\b|understanding china|uchksar|polyu1002|认识中国|香港特别行政区|学术诚信|课外课程|安全在线培训/i.test(`${name} ${code}`);
}

const initialLocal = readStorage(STORAGE_KEY, { scale: "polyu43", courses: [] });

export const gradebook = reactive({
  revision: -1,
  scale: initialLocal?.scale === "std40" ? "std40" : "polyu43",
  courses: Array.isArray(initialLocal?.courses) ? initialLocal.courses : [],
  loading: false,
  saving: false,
  syncingCanvas: false,
  loaded: !privateServer,
  error: ""
});

function persistLocal() {
  writeStorage(STORAGE_KEY, { scale: gradebook.scale, courses: gradebook.courses });
}

let saveQueue = Promise.resolve();

export async function loadGradebook() {
  if (!privateServer) {
    gradebook.loaded = true;
    return;
  }
  if (gradebook.loading) return;
  gradebook.loading = true;
  try {
    const data = await api("./api/gradebook");
    if (Number.isSafeInteger(data?.revision) && data.revision >= gradebook.revision) {
      gradebook.revision = data.revision;
      gradebook.scale = data.scale === "std40" ? "std40" : "polyu43";
      gradebook.courses = Array.isArray(data.courses) ? data.courses : [];
      persistLocal();
    }
    gradebook.loaded = true;
    gradebook.error = "";
  } catch (error) {
    gradebook.error = error?.message || "暂时无法读取服务器算分表。";
  } finally {
    gradebook.loading = false;
  }
}

export function saveGradebook() {
  persistLocal();
  if (!privateServer) return Promise.resolve(true);
  saveQueue = saveQueue.catch(() => {}).then(async () => {
    if (gradebook.revision < 0) await loadGradebook();
    if (gradebook.revision < 0) return false;
    gradebook.saving = true;
    try {
      const payload = {
        revision: gradebook.revision,
        scale: gradebook.scale,
        courses: gradebook.courses
      };
      const saved = await api("./api/gradebook", { method: "PUT", body: payload });
      gradebook.revision = saved.revision;
      gradebook.scale = saved.scale;
      gradebook.courses = saved.courses;
      gradebook.error = "";
      persistLocal();
      return true;
    } catch (error) {
      if (error?.status === 409) {
        await loadGradebook();
        toast("已同步其他设备上的最新算分表");
      } else {
        gradebook.error = error?.message || "保存失败，请重试。";
        toast(gradebook.error);
      }
      return false;
    } finally {
      gradebook.saving = false;
    }
  });
  return saveQueue;
}

export async function syncGradesFromCanvas({ silent = false } = {}) {
  if (gradebook.syncingCanvas) return false;
  gradebook.syncingCanvas = true;
  try {
    const res = await api("./api/gradebook/sync-canvas", { method: "POST", body: {} });
    if (Number.isSafeInteger(res?.revision)) {
      gradebook.revision = res.revision;
      gradebook.scale = res.scale === "std40" ? "std40" : "polyu43";
      gradebook.courses = Array.isArray(res.courses) ? res.courses : [];
      persistLocal();
    }
    if (!silent) {
      const cnt = Number(res?.gradedItemsCount) || 0;
      toast(cnt > 0 ? `已从 Canvas 同步最新成绩（更新 ${cnt} 项已出分考核）` : "已从 Canvas 同步各科作业与测验结构");
    }
    return true;
  } catch (error) {
    if (!silent) toast(error?.message || "暂时无法从 Canvas 同步成绩，请先在设置页填写学校账号。");
    return false;
  } finally {
    gradebook.syncingCanvas = false;
  }
}

export function ensureSyncedCoursesInGradebook() {
  let added = false;
  const byKey = new Map(gradebook.courses.map(c => [c.courseKey, c]));
  for (const c of state.courses) {
    const key = String(c.id || c.name || "").trim();
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      if (c.name && existing.name !== c.name) existing.name = c.name;
      if (c.code && !existing.code) existing.code = c.code;
      continue;
    }
    const nonCredit = isNonCreditCourseTitle(c.name, c.code || "");
    const created = {
      courseKey: key,
      name: c.name || key,
      code: c.code || "",
      credits: nonCredit ? 0 : 3,
      includeGpa: !nonCredit,
      targetGrade: "A",
      items: [
        { id: crypto.randomUUID().slice(0, 12), title: "平时作业 / 小组项目", weight: 50, score: null, maxScore: 100 },
        { id: crypto.randomUUID().slice(0, 12), title: "期末考试 / 期末报告", weight: 50, score: null, maxScore: 100 }
      ]
    };
    gradebook.courses.push(created);
    byKey.set(key, created);
    added = true;
  }
  if (added) persistLocal();
  return added;
}

export const evaluatedCourses = computed(() => {
  const list = gradebook.courses.map(c => evaluateCoursePlan(c, gradebook.scale));
  return list.slice().sort((a, b) => {
    // 1. Credit-bearing GPA courses before Pass/Fail non-GPA modules
    const aGpa = a.includeGpa && a.credits > 0 ? 1 : 0;
    const bGpa = b.includeGpa && b.credits > 0 ? 1 : 0;
    if (aGpa !== bGpa) return bGpa - aGpa;
    // 2. Courses with graded scores first so active results stand out immediately
    const aHas = a.gradedCount > 0 ? 1 : 0;
    const bHas = b.gradedCount > 0 ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    return 0;
  });
});

export const gpaSummary = computed(() => {
  const scale = GRADE_SCALES[gradebook.scale] || GRADE_SCALES.polyu43;
  let totalCredits = 0;
  let activeCredits = 0;
  let qualityPoints = 0;
  let targetQualityPoints = 0;
  let targetCredits = 0;
  let gradedCourseCount = 0;

  for (const c of evaluatedCourses.value) {
    const cr = Math.max(0, Number(c.credits) || 0);
    if (!c.includeGpa || cr <= 0) continue;
    totalCredits += cr;
    if (c.targetBand) {
      targetCredits += cr;
      targetQualityPoints += c.targetBand.gp * cr;
    }
    if (c.currentBand) {
      activeCredits += cr;
      qualityPoints += c.currentBand.gp * cr;
      gradedCourseCount++;
    }
  }

  return {
    maxGpa: scale.maxGpa,
    scaleLabel: scale.label,
    totalCredits: Math.round(totalCredits * 10) / 10,
    activeCredits: Math.round(activeCredits * 10) / 10,
    gradedCourseCount,
    projectedGpa: activeCredits > 0 ? (qualityPoints / activeCredits).toFixed(2) : null,
    targetGpa: targetCredits > 0 ? (targetQualityPoints / targetCredits).toFixed(2) : null
  };
});
