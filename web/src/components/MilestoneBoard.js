import { computed, ref } from "vue";
import Icon from "./Icon.js";
import { personalSchedule } from "../personalSchedule.js";
import { personalTasks } from "../personalTasks.js";
import { go, isAttendance, isResolved, open, state } from "../store.js";
import { dayKey, fromDayKey, readStorage, writeStorage } from "../utils.js";
import { shortCourseCode } from "../courseFilters.js";

const PINNED_KEY = "polyflow-milestones-v1";
const EXAM_RE = /exam|quiz|test|midterm|final|presentation|viva|defense|ielts|toefl|考试|测验|考前|期末|期中|汇报|答辩|雅思/i;

function makeId() {
  return crypto.randomUUID ? crypto.randomUUID().slice(0, 10) : Math.random().toString(36).slice(2, 12);
}

const customMilestones = ref(readStorage(PINNED_KEY, []));

function saveCustom(list) {
  customMilestones.value = list;
  writeStorage(PINNED_KEY, list);
}

export default {
  name: "MilestoneBoard",
  components: { Icon },
  setup() {
    const adding = ref(false);
    const title = ref("");
    const date = ref("");

    const todayKeyStr = computed(() => dayKey(new Date()));

    function daysFromToday(ymd) {
      const target = fromDayKey(ymd);
      const today = fromDayKey(todayKeyStr.value);
      return Math.round((target - today) / 86400_000);
    }

    const items = computed(() => {
      const out = [];
      const seen = new Set();

      // 1. Custom pinned milestones
      for (const m of customMilestones.value) {
        if (!m?.date || !m?.title) continue;
        const left = daysFromToday(m.date);
        if (left < -1) continue;
        seen.add(`${m.date}:${m.title.toLowerCase()}`);
        out.push({
          key: `custom-${m.id}`,
          customId: m.id,
          title: m.title,
          tag: m.tag || "关键目标",
          date: m.date,
          daysLeft: left,
          action: () => go("calendar", { date: m.date })
        });
      }

      // 2. Auto-detected exams / quizzes / presentations from Canvas assignments
      for (const a of state.assignments) {
        if (!a.due || isAttendance(a) || isResolved(a)) continue;
        if (a.category !== "quiz" && !EXAM_RE.test(`${a.title} ${a.summary || ""}`)) continue;
        const dKey = dayKey(new Date(a.due));
        const left = daysFromToday(dKey);
        if (left < 0 || left > 60) continue;
        const dedup = `${dKey}:${a.title.toLowerCase()}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        out.push({
          key: `assign-${a.id}`,
          title: a.title,
          tag: shortCourseCode(a.code, a.course) || "课程考核",
          date: dKey,
          daysLeft: left,
          action: () => open("assignment", a.id)
        });
      }

      // 3. Auto-detected exam / milestone blocks in personal schedule & tasks
      for (const s of personalSchedule.value) {
        if (s.done || !EXAM_RE.test(s.title)) continue;
        // Skip routine "复习" blocks unless they mention 考试/模考/汇报/答辩/雅思考试
        if (/复习/.test(s.title) && !/考试|模考|汇报|答辩/.test(s.title)) continue;
        const left = daysFromToday(s.date);
        if (left < 0 || left > 60) continue;
        const dedup = `${s.date}:${s.title.toLowerCase()}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        out.push({
          key: `sched-${s.id}`,
          title: s.title,
          tag: s.start ? `${s.start}` : "日程节点",
          date: s.date,
          daysLeft: left,
          action: () => go("calendar", { date: s.date })
        });
      }

      for (const t of personalTasks.value) {
        if (t.done || !t.due || !EXAM_RE.test(t.title)) continue;
        const left = daysFromToday(t.due);
        if (left < 0 || left > 60) continue;
        const dedup = `${t.due}:${t.title.toLowerCase()}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        out.push({
          key: `task-${t.id}`,
          title: t.title,
          tag: "重要节点",
          date: t.due,
          daysLeft: left,
          action: () => go("calendar", { date: t.due })
        });
      }

      return out.sort((a, b) => a.daysLeft - b.daysLeft || a.date.localeCompare(b.date)).slice(0, 5);
    });

    function addMilestone() {
      const cleanTitle = title.value.trim();
      if (!cleanTitle || !/^\d{4}-\d{2}-\d{2}$/.test(date.value)) return;
      saveCustom([
        ...customMilestones.value,
        { id: makeId(), title: cleanTitle.slice(0, 80), date: date.value }
      ]);
      title.value = "";
      date.value = "";
      adding.value = false;
    }

    function removeMilestone(id) {
      saveCustom(customMilestones.value.filter(m => m.id !== id));
    }

    return {
      adding,
      title,
      date,
      items,
      todayKeyStr,
      addMilestone,
      removeMilestone
    };
  },
  template: /* html */ `
    <section class="dash-panel milestone-panel">
      <header class="dash-panel-head">
        <h2><Icon name="flag" />{{ $t('考试与大日子倒数') }}</h2>
        <button type="button" class="dash-text-link" @click="adding = !adding">
          <Icon :name="adding ? 'close' : 'plus'" :size="13" />{{ $t(adding ? '收起' : '置顶倒数日') }}
        </button>
      </header>

      <form v-if="adding" class="milestone-form" @submit.prevent="addMilestone">
        <input v-model="title" maxlength="80" required :placeholder="$t('例如：GS506 期末考 / 雅思考试')" />
        <div class="milestone-form-row">
          <input v-model="date" type="date" :min="todayKeyStr" required />
          <button type="submit" class="btn primary milestone-add-btn">{{ $t('置顶') }}</button>
        </div>
      </form>

      <div v-if="items.length" class="milestone-list">
        <div
          v-for="m in items"
          :key="m.key"
          class="milestone-item"
          :class="{ urgent: m.daysLeft <= 3, soon: m.daysLeft > 3 && m.daysLeft <= 10 }"
        >
          <button type="button" class="milestone-open" @click="m.action()">
            <div class="milestone-copy">
              <div class="milestone-meta">
                <span class="milestone-tag">{{ $t(m.tag) }}</span>
                <time>{{ m.date.slice(5).replace('-', '/') }}</time>
              </div>
              <strong>{{ $t(m.title) }}</strong>
            </div>
            <div class="milestone-badge">
              <strong v-if="m.daysLeft <= 0">{{ $t('今天') }}</strong>
              <strong v-else-if="m.daysLeft === 1">{{ $t('明天') }}</strong>
              <template v-else>
                <b>{{ m.daysLeft }}</b><small>{{ $t('天后') }}</small>
              </template>
            </div>
          </button>
          <button v-if="m.customId" type="button" class="work-icon milestone-del" :aria-label="$t('移除倒数日')" @click="removeMilestone(m.customId)">
            <Icon name="close" :size="13" />
          </button>
        </div>
      </div>
      <div v-else class="dash-small-empty">
        <Icon name="flag" />{{ $t('自动识别近期考试与测验，也可点右上角置顶考试日。') }}
      </div>
    </section>
  `
};
