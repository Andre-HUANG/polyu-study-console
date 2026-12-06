import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import Icon from "../components/Icon.js";
import { PageHead } from "../components/ui.js";
import { go, open, state, toggleComplete } from "../store.js";
import { addPersonalTask, removePersonalTask, taskBusy, updatePersonalTask } from "../personalTasks.js";
import { addPersonalSchedule, removePersonalSchedule, scheduleBusy, updatePersonalSchedule } from "../personalSchedule.js";
import { changeScheduleCheck, changeTaskCheck, isDay, scheduleByDay } from "../schedule.js";
import { addDays, dayKey, fmt, fromDayKey, hkParts } from "../utils.js";
import { downloadWorkspaceIcs } from "../icsExport.js";

const priorities = [
  { value: "low", label: "普通" },
  { value: "normal", label: "重要" },
  { value: "high", label: "紧急" }
];

export default {
  components: { Icon, PageHead },
  setup() {
    const weekdays = computed(() => Array.from({ length: 7 }, (_, i) =>
      fmt.weekday.format(new Date(Date.UTC(2024, 0, 1 + i, 4)))));
    const selected = ref(dayKey(new Date()));
    const draft = ref(""), startTime = ref(""), endTime = ref("");
    const editForm = reactive({
      key: "", kind: "", id: "", title: "", date: "", start: "", end: "", priority: "normal", course: "", note: ""
    });
    const hoverCard = reactive({ key: "", x: 16, y: 16, width: 320, arrowX: 160, above: false });
    let hoverTimer = null;

    function cancelEdit() {
      editForm.key = "";
      editForm.kind = "";
      editForm.id = "";
    }

    function closeHoverNow() {
      clearTimeout(hoverTimer);
      hoverCard.key = "";
    }

    function keepHover() {
      clearTimeout(hoverTimer);
    }

    function scheduleCloseHover() {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => { hoverCard.key = ""; }, 130);
    }

    function openHover(cell, event) {
      clearTimeout(hoverTimer);
      if (!cell?.total || window.matchMedia?.("(hover: none)")?.matches) {
        hoverCard.key = "";
        return;
      }
      const rect = event?.currentTarget?.getBoundingClientRect?.() || { left: 120, top: 120, bottom: 200, width: 110 };
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 820;
      const width = Math.min(328, Math.max(256, vw - 24));
      const estHeight = Math.min(340, 68 + cell.total * 54);
      const above = rect.bottom + 12 + estHeight > vh - 12 && rect.top > estHeight + 16;
      const centerX = rect.left + rect.width / 2;
      const x = Math.max(12, Math.min(Math.round(centerX - width / 2), vw - width - 12));
      const y = Math.round(above ? vh - rect.top + 9 : rect.bottom + 9);
      const arrowX = Math.max(22, Math.min(Math.round(centerX - x), width - 22));
      Object.assign(hoverCard, { key: cell.key, x, y, width, arrowX, above });
    }

    const first = computed(() => selected.value.slice(0, 8) + "01");
    const monthTitle = computed(() => fmt.monthTitle.format(fromDayKey(first.value)));
    const dayTitle = computed(() => fmt.full.format(fromDayKey(selected.value)));
    const entries = computed(() => scheduleByDay.value.get(selected.value) || []);
    const courseOptions = computed(() => {
      const choices = new Map();
      for (const c of state.courses) {
        const name = c.name || c.code;
        if (!name) continue;
        const value = [...name].length <= 80 ? name : [...(c.code || name)].slice(0, 80).join("");
        choices.set(value, name);
      }
      if (editForm.course && !choices.has(editForm.course)) choices.set(editForm.course, editForm.course);
      return [...choices].map(([value, label]) => ({ value, label }));
    });

    function beginEdit(entry) {
      if (!entry || (entry.kind !== "schedule" && entry.kind !== "task")) return;
      if (editForm.key === entry.key) {
        cancelEdit();
        return;
      }
      Object.assign(editForm, {
        key: entry.key,
        kind: entry.kind,
        id: entry.id,
        title: entry.title || "",
        date: entry.date || selected.value,
        start: entry.kind === "schedule" ? entry.time || "" : "",
        end: entry.kind === "schedule" ? entry.end || "" : "",
        priority: entry.priority || "normal",
        course: entry.course || "",
        note: entry.note || ""
      });
    }

    watch(() => [state.routeParams?.date, state.routeParams?.edit], async ([key, editKey]) => {
      const date = isDay(key) ? key : dayKey(new Date());
      if (selected.value !== date) {
        selected.value = date;
        draft.value = "";
        startTime.value = "";
        endTime.value = "";
        cancelEdit();
      }
      if (editKey) {
        await nextTick();
        const target = (scheduleByDay.value.get(selected.value) || []).find(e => e.key === editKey);
        if (target && editForm.key !== target.key) beginEdit(target);
      }
    }, { immediate: true });

    function choose(key) {
      if (key === selected.value) return;
      selected.value = key;
      draft.value = "";
      startTime.value = "";
      endTime.value = "";
      cancelEdit();
      go("calendar", { date: key });
    }

    function shift(offset) {
      closeHoverNow();
      const { y, m, d } = hkParts(fromDayKey(selected.value));
      const last = new Date(Date.UTC(y, m + offset, 0));
      last.setUTCDate(Math.min(d, last.getUTCDate()));
      choose(last.toISOString().slice(0, 10));
    }

    const cells = computed(() => {
      const { y, m, wd } = hkParts(fromDayKey(first.value));
      const padding = (wd + 6) % 7;
      const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const start = addDays(first.value, -padding);
      const today = dayKey(new Date());
      return Array.from({ length: Math.ceil((padding + length) / 7) * 7 }, (_, index) => {
        const key = addDays(start, index);
        const all = scheduleByDay.value.get(key) || [];
        const previews = [...all.filter(e => e.kind !== "event"), ...all.filter(e => e.kind === "event")]
          .sort((a, b) => Number(Boolean(a.done)) - Number(Boolean(b.done)));
        return {
          key, number: Number(key.slice(-2)), outside: key.slice(0, 7) !== first.value.slice(0, 7),
          weekend: index % 7 > 4, today: key === today, all,
          doneCount: all.filter(e => e.done).length,
          previews: previews.slice(0, 2), total: all.length
        };
      });
    });

    const hoverDay = computed(() => hoverCard.key ? cells.value.find(c => c.key === hoverCard.key) || null : null);
    const hoverDayTitle = computed(() => hoverDay.value ? fmt.full.format(fromDayKey(hoverDay.value.key)) : "");
    const hoverStyle = computed(() => ({
      "--pop-x": hoverCard.x + "px",
      "--pop-y": hoverCard.y + "px",
      "--pop-w": hoverCard.width + "px",
      "--arrow-x": hoverCard.arrowX + "px",
      "--pop-shift": hoverCard.above ? "7px" : "-7px"
    }));

    function pickHoverEntry(dateKey, entry) {
      closeHoverNow();
      if (dateKey !== selected.value) choose(dateKey);
      if (entry.kind === "due") open("assignment", entry.id);
      else if (entry.kind === "schedule" || entry.kind === "task") {
        nextTick(() => beginEdit(entry));
      }
    }

    async function saveEdit() {
      const targetDate = editForm.date || selected.value;
      const trimmedNote = editForm.note.trim();
      let saved = false;
      if (editForm.kind === "schedule") {
        saved = await updatePersonalSchedule(editForm.id, {
          title: editForm.title, date: targetDate, start: editForm.start, end: editForm.end,
          course: editForm.course, note: trimmedNote
        });
      } else if (editForm.kind === "task") {
        if (editForm.start || editForm.end) {
          saved = await addPersonalSchedule({
            title: editForm.title, date: targetDate, start: editForm.start, end: editForm.end,
            course: editForm.course, note: trimmedNote
          });
          if (saved) await removePersonalTask(editForm.id);
        } else {
          saved = await updatePersonalTask(editForm.id, {
            title: editForm.title, date: targetDate, priority: editForm.priority,
            course: editForm.course, note: trimmedNote
          });
        }
      }
      if (!saved) return;
      cancelEdit();
      if (isDay(targetDate) && targetDate !== selected.value) choose(targetDate);
    }

    async function convertToTask() {
      if (editForm.kind !== "schedule") return;
      const targetDate = editForm.date || selected.value;
      const created = await addPersonalTask(editForm.title, targetDate, {
        priority: "normal", course: editForm.course, note: editForm.note.trim()
      });
      if (!created) return;
      await removePersonalSchedule(editForm.id);
      cancelEdit();
      if (isDay(targetDate) && targetDate !== selected.value) choose(targetDate);
    }

    async function add() {
      const title = draft.value;
      const date = selected.value;
      const start = startTime.value, end = endTime.value;
      if (start || end) {
        if (await addPersonalSchedule({ title, date, start, end }) && draft.value === title && selected.value === date) {
          draft.value = "";
          startTime.value = "";
          endTime.value = "";
        }
        return;
      }
      if (await addPersonalTask(title, date) && draft.value === title && selected.value === date) draft.value = "";
    }

    onMounted(() => {
      window.addEventListener?.("scroll", closeHoverNow, { passive: true });
      window.addEventListener?.("resize", closeHoverNow, { passive: true });
    });
    onBeforeUnmount(() => {
      closeHoverNow();
      window.removeEventListener?.("scroll", closeHoverNow);
      window.removeEventListener?.("resize", closeHoverNow);
    });

    return {
      selected, draft, startTime, endTime, editForm, priorities, courseOptions,
      hoverDay, hoverDayTitle, hoverCard, hoverStyle, openHover, keepHover, scheduleCloseHover, closeHoverNow, pickHoverEntry,
      monthTitle, dayTitle, entries, cells, weekdays, choose, shift, add,
      beginEdit, cancelEdit, saveEdit, convertToTask,
      open, toggleComplete, changeTaskCheck, changeScheduleCheck, removePersonalSchedule, removePersonalTask,
      taskBusy, scheduleBusy, downloadWorkspaceIcs, toToday: () => choose(dayKey(new Date()))
    };
  },
  template: /* html */ `
    <div class="page planner-page">
      <PageHead :title="$t('日程日历')" :lede="$t('按日期查看课程安排、作业截止、个人日程和待办。')">
        <div class="planner-head-actions">
          <button type="button" class="btn ghost planner-ics-btn" @click="downloadWorkspaceIcs">
            <Icon name="download" :size="14" />{{ $t('导出 .ics 手机日历闹钟') }}
          </button>
          <span class="planner-zone"><Icon name="globe" :size="15"/>{{ $t('香港时间 GMT+8') }}</span>
        </div>
      </PageHead>
      <div class="planner-layout">
        <section class="dash-panel planner-month">
          <header class="planner-month-head"><h2>{{ $t(monthTitle) }}</h2><div><button type="button" class="btn planner-today" @click="toToday">{{ $t('今天') }}</button><button type="button" class="work-icon" :aria-label="$t('上个月')" @click="shift(-1)"><Icon name="left" :size="17"/></button><button type="button" class="work-icon" :aria-label="$t('下个月')" @click="shift(1)"><Icon name="chevron" :size="17"/></button></div></header>
          <div class="planner-grid">
            <span class="planner-weekday" v-for="d in weekdays" :key="d">{{ $t(d) }}</span>
            <button type="button" v-for="c in cells" :key="c.key" class="planner-cell" :class="{outside:c.outside,selected:c.key===selected,today:c.today,weekend:c.weekend,hovered:hoverDay?.key===c.key}" :aria-label="$t(c.key+'，'+c.total+' 项安排')" :aria-pressed="c.key===selected" @mouseenter="openHover(c,$event)" @mouseleave="scheduleCloseHover" @focus="c.total && openHover(c,$event)" @blur="scheduleCloseHover" @click="closeHoverNow();choose(c.key)">
              <span class="planner-cell-top"><span class="planner-number">{{ $t(c.number) }}</span><i v-if="c.total" class="planner-count-pill">{{ c.total }}</i></span>
              <span class="planner-previews">
                <span v-for="e in c.previews" :key="e.key" class="planner-preview" :class="{done:e.done}" :style="{'--entry':e.color}"><i></i><span>{{ $t(e.title) }}</span></span>
                <small v-if="c.total>2">{{ $t('+{0} 项更多', c.total-2) }}</small>
              </span>
            </button>
          </div>
          <p class="planner-legend"><span class="legend-due">{{ $t('作业截止') }}</span><span class="legend-task">{{ $t('个人待办') }}</span><span class="legend-event">{{ $t('课程与日程') }}</span></p>
        </section>
        <aside class="dash-panel planner-day">
          <header class="planner-day-head"><span><Icon name="calendar" :size="16"/>{{ $t('当日安排') }}</span><h2>{{ $t(dayTitle) }}</h2><small>{{ $t('{0} 项安排', entries.length) }}</small></header>
          <ul v-if="entries.length" class="planner-agenda">
            <li v-for="entry in entries" :key="entry.key" :class="{done:entry.done, 'is-editing':editForm.key===entry.key}" :style="{'--entry':entry.color}">
              <template v-if="editForm.key===entry.key">
                <form class="planner-edit-card" @submit.prevent="saveEdit" @keydown.esc.stop="cancelEdit">
                  <div class="planner-edit-head">
                    <span><Icon name="edit" :size="13"/>{{ $t(editForm.kind==='schedule' ? '修改个人日程' : '修改个人待办') }}</span>
                    <button v-if="editForm.kind==='schedule'" type="button" class="planner-convert-link" :disabled="taskBusy || scheduleBusy" @click="convertToTask">{{ $t('转为全天待办') }}</button>
                  </div>
                  <input class="planner-edit-title" v-model="editForm.title" required maxlength="240" :placeholder="$t('输入标题…')" :aria-label="$t('标题')" autocomplete="off">
                  <div class="planner-edit-grid">
                    <label><span>{{ $t('日期') }}</span><input type="date" v-model="editForm.date" required max="9999-12-31"></label>
                    <label v-if="editForm.kind==='task' && !editForm.start && !editForm.end"><span>{{ $t('优先级') }}</span><select v-model="editForm.priority"><option v-for="p in priorities" :key="p.value" :value="p.value">{{ $t(p.label) }}</option></select></label>
                    <label class="planner-edit-span"><span>{{ $t('关联课程') }}</span><select v-model="editForm.course"><option value="">{{ $t('无关联课程') }}</option><option v-for="c in courseOptions" :key="c.value" :value="c.value">{{ $t(c.label) }}</option></select></label>
                  </div>
                  <div class="planner-time-row planner-edit-times">
                    <label><span>{{ $t('开始') }}</span><input type="time" v-model="editForm.start" :required="editForm.kind==='schedule'" :aria-label="$t('开始时间')"></label>
                    <label><span>{{ $t('结束') }}</span><input type="time" v-model="editForm.end" :required="editForm.kind==='schedule'" :aria-label="$t('结束时间')"></label>
                  </div>
                  <small v-if="editForm.kind==='task' && !editForm.start && !editForm.end" class="planner-edit-hint">{{ $t('提示：填写开始与结束时间可将此待办升级为具体时间段日程。') }}</small>
                  <textarea class="planner-edit-note" rows="2" maxlength="280" v-model="editForm.note" :placeholder="$t('备注或具体执行步骤（选填）…')"></textarea>
                  <div class="planner-edit-actions">
                    <button type="button" class="btn" @click="cancelEdit">{{ $t('取消') }}</button>
                    <button type="submit" class="btn primary" :disabled="taskBusy || scheduleBusy || !editForm.title.trim()"><Icon name="check" :size="14"/>{{ $t('保存修改') }}</button>
                  </div>
                </form>
              </template>
              <template v-else>
                <span class="planner-event-icon"><Icon :name="entry.kind==='task' ? 'task' : entry.kind==='due' ? 'flag' : entry.kind==='schedule' ? 'clock' : 'calendar'" :size="16"/></span>
                <div class="planner-entry-body">
                  <small>{{ $t(entry.time) }}<template v-if="entry.end">{{ $t('–{0}', entry.end) }}</template> {{ $t('· {0}', entry.label) }}</small>
                  <button v-if="entry.kind==='due'" class="planner-entry-link" type="button" @click="open('assignment',entry.id)">{{ $t(entry.title) }}</button>
                  <button v-else-if="entry.kind==='schedule' || entry.kind==='task'" class="planner-entry-editable" type="button" :title="$t('点击编辑')" @click="beginEdit(entry)">{{ $t(entry.title) }}</button>
                  <strong v-else>{{ $t(entry.title) }}</strong>
                  <span v-if="entry.detail">{{ $t(entry.detail) }}</span>
                  <a v-if="entry.sourceUrl" class="link task-mail-source" :href="entry.sourceUrl" target="_blank" rel="noopener noreferrer">
                    <Icon name="mail" :size="13" />{{ $t('查看原邮件') }}
                  </a>
                </div>
                <div class="planner-entry-controls">
                  <label v-if="entry.kind==='task' || entry.kind==='schedule' || (entry.kind==='due' && !entry.submitted)" class="work-check"><input type="checkbox" :checked="entry.done" :disabled="(entry.kind==='task' && taskBusy) || (entry.kind==='schedule' && scheduleBusy)" :aria-label="$t((entry.done ? '重新打开 ' : '完成 ')+entry.title)" @change="entry.kind==='task' ? changeTaskCheck($event.currentTarget,entry.id) : entry.kind==='schedule' ? changeScheduleCheck($event.currentTarget,entry.id) : toggleComplete(entry.id)"><span><Icon name="check" :size="13"/></span></label>
                  <button v-if="entry.kind==='schedule' || entry.kind==='task'" type="button" class="work-icon planner-action-btn" :disabled="taskBusy || scheduleBusy" :title="$t('编辑')" :aria-label="$t('编辑 '+entry.title)" @click="beginEdit(entry)"><Icon name="edit" :size="14"/></button>
                  <button v-if="entry.kind==='schedule' || entry.kind==='task'" type="button" class="work-icon planner-action-btn planner-remove" :disabled="taskBusy || scheduleBusy" :title="$t('删除')" :aria-label="$t('删除 '+entry.title)" @click="entry.kind==='schedule' ? removePersonalSchedule(entry.id) : removePersonalTask(entry.id)"><Icon name="trash" :size="14"/></button>
                  <Icon v-else-if="entry.submitted" name="check" :size="15" :aria-label="$t('已提交')"/>
                </div>
              </template>
            </li>
          </ul>
          <div v-else class="planner-empty"><Icon name="calendar" :size="23"/><strong>{{ $t('这一天没有安排') }}</strong><span>{{ $t('可以在下方添加具体时间段日程，或让右上角「问问助手」为你定制。') }}</span></div>
          <form class="planner-add" @submit.prevent="add">
            <label for="calendar-task">{{ $t('在这一天添加日程或待办') }}</label>
            <div class="planner-time-row">
              <label><span>{{ $t('开始') }}</span><input type="time" v-model="startTime" :aria-label="$t('开始时间')"></label>
              <label><span>{{ $t('结束') }}</span><input type="time" v-model="endTime" :aria-label="$t('结束时间')"></label>
            </div>
            <div><input id="calendar-task" v-model="draft" required maxlength="240" :placeholder="$t(startTime || endTime ? '日程内容（如：备考 506）' : '待办或日程事项（选填上方时间）')" autocomplete="off"><button type="submit" class="btn primary" :disabled="taskBusy || scheduleBusy || !draft.trim()"><Icon name="plus" :size="15"/>{{ $t('添加') }}</button></div>
          </form>
        </aside>
      </div>
      <Transition name="planner-pop">
        <div v-if="hoverDay && hoverDay.all.length" class="planner-hover-card" :class="{above:hoverCard.above}" :style="hoverStyle" role="tooltip" @mouseenter="keepHover" @mouseleave="scheduleCloseHover">
          <header class="planner-hover-head">
            <div>
              <strong>{{ $t(hoverDayTitle) }}</strong>
              <span v-if="hoverDay.today" class="planner-hover-today">{{ $t('今天') }}</span>
            </div>
            <small>{{ $t('{0} 项安排', hoverDay.total) }}</small>
          </header>
          <ul class="planner-hover-list">
            <li v-for="item in hoverDay.all" :key="item.key" :class="{done:item.done}" :style="{'--entry':item.color}">
              <button type="button" class="planner-hover-row" @click="pickHoverEntry(hoverDay.key,item)">
                <span class="planner-hover-dot"><Icon :name="item.kind==='task' ? 'task' : item.kind==='due' ? 'flag' : item.kind==='schedule' ? 'clock' : 'calendar'" :size="13"/></span>
                <span class="planner-hover-main">
                  <span class="planner-hover-meta">
                    <time>{{ $t(item.time) }}<template v-if="item.end">{{ $t('–{0}', item.end) }}</template></time>
                    <em>{{ $t(item.label) }}</em>
                  </span>
                  <strong>{{ $t(item.title) }}</strong>
                  <small v-if="item.detail">{{ $t(item.detail) }}</small>
                </span>
                <span v-if="item.done" class="planner-hover-done"><Icon name="check" :size="12"/></span>
                <span v-else-if="item.kind==='schedule' || item.kind==='task'" class="planner-hover-edit"><Icon name="edit" :size="12"/></span>
              </button>
            </li>
          </ul>
          <footer class="planner-hover-foot">{{ $t('点击条目可直接查看或修改') }}</footer>
        </div>
      </Transition>
    </div>`
};
