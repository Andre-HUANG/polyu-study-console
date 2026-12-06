import { computed, nextTick, ref, watch } from "vue";
import Icon from "./Icon.js";
import { state } from "../store.js";
import { changeTaskCheck } from "../schedule.js";
import { dayKey, fmt, fromDayKey, outlookMessageHref } from "../utils.js";
import { addPersonalTask, personalTasks, refreshPersonalTasks, removePersonalTask, taskBusy, taskSync, updatePersonalTask } from "../personalTasks.js";

const priorities = [
  { value: "low", label: "普通" },
  { value: "normal", label: "重要" },
  { value: "high", label: "紧急" }
];

export default {
  components: { Icon },
  setup() {
    const title = ref(""), date = ref(""), priority = ref("low"), course = ref(""), note = ref("");
    const editing = ref(null), titleInput = ref(null), showDone = ref(false);
    const doneCount = computed(() => personalTasks.value.filter(t => t.done).length);
    const visible = computed(() => personalTasks.value.filter(t => !t.done || showDone.value));
    const courseOptions = computed(() => {
      const choices = new Map();
      for (const c of state.courses) {
        const name = c.name || c.code;
        if (!name) continue;
        const value = [...name].length <= 80 ? name : [...(c.code || name)].slice(0, 80).join("");
        choices.set(value, name);
      }
      if (course.value && !choices.has(course.value)) choices.set(course.value, course.value);
      return [...choices].map(([value, label]) => ({ value, label }));
    });
    function clear() {
      editing.value = null;
      title.value = "";
      date.value = "";
      priority.value = "low";
      course.value = "";
      note.value = "";
    }
    async function add() {
      const extra = { priority: priority.value, course: course.value, note: note.value.trim() };
      const saved = editing.value
        ? await updatePersonalTask(editing.value, { title: title.value, date: date.value, ...extra })
        : await addPersonalTask(title.value, date.value, extra);
      if (!saved) return;
      clear();
      titleInput.value?.focus();
    }
    function edit(task) {
      editing.value = task.id;
      title.value = task.title;
      date.value = task.date || "";
      priority.value = task.priority || "normal";
      course.value = task.course || "";
      note.value = task.note || "";
      titleInput.value?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      titleInput.value?.focus();
    }
    watch(() => personalTasks.value.find(t => t.id === state.routeParams?.task), async task => {
      if (!task) return;
      if (task.done) showDone.value = true;
      await nextTick();
      const el = document.getElementById?.("personal-task-" + task.id);
      el?.scrollIntoView({ block: "center" });
      el?.focus({ preventScroll: true });
    }, { immediate: true });
    return {
      state, title, date, priority, course, note, editing, titleInput, showDone, doneCount, visible, personalTasks, courseOptions,
      priorities, clear, edit, add, changeTaskCheck, removePersonalTask, refreshPersonalTasks, taskBusy, taskSync, outlookMessageHref,
      priorityLabel: value => priorities.find(p => p.value === value)?.label || "重要",
      dueText: key => key === dayKey(new Date()) ? "今天到期" : fmt.short.format(fromDayKey(key)),
      overdue: key => key < dayKey(new Date())
    };
  },
  template: /* html */ `
    <section id="work-tasks" tabindex="-1" class="dash-panel work-tasks" aria-labelledby="personal-tasks-title">
      <header class="dash-panel-head">
        <h2 id="personal-tasks-title"><Icon name="task"/>{{ $t('我的待办') }}</h2>
        <button v-if="taskSync.server" class="dash-text-link" type="button" @click="refreshPersonalTasks()" :disabled="taskSync.reading"><Icon name="cloud" :size="15"/>{{ $t(taskSync.reading ? '刷新中…' : '服务器同步') }}</button>
        <span v-else class="dash-subtle">{{ $t('本机保存') }}</span>
      </header>
      <p v-if="taskSync.server && taskSync.error" class="work-error" role="status">{{ $t(taskSync.error) }}</p>
      <form class="work-form" :class="{'is-editing': editing}" @submit.prevent="add">
        <label class="work-title-input"><Icon :name="editing ? 'edit' : 'plus'" :size="17"/><input ref="titleInput" v-model="title" required maxlength="240" :disabled="taskSync.writing" :placeholder="$t(editing ? '修改待办标题…' : '添加一项个人待办…')" :aria-label="$t('待办事项')" autocomplete="off"></label>
        <div class="work-options">
          <label><span>{{ $t('到期日期') }}</span><input type="date" v-model="date" max="9999-12-31" :disabled="taskSync.writing" :aria-label="$t('到期日期')"></label>
          <label><span>{{ $t('优先级') }}</span><select v-model="priority" :disabled="taskSync.writing"><option v-for="p in priorities" :key="p.value" :value="p.value">{{ $t(p.label) }}</option></select></label>
          <label class="work-course"><span>{{ $t('关联课程') }}</span><select v-model="course" :disabled="taskSync.writing"><option value="">{{ $t('无关联课程') }}</option><option v-for="c in courseOptions" :key="c.value" :value="c.value">{{ $t(c.label) }}</option></select></label>
        </div>
        <label v-if="editing || note" class="work-note-field"><span>{{ $t('备注说明') }}</span><input v-model="note" maxlength="280" :disabled="taskSync.writing" :placeholder="$t('选填备注说明…')" autocomplete="off"></label>
        <div class="work-form-actions"><button v-if="editing" class="btn" type="button" @click="clear">{{ $t('取消') }}</button><button type="submit" class="btn primary" :disabled="taskBusy || !title.trim()"><Icon :name="editing ? 'check' : 'plus'" :size="14"/>{{ $t(editing ? '保存修改' : '添加待办') }}</button></div>
      </form>
      <p v-if="!personalTasks.length" class="work-empty">{{ $t('还没有待办，写下今天想完成的第一件事。') }}</p>
      <ul v-else class="work-list">
        <li v-for="task in visible" :key="task.id" :id="'personal-task-'+task.id" tabindex="-1" :class="{done:task.done, editing:editing===task.id}">
          <label class="work-check"><input type="checkbox" :checked="task.done" :disabled="taskBusy" @change="changeTaskCheck($event.currentTarget,task.id)" :aria-label="$t((task.done ? '重新打开 ' : '完成 ')+task.title)"><span><Icon name="check" :size="13"/></span></label>
          <div class="work-info">
            <strong class="work-info-title" @click="edit(task)">{{ $t(task.title) }}</strong>
            <p v-if="task.note" class="work-note-preview">{{ task.note }}</p>
            <div>
              <span class="work-priority" :class="'p-'+(task.priority || 'normal')"><i></i>{{ $t(priorityLabel(task.priority)) }}</span>
              <span v-if="task.course" class="work-course-label">{{ $t(task.course) }}</span>
              <time v-if="task.date" :class="{late:!task.done && overdue(task.date), due:!task.done && dueText(task.date)==='今天到期'}" :datetime="task.date">{{ $t('{0}{1}', !task.done && overdue(task.date) ? '已逾期 · ' : '', dueText(task.date)) }}</time>
              <a v-if="outlookMessageHref(task.sourceUrl)" class="link task-mail-source" :href="outlookMessageHref(task.sourceUrl)" target="_blank" rel="noopener noreferrer">
                <Icon name="mail" :size="13" />{{ $t('查看原邮件') }}
              </a>
            </div>
          </div>
          <button type="button" class="work-icon" :disabled="taskBusy" :title="$t('编辑')" :aria-label="$t('编辑 '+task.title)" @click="edit(task)"><Icon name="edit" :size="15"/></button>
          <button type="button" class="work-icon" :disabled="taskBusy" :title="$t('删除')" :aria-label="$t('删除 '+task.title)" @click="removePersonalTask(task.id)"><Icon name="trash" :size="15"/></button>
        </li>
      </ul>
      <button v-if="doneCount" type="button" class="dash-text-link work-completed" :aria-expanded="showDone" @click="showDone=!showDone"><Icon name="chevron" :size="13" :style="{transform:showDone?'rotate(90deg)':''}"/>{{ $t('已完成 {0} 项', doneCount) }}</button>
    </section>`
};
