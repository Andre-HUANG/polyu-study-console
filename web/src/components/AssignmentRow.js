import { computed } from "vue";
import { shortCourseCode } from "../courseFilters.js";
import Icon from "./Icon.js";
import { state, open, toggleComplete, isResolved, isSubmitted, statusOf, browserSubmissionUnknown } from "../store.js";
import { courseColor, daysUntil, dueLabel, fmt, hkParts } from "../utils.js";

export default {
  components: { Icon },
  props: { a: { type: Object, required: true }, compact: Boolean },
  setup(props) {
    const due = computed(() => props.a.due ? new Date(props.a.due) : null);
    const date = computed(() => due.value && hkParts(due.value));
    const status = computed(() => statusOf(props.a));
    const badge = computed(() => {
      if (status.value) return { tone: "ok", label: status.value };
      if (!due.value) return { tone: "quiet", label: "无截止时间" };
      const allDay = props.a.dueAllDay;
      const remaining = due.value.getTime() - Date.now();
      const late = allDay ? daysUntil(due.value) < 0 : remaining < 0;
      if (late) return { tone: "danger", label: browserSubmissionUnknown(props.a) || daysUntil(due.value) === 0 ? "已过截止时间" : dueLabel(due.value) };
      const highlight = state.preferences.deadlineAlerts && remaining <= 48 * 3600000;
      return { tone: highlight ? "warn" : "quiet", label: dueLabel(due.value) };
    });
    const category = computed(() => {
      if (props.a.category === "discussion" || props.a.source?.includes("/discussion_topics/")) return "讨论";
      if (props.a.category === "quiz" || props.a.source?.includes("/quizzes/")) return "测验";
      return "作业";
    });
    return { shortCourseCode, open, toggleComplete, isResolved, isSubmitted, browserSubmissionUnknown, courseColor, date, due, fmt, badge, category };
  },
  template: /* html */ `
    <article class="cw-assignment" :class="{ 'cw-complete': isResolved(a), 'cw-compact': compact }" :style="{ '--course': courseColor(a.course || a.code) }">
      <button v-if="!isSubmitted(a)" class="cw-check" type="button" :aria-pressed="isResolved(a)"
        :aria-label="$t((isResolved(a) ? '重新打开' : '标记完成') + '：' + a.title)" @click="toggleComplete(a.id)">
        <Icon v-if="isResolved(a)" name="check" :size="13" />
      </button>
      <span v-else class="cw-check cw-locked" role="img" :aria-label="$t('Canvas 已记录提交')"><Icon name="check" :size="13" /></span>
      <button class="cw-assignment-open" type="button" @click="open('assignment', a.id)">
        <span v-if="!compact" class="cw-date" aria-hidden="true">
          <small>{{ $t(date ? fmt.month.format(new Date(a.due)) : '待定') }}</small><b>{{ $t(date ? date.d : '—') }}</b>
        </span>
        <span class="cw-row-content">
          <span class="cw-row-meta"><span class="cw-course-name"><i></i>{{ $t(shortCourseCode(a.code, a.course)) }}</span><span class="cw-kind">{{ $t(category) }}</span></span>
          <strong>{{ $t(a.title) }}</strong>
          <small v-if="browserSubmissionUnknown(a) && !isResolved(a) && !compact" class="cw-unknown">{{ $t('状态待核对 · 可手动勾选') }}</small>
        </span>
        <span class="cw-row-side">
          <span class="cw-status" :class="'cw-' + badge.tone">{{ $t(badge.label) }}</span>
          <small v-if="due">{{ $t(a.dueAllDay ? '全天' : fmt.time.format(due)) }}</small>
        </span>
        <Icon v-if="!compact" class="cw-row-arrow" name="chevron" :size="15" />
      </button>
    </article>`
};
