import { searchableText } from "../i18n.js";
import { computed, ref, watch } from "vue";
import Icon from "../components/Icon.js";
import AssignmentRow from "../components/AssignmentRow.js";
import { PageHead, Segmented, Empty, CourseTag } from "../components/ui.js";
import { state, privateServer, browserCanvasNeedsLogin, calendarOnly, pending, isResolved, isAttendance, isLive, syncBrowserCourses, syncCanvas, open } from "../store.js";
import { daysUntil, fmt } from "../utils.js";
import { courseOptions, matchesCourse } from "../courseFilters.js";

const buckets = [
  { key: "late", title: "已过截止时间", test: d => d < 0 },
  { key: "today", title: "今天", test: d => d === 0 },
  { key: "tomorrow", title: "明天", test: d => d === 1 },
  { key: "week", title: "未来一周", test: d => d > 1 && d <= 7 },
  { key: "later", title: "之后", test: d => d > 7 }
];

export default {
  components: { Icon, AssignmentRow, PageHead, Segmented, Empty, CourseTag },
  setup() {
    const filter = ref("actionable"), query = ref(""), course = ref("");
    const courses = computed(() => courseOptions(state.courses, state.assignments));
    const canStartBrowser = computed(() => privateServer && state.app.browserEnabled && state.integration.reachable && (!isLive.value || calendarOnly.value));
    const inCourse = computed(() => state.assignments.filter(a => matchesCourse(a, course.value, courses.value)));
    const selection = computed(() => {
      const q = query.value.trim().toLowerCase();
      return inCourse.value.filter(a => !q || [a.title, a.titleEn, a.course, a.code].map(text => searchableText(state.translations, text)).join(" ").toLowerCase().includes(q));
    });
    const progress = computed(() => {
      const items = inCourse.value.filter(a => !isAttendance(a));
      const done = items.filter(isResolved).length;
      return { done, total: items.length, percent: items.length ? Math.round(done / items.length * 100) : 0 };
    });
    const matching = computed(() => new Set(selection.value.map(a => a.id)));
    const list = computed(() => pending.value.filter(a => matching.value.has(a.id)));
    const week = computed(() => list.value.filter(a => {
      const days = daysUntil(a.due);
      return days >= 0 && days <= 7;
    }));
    const done = computed(() => selection.value.filter(a => isResolved(a) && !isAttendance(a))
      .sort((a, b) => (Date.parse(b.due) || 0) - (Date.parse(a.due) || 0)));
    const undated = computed(() => selection.value.filter(a => !a.due && !isResolved(a) && !isAttendance(a)));
    const attendance = computed(() => selection.value.filter(isAttendance));
    const doneTitle = computed(() => calendarOnly.value ? "已标记完成" : "已提交或已完成");
    const options = computed(() => [
      { value: "actionable", label: "需处理", count: list.value.length },
      { value: "week", label: "未来 7 天" },
      { value: "undated", label: "无截止时间", count: undated.value.length },
      { value: "all", label: "全部" },
      { value: "completed", label: "已完成" },
      ...(calendarOnly.value ? [] : [{ value: "attendance", label: "出席" }])
    ]);
    watch(() => state.routeParams, params => {
      if (state.route !== "assignments") return;
      course.value = params?.course || "";
      filter.value = options.value.some(o => o.value === params?.filter) ? params.filter : "actionable";
      query.value = params?.query || "";
    }, { immediate: true });

    const groups = computed(() => {
      const doneGroup = { key: "done", title: doneTitle.value, items: done.value };
      const undatedGroup = { key: "undated", title: "无截止时间", items: undated.value };
      if (filter.value === "completed") return doneGroup.items.length ? [doneGroup] : [];
      if (filter.value === "undated") return undatedGroup.items.length ? [undatedGroup] : [];
      if (filter.value === "attendance") return [];
      let items = filter.value === "week" ? week.value : list.value;
      if (filter.value === "all") {
        items = selection.value.filter(a => a.due && !isResolved(a) && !isAttendance(a)).sort((a, b) => Date.parse(a.due) - Date.parse(b.due));
      }
      const groups = buckets.map(b => ({ key: b.key, title: b.title, items: [] }));
      for (const item of items) {
        const days = daysUntil(item.due);
        const index = buckets.findIndex(b => b.test(days));
        if (index !== -1) groups[index].items.push(item);
      }
      if (filter.value === "all") groups.push(undatedGroup, doneGroup);
      return groups.filter(g => g.items.length);
    });

    const syncing = computed(() => state.canvasSync.busy || !!state.canvasSync.connecting);
    const needsAuth = computed(() => browserCanvasNeedsLogin.value && !state.integration.canvas.oauthConnected);
    const syncText = computed(() => {
      if (syncing.value) return "正在同步课程作业…";
      if (needsAuth.value) return state.canvasSync.lastSync ? "学校要求重新登录，当前显示上次同步的作业。" : "请在服务器 Chrome 完成学校登录。";
      if (state.canvasSync.error || state.canvasSync.warning) return state.canvasSync.error || state.canvasSync.warning;
      if (!isLive.value) return privateServer ? "连接学校 Canvas 后，可在这里查看各课程的截止时间。" : "演示工作台 · 连接 Canvas 即可查看自己的作业。";
      if (state.canvasSync.lastSync) {
        const last = new Date(state.canvasSync.lastSync);
        return `上次同步于 ${fmt.short.format(last)} ${fmt.time.format(last)}${calendarOnly.value ? " · Canvas 日历" : " · Canvas"}`;
      }
      return "等待首次同步";
    });
    function reset() { query.value = ""; course.value = ""; filter.value = "all"; }
    return { state, filter, query, course, courses, groups, options, progress, calendarOnly, attendance, syncing, syncText,
      canStartBrowser, needsAuth, isLive, open, reset,
      refresh: () => canStartBrowser.value || needsAuth.value ? syncBrowserCourses() : syncCanvas({ force: true }) };
  },
  template: /* html */ `
    <div class="page cw-page">
      <PageHead :title="$t('作业与测验')" :lede="$t(syncText)">
        <a v-if="needsAuth" class="btn ghost" href="/api/browser/ticket" target="_blank" rel="noopener noreferrer">{{ $t('去学校登录') }}<Icon name="external" :size="14" /></a>
        <button class="btn primary" type="button" :disabled="syncing" @click="refresh">
          <Icon name="refresh" :size="15" :class="{ spin: syncing }" />{{ $t(syncing ? '同步中…' : isLive || canStartBrowser ? '同步作业' : '连接 Canvas') }}
        </button>
      </PageHead>
      <div class="cw-progress">
        <span class="cw-progress-icon"><Icon name="task" :size="22" /></span>
        <div class="cw-progress-copy">
          <strong>{{ $t('作业完成进度') }}</strong><span>{{ $t('{0} 项已完成，共 {1} 项', progress.done, progress.total) }}</span>
        </div>
        <div class="cw-meter">
          <b>{{ $t(progress.percent) }}<small>%</small></b>
          <progress :value="progress.done" :max="progress.total || 1" :aria-label="$t('作业完成进度')"></progress>
        </div>
      </div>
      <div class="cw-assignment-tools">
        <Segmented v-model="filter" :options="options" :label="$t('作业视图')" />
        <div class="cw-lookup">
          <label class="cw-search"><Icon name="search" :size="16" /><input v-model="query" type="search" :placeholder="$t('搜索作业或课程')" :aria-label="$t('搜索作业或课程')" /></label>
          <select class="cw-select" v-model="course" :aria-label="$t('按课程筛选作业')">
            <option value="">{{ $t('全部课程') }}</option><option v-for="c in courses" :key="c.id" :value="c.id">{{ $t(c.name) }}</option>
          </select>
        </div>
      </div>
      <p v-if="calendarOnly" class="cw-note">{{ $t('日历订阅提供作业截止日期。提交记录和成绩可在 Canvas 查看。') }}</p>
      <template v-if="filter !== 'attendance'">
        <section v-for="g in groups" :key="g.key" class="cw-assignment-group">
          <h2 class="cw-section-title"><i :class="'cw-dot-' + g.key"></i>{{ $t(g.title) }}<small>{{ $t(g.items.length) }}</small></h2>
          <div class="cw-rows"><AssignmentRow v-for="a in g.items" :key="a.id" :a="a" /></div>
        </section>
        <Empty v-if="!groups.length" icon="task" :title="$t(query || course ? '没有符合筛选条件的作业' : filter === 'undated' ? '没有待核对截止时间的作业' : '当前视图没有作业')">
          <button type="button" class="btn ghost" @click="reset">{{ $t('查看全部作业') }}</button>
        </Empty>
      </template>
      <template v-else>
        <p class="cw-note">{{ $t('课堂出席由 Canvas 记录。') }}</p>
        <div class="cw-rows"><button v-for="a in attendance" :key="a.id" class="cw-attendance" type="button" @click="open('assignment', a.id)">
          <CourseTag :course="a.course" :code="a.code" /><strong>{{ $t(a.title) }}</strong><span class="cw-status cw-ok">{{ $t('已记录') }}</span>
        </button></div>
        <Empty v-if="!attendance.length" icon="calendar" :title="$t('没有符合条件的出席记录')" />
      </template>
    </div>`
};
