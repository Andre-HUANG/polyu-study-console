import { computed } from "vue";
import Icon from "./Icon.js";
import { go, open } from "../store.js";
import { scheduleByDay } from "../schedule.js";
import { addDays, dayKey, fmt, fromDayKey, hkParts } from "../utils.js";

export default {
  components: { Icon },
  setup() {
    const days = computed(() => {
      const today = dayKey(new Date());
      const list = Array.from({ length: 14 }, (_, i) => {
        const key = addDays(today, i);
        const entries = scheduleByDay.value.get(key) || [];
        const due = entries.filter(e => e.kind === "due" && !e.done);
        const tasks = entries.filter(e => e.kind === "task" && !e.done);
        const weekday = hkParts(fromDayKey(key)).wd;
        return { key, number: Number(key.slice(-2)), weekday: i ? fmt.weekday.format(fromDayKey(key)) : "今天",
          weekend: weekday === 0 || weekday === 6, due, tasks, load: due.length * 2 + tasks.length };
      });
      // A deadline weighs twice a personal task. Bars are relative to the busiest day (at least
      // two deadlines' worth), and only a day holding that much is flagged as busy.
      const peak = Math.max(4, ...list.map(day => day.load));
      return list.map(day => ({ ...day, level: day.load / peak, busy: day.load >= 4 }));
    });
    return { days, go, open, count: computed(() => days.value.reduce((sum, day) => sum + day.due.length, 0)) };
  },
  template: /* html */ `
    <section class="dash-panel dash-rail" :aria-label="$t('未来 14 天时间轴')">
      <header class="dash-panel-head"><h2><Icon name="calendar"/>{{ $t('未来 14 天时间轴') }}</h2><span class="dash-subtle">{{ $t('{0} 项作业截止', count) }}</span></header>
      <div class="rail-scroll"><div class="dash-rail-days"><div v-for="(d,i) in days" :key="d.key" class="dash-rail-day"
        :class="{ current: i === 0, weekend: d.weekend, busy: d.busy }" :style="{ '--load': d.level, '--i': i }">
        <button type="button" class="rail-day-open" :aria-label="$t('查看 '+d.key+' 的日历')" @click="go('calendar',{date:d.key})"><small>{{ $t(d.weekday) }}</small><strong>{{ $t(d.number) }}</strong></button>
        <button v-for="e in d.due.slice(0,2)" type="button" class="rail-assignment" :title="$t(e.title)" @click="open('assignment',e.id)">{{ $t(e.title) }}</button>
        <button v-if="d.tasks.length || d.due.length>2" type="button" class="rail-markers" :aria-label="$t('查看 '+d.key+' 的全部安排')" @click="go('calendar',{date:d.key})"><i v-for="t in d.tasks.slice(0,3)" :key="t.key" :title="$t(t.title)"></i><small v-if="d.due.length>2">{{ $t('+{0}', d.due.length-2) }}</small></button>
        <span class="rail-heat" aria-hidden="true"><i></i></span>
      </div></div></div>
      <p class="planner-legend"><span class="legend-due">{{ $t('作业截止') }}</span><span class="legend-task">{{ $t('个人待办') }}</span><span class="legend-heat">{{ $t('柱高表示当天繁忙度') }}</span></p>
    </section>`
};
