import { computed, reactive } from "vue";
import { dayKey, readStorage, writeStorage } from "./utils.js";
import { toast } from "./store.js";
import { personalSchedule, setScheduleDone } from "./personalSchedule.js";
import { personalTasks, setTaskDone } from "./personalTasks.js";

const STORAGE_KEY = "polyflow-focus-stats-v1";

function currentWeekKey() {
  const now = new Date();
  const day = (now.getDay() + 6) % 7;
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day);
  return dayKey(monday);
}

function loadInitialStats() {
  const saved = readStorage(STORAGE_KEY, null);
  const wk = currentWeekKey();
  if (!saved || saved.weekKey !== wk) {
    return { weekKey: wk, weekMinutes: 0, sessions: 0, byTopic: {} };
  }
  return {
    weekKey: wk,
    weekMinutes: Number(saved.weekMinutes) || 0,
    sessions: Number(saved.sessions) || 0,
    byTopic: saved.byTopic && typeof saved.byTopic === "object" ? saved.byTopic : {}
  };
}

export const focusState = reactive({
  running: false,
  mode: "focus", // "focus" | "break"
  durationSec: 25 * 60,
  remainingSec: 25 * 60,
  endAtMs: 0,
  topic: "",
  entryKey: "",
  popoverOpen: false,
  stats: loadInitialStats()
});

function saveStats() {
  const wk = currentWeekKey();
  if (focusState.stats.weekKey !== wk) {
    focusState.stats.weekKey = wk;
    focusState.stats.weekMinutes = 0;
    focusState.stats.sessions = 0;
    focusState.stats.byTopic = {};
  }
  writeStorage(STORAGE_KEY, {
    weekKey: focusState.stats.weekKey,
    weekMinutes: focusState.stats.weekMinutes,
    sessions: focusState.stats.sessions,
    byTopic: focusState.stats.byTopic
  });
}

function playGentleChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = [523.25, 659.25, 783.99];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const start = ctx.currentTime + i * 0.14;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.11, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.48);
    });
    setTimeout(() => ctx.close?.(), 1500);
  } catch {}
}

let tickHandle = null;

function stopInterval() {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
}

async function markLinkedEntryDone(entryKey) {
  if (!entryKey) return;
  if (entryKey.startsWith("schedule-")) {
    const id = entryKey.slice("schedule-".length);
    const blk = personalSchedule.value.find(b => b.id === id);
    if (blk && !blk.done) await setScheduleDone(id, true).catch(() => {});
  } else if (entryKey.startsWith("task-")) {
    const id = entryKey.slice("task-".length);
    const t = personalTasks.value.find(x => x.id === id);
    if (t && !t.done) await setTaskDone(id, true).catch(() => {});
  }
}

export function finishFocusSession({ early = false } = {}) {
  stopInterval();
  const elapsedSec = focusState.durationSec - focusState.remainingSec;
  const creditedMin = early ? Math.max(1, Math.round(elapsedSec / 60)) : Math.max(1, Math.round(focusState.durationSec / 60));
  const wasFocus = focusState.mode === "focus";
  const linked = focusState.entryKey;
  const label = (focusState.topic || "自主学习").trim();

  focusState.running = false;
  focusState.endAtMs = 0;

  if (wasFocus && (!early || elapsedSec >= 60)) {
    saveStats();
    focusState.stats.weekMinutes += creditedMin;
    focusState.stats.sessions += 1;
    focusState.stats.byTopic[label] = (focusState.stats.byTopic[label] || 0) + creditedMin;
    saveStats();
    if (!early && linked) markLinkedEntryDone(linked);
    playGentleChime();
    toast(`🍅 专注达成！本次记录 ${creditedMin} 分钟（本周累计 ${focusState.stats.weekMinutes} 分钟）`);
  } else if (!wasFocus && !early) {
    playGentleChime();
    toast("☕ 休息结束，准备好可以开启下一轮专注！");
  }

  // Switch ready preset
  if (wasFocus && !early) {
    focusState.mode = "break";
    focusState.durationSec = 5 * 60;
    focusState.remainingSec = 5 * 60;
  } else {
    focusState.mode = "focus";
    focusState.durationSec = 25 * 60;
    focusState.remainingSec = 25 * 60;
  }
}

function startInterval() {
  stopInterval();
  tickHandle = setInterval(() => {
    if (!focusState.running) {
      stopInterval();
      return;
    }
    const left = Math.max(0, Math.ceil((focusState.endAtMs - Date.now()) / 1000));
    focusState.remainingSec = left;
    if (left <= 0) {
      finishFocusSession({ early: false });
    }
  }, 500);
}

export function toggleFocusTimer() {
  if (focusState.running) {
    focusState.remainingSec = Math.max(0, Math.ceil((focusState.endAtMs - Date.now()) / 1000));
    focusState.running = false;
    focusState.endAtMs = 0;
    stopInterval();
  } else {
    if (focusState.remainingSec <= 0) {
      focusState.remainingSec = focusState.durationSec;
    }
    focusState.endAtMs = Date.now() + focusState.remainingSec * 1000;
    focusState.running = true;
    startInterval();
  }
}

export function selectFocusPreset(minutes, mode = "focus") {
  stopInterval();
  focusState.running = false;
  focusState.endAtMs = 0;
  focusState.mode = mode;
  focusState.durationSec = minutes * 60;
  focusState.remainingSec = minutes * 60;
}

export function startFocusForEntry({ title = "", minutes = 25, entryKey = "" } = {}) {
  stopInterval();
  focusState.mode = "focus";
  focusState.durationSec = minutes * 60;
  focusState.remainingSec = minutes * 60;
  focusState.topic = title.slice(0, 80);
  focusState.entryKey = entryKey || "";
  focusState.endAtMs = Date.now() + focusState.remainingSec * 1000;
  focusState.running = true;
  focusState.popoverOpen = false;
  startInterval();
  toast(`🍅 已开启 ${minutes} 分钟专注${title ? "：" + title : ""}`);
}

export const focusClockText = computed(() => {
  const s = Math.max(0, focusState.remainingSec);
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
});

export const focusProgress = computed(() => {
  if (!focusState.durationSec) return 0;
  return Math.min(1, Math.max(0, 1 - focusState.remainingSec / focusState.durationSec));
});
