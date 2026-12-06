import { computed } from "vue";
import { agendaEvents, isAttendance, isResolved, isSubmitted, state } from "./store.js";
import { personalTasks, setTaskDone } from "./personalTasks.js";
import { personalSchedule, setScheduleDone } from "./personalSchedule.js";
import { courseColor, dayKey, fmt, outlookMessageHref } from "./utils.js";

// All agenda surfaces use the school's Hong Kong dates, regardless of the device's time zone.
export const scheduleByDay = computed(() => {
  const days = new Map();
  function add(date, entry) {
    if (!date) return;
    if (!days.has(date)) days.set(date, []);
    days.get(date).push(entry);
  }

  for (const event of agendaEvents.value) {
    add(event.date, {
      key: "event-" + event.id, kind: "event", id: event.id, title: event.title,
      label: "课程与日程", time: event.time || "全天", end: event.end, detail: event.place || event.course,
      color: courseColor(event.course), assignment: event.assignment
    });
  }
  for (const assignment of state.assignments) {
    if (!assignment.due || isAttendance(assignment) || !Number.isFinite(Date.parse(assignment.due))) continue;
    add(dayKey(assignment.due), {
      key: "due-" + assignment.id, kind: "due", id: assignment.id, title: assignment.title,
      label: "作业截止", time: assignment.dueAllDay ? "全天" : fmt.time.format(new Date(assignment.due)),
      detail: assignment.course, color: "var(--red)", done: isResolved(assignment),
      submitted: isSubmitted(assignment)
    });
  }
  for (const item of personalSchedule.value) {
    add(item.date, {
      key: "sched-" + item.id, kind: "schedule", id: item.id, title: item.title, label: "个人日程",
      date: item.date, time: item.start, end: item.end, course: item.course || "", note: item.note || "",
      detail: [item.course, item.note].filter(Boolean).join(" · "),
      color: item.course ? courseColor(item.course) : "var(--red)", done: item.done
    });
  }
  for (const task of personalTasks.value) {
    add(task.date, {
      key: "task-" + task.id, kind: "task", id: task.id, title: task.title, label: "个人待办",
      date: task.date, time: "全天", priority: task.priority || "normal", course: task.course || "", note: task.note || "",
      sourceUrl: outlookMessageHref(task.sourceUrl), detail: [task.course, task.note].filter(Boolean).join(" · "), color: "var(--ok)", done: task.done
    });
  }
  const order = { due: 0, schedule: 1, event: 2, task: 3 };
  for (const entries of days.values()) {
    entries.sort((a, b) =>
      (a.time === "全天" ? "" : a.time).localeCompare(b.time === "全天" ? "" : b.time) ||
      order[a.kind] - order[b.kind] || a.title.localeCompare(b.title, "zh-CN")
    );
  }
  return days;
});

export function isDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T12:00:00Z");
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

// A native checkbox updates before a network write finishes. Reconcile it with
// the actual task on both success and failure, even when Vue's value is unchanged.
export async function changeTaskCheck(input, id) {
  await setTaskDone(id, input.checked);
  if (input.isConnected) input.checked = Boolean(personalTasks.value.find(t => t.id === id)?.done);
}

export async function changeScheduleCheck(input, id) {
  await setScheduleDone(id, input.checked);
  if (input.isConnected) input.checked = Boolean(personalSchedule.value.find(item => item.id === id)?.done);
}
