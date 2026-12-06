import { computed, ref, onMounted, onBeforeUnmount, nextTick, watch } from "vue";
import Icon from "./Icon.js";
import MaterialReaderModal from "./MaterialReaderModal.js";
import { CourseTag } from "./ui.js";
import { makeTranslator } from "../i18n.js";
import { personalTasks, setTaskDone, taskBusy } from "../personalTasks.js";
import {
  state, privateServer, agendaEvents, calendarOnly, close, open, openMail, go, toggleComplete, search, statusOf, isSubmitted, isComplete, isAttendance, browserSubmissionUnknown,
  loginCanvasBridge, connectCanvasToken, disconnectCanvas, toast,
  loginOutlookBridge, disconnectOutlook, refreshWorkspace
} from "../store.js";
import { startFocusForEntry } from "../focusTimer.js";
import { downloadWorkspaceIcs } from "../icsExport.js";
import { syncGradesFromCanvas } from "../gradebook.js";
import { dateTime, dueLabel, countdown, addDays, dayKey, fromDayKey, hkParts, fmt, courseColor } from "../utils.js";

const Modal = {
  components: { Icon },
  props: { title: String, sub: String, kind: { type: String, default: "dialog" }, wide: Boolean },
  setup() {
    const panel = ref(null);
    const trigger = document.activeElement;
    onMounted(() => nextTick(() => (panel.value?.querySelector("[data-autofocus]") || panel.value?.querySelector("input, button"))?.focus()));
    onBeforeUnmount(() => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }); });
    function trapTab(event) {
      const controls = [...panel.value.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')]
        .filter(el => el.tabIndex >= 0 && el.getClientRects().length);
      if (!controls.length) return;
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    return { panel, close, trapTab };
  },
  template: /* html */ `
    <div class="scrim" :class="kind" @mousedown.self="close()">
      <div ref="panel" class="sheet" :class="[kind, { wide }]" role="dialog" aria-modal="true" :aria-label="$t(title || '搜索工作台')" @keydown.tab="trapTab">
        <header v-if="title" class="sheet-head">
          <div><strong>{{ $t(title) }}</strong><small v-if="sub">{{ $t(sub) }}</small></div>
          <button class="icon-btn" type="button" :aria-label="$t('关闭')" @click="close()"><Icon name="close" /></button>
        </header>
        <div class="sheet-body"><slot /></div>
      </div>
    </div>`
};

const AssignmentDrawer = {
  components: { Modal, Icon, CourseTag },
  props: { id: String },
  setup(props) {
    const a = computed(() => state.assignments.find((x) => x.id === props.id));
    return {
      a, state, calendarOnly, browserSubmissionUnknown,
      status: () => statusOf(a.value),
      submitted: () => isSubmitted(a.value),
      complete: () => isComplete(a.value),
      cd: () => countdown(a.value?.due),
      toggleComplete,
      dateTime,
      dueLabel
    };
  },
  template: /* html */ `
    <Modal v-if="a" kind="drawer" :title="$t('作业详情')">
      <div class="detail">
        <CourseTag :course="a.course" :code="a.code" />
        <h2>{{ $t(a.title) }}</h2>
        <p v-if="state.preferences.language !== 'en' && (a.titleEn || a.title) !== $t(a.title)" class="detail-en" lang="en">{{ a.titleEn || a.title }}</p>

        <div class="detail-due" :class="{ ok: status() }">
          <template v-if="status()">
            <Icon name="check" /><div><strong>{{ $t(status()) }}</strong>
            <span v-if="a.submittedAt">{{ $t('提交于 {0}', dateTime(a.submittedAt)) }}<template v-if="a.attempt">{{ $t('，第 {0} 次提交', a.attempt) }}</template></span>
            <span v-else-if="a.due">{{ $t('截止 {0}', dateTime(a.due, a.dueAllDay)) }}</span></div>
          </template>
          <template v-else-if="a.due">
            <Icon name="clock" /><div><strong v-if="a.dueAllDay">{{ $t(dueLabel(a.due)) }}</strong><strong v-else>{{ $t(cd()?.overdue ? '已过截止时间' : '还剩 ' + cd()?.text) }}</strong><span>{{ $t('{0} 截止（香港时间）', dateTime(a.due, a.dueAllDay)) }}</span></div>
          </template>
          <template v-else><Icon name="clock" /><div><strong>{{ $t('无截止时间') }}</strong><span>{{ $t('请在 Canvas 查看课程要求') }}</span></div></template>
        </div>

        <p v-if="calendarOnly" class="muted">{{ $t('日历订阅提供截止信息，提交状态和成绩可在 Canvas 中查看。') }}</p>
        <p v-if="browserSubmissionUnknown(a)" class="muted">{{ $t('提交状态未知，可在 Canvas 作业页面核对。') }}</p>
        <dl v-if="!calendarOnly && (a.submission || a.format || a.points)" class="facts">
          <div v-if="a.submission"><dt>{{ $t('提交方式') }}</dt><dd>{{ $t(a.submission) }}</dd></div>
          <div v-if="a.format"><dt>{{ $t('格式') }}</dt><dd>{{ $t(a.format) }}</dd></div>
          <div v-if="a.points"><dt>{{ $t('分值') }}</dt><dd>{{ $t(a.points) }}</dd></div>
        </dl>

        <section v-if="a.description || a.summary"><h3>{{ $t('作业说明') }}</h3><p class="prose">{{ $t(a.description || a.summary) }}</p></section>
        <section v-if="a.requirements?.length">
          <h3>{{ $t('关键要求') }}</h3>
          <ul class="reqs"><li v-for="r in a.requirements" :key="r">{{ $t(r) }}</li></ul>
        </section>
      </div>
      <footer class="sheet-foot">
        <a v-if="a.source" class="btn ghost" :href="a.source" target="_blank" rel="noreferrer"><Icon name="external" :size="16" />{{ $t('在 Canvas 打开') }}</a>
        <button class="btn primary" type="button" @click="toggleComplete(a.id)">
          <Icon name="check" :size="16" />{{ $t(complete() ? '重新打开' : submitted() ? '标记为已复习' : '标记为完成') }}
        </button>
      </footer>
    </Modal>`
};

