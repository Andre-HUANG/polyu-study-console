import { computed, onBeforeUnmount, onMounted } from "vue";
import Icon from "./Icon.js";
import { state } from "../store.js";
import { shortCourseCode } from "../courseFilters.js";
import {
  finishFocusSession,
  focusClockText,
  focusProgress,
  focusState,
  selectFocusPreset,
  toggleFocusTimer
} from "../focusTimer.js";

export default {
  name: "FocusTimerCapsule",
  components: { Icon },
  setup() {
    const isStarted = computed(() => focusState.running || focusState.remainingSec < focusState.durationSec);
    const coursePresets = computed(() =>
      state.courses.slice(0, 5).map(c => shortCourseCode(c.code, c.name) || c.name)
    );
    const topTopics = computed(() =>
      Object.entries(focusState.stats.byTopic || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
    );

    function onDocClick(e) {
      if (!focusState.popoverOpen) return;
      if (!e.target?.closest?.(".focus-capsule-wrap")) {
        focusState.popoverOpen = false;
      }
    }

    onMounted(() => document.addEventListener?.("mousedown", onDocClick));
    onBeforeUnmount(() => document.removeEventListener?.("mousedown", onDocClick));

    return {
      focusState,
      focusClockText,
      focusProgress,
      isStarted,
      coursePresets,
      topTopics,
      toggleFocusTimer,
      selectFocusPreset,
      finishFocusSession
    };
  },
  template: /* html */ `
    <div class="focus-capsule-wrap">
      <button
        type="button"
        class="focus-capsule-btn"
        :class="{ idle: !isStarted, running: focusState.running, paused: !focusState.running && isStarted, rest: focusState.mode === 'break' }"
        :aria-expanded="focusState.popoverOpen"
        :title="$t('番茄专注计时与本周学时')"
        :aria-label="isStarted ? $t('番茄专注计时器') + ' ' + focusClockText : $t('番茄专注计时器')"
        @click="focusState.popoverOpen = !focusState.popoverOpen"
      >
        <Icon v-if="!isStarted" name="clock" :size="18" /><i v-else class="focus-dot" aria-hidden="true"></i>
        <span class="focus-clock">{{ isStarted ? focusClockText : $t('专注') }}</span>
        <small v-if="isStarted && focusState.topic" class="focus-topic-chip">{{ focusState.topic }}</small>
      </button>

      <div v-if="focusState.popoverOpen" class="focus-popover" role="dialog" :aria-label="$t('番茄专注计时器')">
        <header class="focus-pop-head">
          <div>
            <strong>{{ $t(focusState.mode === 'break' ? '☕ 课间小憩' : '🍅 沉浸式番茄专注') }}</strong>
            <small>{{ $t('本周已专注 {0} 分钟 · {1} 轮', focusState.stats.weekMinutes, focusState.stats.sessions) }}</small>
          </div>
          <div class="focus-presets">
            <button type="button" :class="{ on: focusState.mode==='focus' && focusState.durationSec===1500 }" @click="selectFocusPreset(25, 'focus')">25m</button>
            <button type="button" :class="{ on: focusState.mode==='focus' && focusState.durationSec===2700 }" @click="selectFocusPreset(45, 'focus')">45m</button>
            <button type="button" :class="{ on: focusState.mode==='break' }" @click="selectFocusPreset(5, 'break')">{{ $t('5m 休') }}</button>
          </div>
        </header>

        <div class="focus-pop-clock">
          <span>{{ focusClockText }}</span>
          <div class="focus-bar"><i :style="{ width: (focusProgress * 100).toFixed(1) + '%' }"></i></div>
        </div>

        <div class="focus-topic-box">
          <input v-model="focusState.topic" maxlength="60" :aria-label="$t('专注主题')" :placeholder="$t('绑定复习科目或事项（如：GS506 / 雅思听力）')" />
          <div v-if="coursePresets.length" class="focus-quick-tags">
            <button v-for="tag in coursePresets" :key="tag" type="button" @click="focusState.topic = tag">{{ tag }}</button>
          </div>
        </div>

        <div class="focus-pop-actions">
          <button type="button" class="btn primary focus-main-btn" @click="toggleFocusTimer">
            {{ $t(focusState.running ? '⏸ 暂停计时' : isStarted ? '▶ 继续专注' : '▶ 开始专注') }}
          </button>
          <button v-if="isStarted" type="button" class="btn ghost focus-sub-btn" @click="finishFocusSession({ early: true })">
            {{ $t('结算并完成') }}
          </button>
          <button v-if="isStarted" type="button" class="btn ghost focus-sub-btn" @click="selectFocusPreset(Math.round(focusState.durationSec / 60), focusState.mode)">
            {{ $t('重置') }}
          </button>
        </div>

        <footer v-if="topTopics.length" class="focus-stats-foot">
          <span v-for="[name, mins] in topTopics" :key="name"><b>{{ name }}</b> {{ mins }}m</span>
        </footer>
      </div>
    </div>
  `
};