const SearchPalette = {
  components: { Modal, Icon },
  setup() {
    const term = ref("");
    const index = ref(0);
    const quickActions = [
      {
        type: "action",
        id: "act-sync",
        actionIcon: "refresh",
        title: "立即全量同步课程、作业与最新出分",
        meta: "通过服务端 Python 直连刷新工作台与成绩单",
        keywords: "sync refresh python 同步 刷新 成绩 出分",
        run: async () => { close(); await Promise.allSettled([refreshWorkspace(), syncGradesFromCanvas({ silent: false })]); }
      },
      {
        type: "action",
        id: "act-focus25",
        actionIcon: "clock",
        title: "开启 25 分钟沉浸式番茄专注",
        meta: "在顶栏启动专注计时器并统计本周学时",
        keywords: "focus pomodoro timer 番茄 专注 计时",
        run: () => { close(); startFocusForEntry({ minutes: 25 }); }
      },
      {
        type: "action",
        id: "act-ics",
        actionIcon: "download",
        title: "导出日程与截止提醒为 .ics 手机闹钟",
        meta: "一键导入 iPhone / Mac / 系统日历触发锁屏提醒",
        keywords: "ics calendar export alarm 导出 日历 闹钟 手机",
        run: () => { close(); downloadWorkspaceIcs(); }
      },
      {
        type: "action",
        id: "act-grades",
        actionIcon: "graduation",
        title: "打开科目成绩与学期 GPA 算分器",
        meta: "查看各科已出分测验、目标倒推与 PolyU 4.3 绩点",
        keywords: "gpa grade score 成绩 算分 绩点",
        run: () => { close(); go("grades"); }
      },
      {
        type: "action",
        id: "act-theme",
        actionIcon: "moon",
        title: "切换浅色 / 深色工作台主题",
        meta: "即时切换日间与夜间阅读模式",
        keywords: "theme dark light 深色 浅色 暗黑 主题",
        run: () => {
          const isDark = state.theme === "dark" || (state.theme === "system" && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
          state.theme = isDark ? "light" : "dark";
          close();
        }
      }
    ];
    const results = computed(() => {
      const q = term.value.trim().toLowerCase();
      const matchedActions = q
        ? quickActions.filter(a => `${a.title} ${a.meta} ${a.keywords}`.toLowerCase().includes(q))
        : quickActions.slice(0, 4);
      const dataHits = search(term.value);
      return [...matchedActions, ...(q ? dataHits : dataHits.slice(0, 6))];
    });
    watch(term, () => (index.value = 0));
    const label = { action: "快捷动作", assignment: "作业", mail: "邮件", material: "资料", course: "课程", task: "待办" };
    const icon = { assignment: "task", mail: "mail", material: "folder", course: "graduation", task: "check" };
    function pick(item) {
      if (!item) return;
      if (item.type === "action") { item.run(); return; }
      if (item.type === "assignment") open("assignment", item.id);
      else if (item.type === "material") open("material", item.id);
      else if (item.type === "mail") openMail(item.id);
      else {
        close();
        if (item.type === "course") go("assignments", { course: item.id, filter: "all" });
        else if (item.type === "task") item.date ? go("calendar", { date: item.date }) : go("home", { task: item.id });
        else go("materials", { query: item.title });
      }
    }
    function key(e) {
      const n = results.value.length;
      if (!n) return;
      if (e.key === "ArrowDown") { e.preventDefault(); index.value = (index.value + 1) % n; }
      if (e.key === "ArrowUp") { e.preventDefault(); index.value = (index.value - 1 + n) % n; }
      if (e.key === "Enter") { e.preventDefault(); pick(results.value[index.value]); }
    }
    return { term, index, results, label, icon, pick, key, courseColor, close };
  },
  template: /* html */ `
    <Modal kind="palette">
      <div class="palette-input">
        <Icon name="search" />
        <input v-model="term" type="search" role="combobox" autocomplete="off" aria-autocomplete="list"
          aria-controls="workspace-search-results" :aria-expanded="results.length > 0"
          :aria-activedescendant="results.length ? 'workspace-search-' + index : null"
          :placeholder="$t('搜索课程、讲义、作业，或输入快捷动作（如：专注 / 同步 / 导出）…')"
          :aria-label="$t('全局搜索')" data-autofocus @keydown="key" />
        <button type="button" class="icon-btn" :aria-label="$t('关闭')" @click="close()"><Icon name="close" /></button>
      </div>
      <p v-if="!results.length" class="palette-empty" role="status">{{ $t('没有找到“{0}”。可以试试课程代码，例如 GS506。', term) }}</p>
      <div v-show="results.length" id="workspace-search-results" class="palette-results" role="listbox" :aria-label="$t('全局搜索')">
        <button v-for="(r, i) in results" :id="'workspace-search-' + i" :key="r.type + r.id" type="button" tabindex="-1" role="option" :aria-selected="i === index"
          class="palette-item" :class="{ on: i === index, 'is-action': r.type === 'action' }" @mouseenter="index = i" @click="pick(r)">
          <span class="palette-icon" :class="{ 'action-icon': r.type === 'action' }" :style="r.color ? { color: courseColor(r.color) } : null"><Icon :name="r.actionIcon || icon[r.type]" :size="16" /></span>
          <span class="palette-copy"><strong>{{ $t(r.title) }}</strong><small>{{ $t(r.meta) }}</small></span>
          <span class="palette-type" :class="{ 'action-pill': r.type === 'action' }">{{ $t(label[r.type]) }}</span>
        </button>
      </div>
    </Modal>`
};

const CalendarDialog = {
  components: { Modal, Icon, CourseTag },
  setup() {
    const todayKey = dayKey(new Date());
    const t = hkParts();
    const cursor = ref({ y: t.y, m: t.m });
    const selected = ref(todayKey);
    const cells = computed(() => {
      const { y, m } = cursor.value;
      const first = `${y}-${String(m).padStart(2, "0")}-01`;
      const offset = (hkParts(fromDayKey(first)).wd + 6) % 7; // Monday first
      const start = addDays(first, -offset);
      return Array.from({ length: 42 }, (_, i) => {
        const key = addDays(start, i);
        const p = hkParts(fromDayKey(key));
        const due = state.assignments.filter((a) => a.due && !isAttendance(a) && dayKey(a.due) === key);
        const events = agendaEvents.value.filter((e) => e.date === key);
        const tasks = personalTasks.value.filter((task) => task.date === key);
        return { key, d: p.d, inMonth: p.m === m, today: key === todayKey, due, events, tasks };
      });
    });
    const weekdays = computed(() => cells.value.slice(0, 7).map(cell => fmt.weekday.format(fromDayKey(cell.key))));
    const title = computed(() => fmt.monthTitle.format(fromDayKey(`${cursor.value.y}-${String(cursor.value.m).padStart(2, "0")}-15`)));
    const day = computed(() => cells.value.find((c) => c.key === selected.value) || {
      key: selected.value,
      due: state.assignments.filter((a) => a.due && dayKey(a.due) === selected.value),
      events: agendaEvents.value.filter((e) => e.date === selected.value),
      tasks: personalTasks.value.filter((task) => task.date === selected.value)
    });
    function shift(n) {
      let { y, m } = cursor.value;
      m += n;
      if (m < 1) { m = 12; y--; }
      if (m > 12) { m = 1; y++; }
      cursor.value = { y, m };
    }
    return {
      cells, weekdays, title, day, selected, shift, open, statusOf, courseColor, setTaskDone, taskBusy,
      dayTitle: () => fmt.full.format(fromDayKey(selected.value)),
      time: (iso) => fmt.time.format(new Date(iso))
    };
  },
  template: /* html */ `
    <Modal :title="$t('日历')" sub="作业截止、课程安排和个人待办" wide>
      <div class="cal">
        <div class="cal-month">
          <div class="cal-nav">
            <button class="icon-btn" type="button" :aria-label="$t('上个月')" @click="shift(-1)"><Icon name="left" /></button>
            <strong>{{ $t(title) }}</strong>
            <button class="icon-btn" type="button" :aria-label="$t('下个月')" @click="shift(1)"><Icon name="chevron" /></button>
          </div>
          <div class="cal-grid">
            <span v-for="w in weekdays" :key="w" class="cal-w">{{ w }}</span>
            <button v-for="c in cells" :key="c.key" type="button" class="cal-cell"
              :class="{ out: !c.inMonth, today: c.today, sel: c.key === selected }" @click="selected = c.key">
              <span>{{ $t(c.d) }}</span>
              <span class="cal-dots">
                <i v-for="a in c.due.slice(0, 3)" :key="a.id" class="due" :style="{ background: courseColor(a.course) }"></i>
                <i v-for="e in c.events.slice(0, 2)" :key="e.id" class="ev" :style="{ borderColor: courseColor(e.course) }"></i>
                <i v-if="c.tasks.length" class="personal-dot"></i>
              </span>
            </button>
          </div>
          <p class="cal-legend"><span><i class="due"></i>{{ $t('作业截止') }}</span><span><i class="ev"></i>{{ $t('课程或会议') }}</span><span><i class="personal-dot"></i>{{ $t('个人待办') }}</span></p>
        </div>
        <div class="cal-day">
          <h3>{{ $t(dayTitle()) }}</h3>
          <p v-if="!day.due.length && !day.events.length && !day.tasks.length" class="muted">{{ $t('这一天没有安排。') }}</p>
          <label v-for="task in day.tasks" :key="task.id" class="cal-item personal-check" :class="{ done: task.done }">
            <input type="checkbox" :checked="task.done" :disabled="taskBusy" @click.prevent="setTaskDone(task.id, !task.done)" />
            <span><strong>{{ $t(task.title) }}</strong><small>{{ $t('个人待办') }}</small></span>
          </label>
          <button v-for="a in day.due" :key="a.id" type="button" class="cal-item" @click="open('assignment', a.id)">
            <span class="cal-time">{{ $t(a.dueAllDay ? '全天' : time(a.due)) }}</span>
            <span><CourseTag :course="a.course" :code="a.code" /><strong>{{ $t(a.title) }}</strong><small>{{ $t(statusOf(a) || '截止') }}</small></span>
          </button>
          <div v-for="e in day.events" :key="e.id" class="cal-item event">
            <span class="cal-time">{{ $t(e.time) }}</span>
            <span><CourseTag :course="e.course" /><strong>{{ $t(e.title) }}</strong><small>{{ $t(e.time) }}<template v-if="e.end">{{ $t('–{0}', e.end) }}</template><template v-if="e.place">{{ $t('，{0}', e.place) }}</template></small></span>
          </div>
        </div>
      </div>
    </Modal>`
};

const CanvasDialog = {
  components: { Modal, Icon },
  setup() {
    const baseUrl = ref(state.integration.canvas.baseUrl || "https://canvas.example.edu");
    const token = ref("");
    return {
      state, baseUrl, token, loginCanvasBridge, disconnectCanvas,
      submit: () => connectCanvasToken(baseUrl.value.trim(), token.value.trim()),
      connected: () => ["session", "bridge"].includes(state.integration.canvas.source)
    };
  },
  template: /* html */ `
    <Modal :title="$t('连接 Canvas')" sub="不保存学校密码，不会替你提交作业">
      <div class="connect">
        <p class="prose">{{ $t('使用本机浏览器连接时，PolyU 控制台 会打开一个独立的 Chrome 窗口，你在学校官方页面输入账号和 MFA，之后自动复用这次登录同步课程、作业和资料。') }}</p>

        <div v-if="state.integration.canvas.bridgeEnabled" class="connect-main">
          <ol class="steps">
            <li>{{ $t('点下面的按钮，等待 Chrome 打开') }}</li>
            <li>{{ $t('在官方页面完成登录和 MFA') }}</li>
            <li>{{ $t('登录成功后窗口自动关闭并开始同步') }}</li>
          </ol>
          <p v-if="state.integration.canvas.account?.name" class="muted">{{ $t('当前账号：{0}', state.integration.canvas.account.name) }}</p>
          <button class="btn primary block" type="button" :disabled="state.canvasSync.connecting" @click="loginCanvasBridge()">
            <Icon name="external" :size="16" />{{ $t(state.canvasSync.connecting ? '等待你在浏览器里登录…' : state.integration.canvas.account?.name ? '重新登录' : '用本机浏览器登录') }}
          </button>
        </div>
        <p v-else-if="!state.integration.reachable" class="notice">{{ $t('本地服务没有运行，所以现在无法连接。请用“启动 PolyU 控制台”打开本页面。') }}</p>

        <details class="token">
          <summary>{{ $t('学校允许时，改用 Personal Access Token') }}</summary>
          <label class="field"><span>{{ $t('Canvas 地址') }}</span><input v-model="baseUrl" type="url" autocomplete="url" /></label>
          <label class="field"><span>Personal Access Token</span>
            <input v-model="token" type="password" autocomplete="off" spellcheck="false"
              :placeholder="$t(state.integration.canvas.configured ? '已连接；粘贴新 Token 可替换' : '粘贴你的 Token')" /></label>
          <button class="btn ghost" type="button" :disabled="state.canvasSync.connecting" @click="submit()">
            <Icon name="link" :size="16" />{{ $t(state.canvasSync.connecting ? '正在验证…' : '验证并连接') }}
          </button>
        </details>
      </div>
      <footer class="sheet-foot">
        <button v-if="connected()" class="btn danger" type="button" @click="disconnectCanvas()">{{ $t('断开连接') }}</button>
        <a class="btn ghost" :href="state.integration.canvas.baseUrl" target="_blank" rel="noreferrer"><Icon name="external" :size="16" />{{ $t('打开 Canvas') }}</a>
      </footer>
    </Modal>`
};

const OutlookDialog = {
  components: { Modal, Icon },
  setup() {
    const o = computed(() => state.integration.outlook);
    const t = makeTranslator(state);
    const sourceText = computed(() => {
      if (!o.value.configured) return "";
      const provider = t("Outlook 网页版（浏览器登录）");
      return o.value.account?.name ? t("{0} · {1}", provider, o.value.account.name) : provider;
    });
    return { state, o, sourceText, loginOutlookBridge, disconnectOutlook, busy: () => Boolean(state.mailSync.connecting) };
  },
  template: /* html */ `
    <Modal :title="$t('连接理大邮箱')" :sub="$t('通过 Outlook 网页版同步邮件与日历')">
      <div class="connect">
        <p v-if="o.configured" class="connected-line"><Icon name="check" :size="16" />{{ $t('当前连接：{0}', sourceText) }}</p>
        <p v-if="!state.integration.reachable" class="notice">{{ $t('本地服务没有运行，所以现在无法连接。请用“启动 PolyU 控制台”打开本页面。') }}</p>

        <div v-if="o.bridgeEnabled" class="connect-main">
          <p class="prose">{{ $t('在 Chrome 打开的 Microsoft 或理大登录页完成登录和验证。') }}</p>
          <button class="btn primary block" type="button" :disabled="busy()" @click="loginOutlookBridge()">
            <Icon name="external" :size="16" />{{ $t(busy() ? '等待你在浏览器里登录…' : o.configured ? '重新登录' : '用浏览器登录') }}
          </button>
        </div>
        <p v-else-if="state.integration.reachable" class="muted">{{ $t('只在本机运行 PolyU 控制台 时可用。') }}</p>

        <p class="way-foot">{{ $t('使用 AI 摘要或翻译时，所选邮件会发送给当前 AI 服务。') }}</p>
      </div>
      <footer v-if="o.configured" class="sheet-foot">
        <button class="btn danger" type="button" @click="disconnectOutlook()">{{ $t('断开连接') }}</button>
      </footer>
    </Modal>`
};

export default {
  components: { AssignmentDrawer, MaterialReaderModal, SearchPalette, CalendarDialog, CanvasDialog, OutlookDialog },
  setup() {
    return { state };
  },
  template: /* html */ `
    <AssignmentDrawer v-if="state.overlay?.type === 'assignment'" :id="state.overlay.id" :key="state.overlay.id" />
    <MaterialReaderModal v-else-if="state.overlay?.type === 'material'" :id="state.overlay.id" :key="'mat-' + state.overlay.id" />
    <SearchPalette v-else-if="state.overlay?.type === 'search'" />
    <CalendarDialog v-else-if="state.overlay?.type === 'calendar'" />
    <CanvasDialog v-else-if="state.overlay?.type === 'canvas'" />
    <OutlookDialog v-else-if="state.overlay?.type === 'outlook'" />`
};
