import { computed, ref, watch } from "vue";
import Icon from "./Icon.js";
import { Toggle } from "./ui.js";
import { go, mailLive, openMail, refreshMailBrief, saveMailBriefSchedule, state } from "../store.js";
import { fmt } from "../utils.js";

export default {
  props: { compact: Boolean },
  components: { Icon, Toggle },
  setup(props) {
    const brief = state.mailBrief;
    const enabled = ref(brief.schedule.enabled);
    const time = ref(brief.schedule.time);
    watch(() => brief.schedule.enabled, value => { enabled.value = value; });
    watch(() => brief.schedule.time, value => { time.value = value; });
    const available = computed(() => state.integration.outlook.briefAvailable);
    const ready = computed(() => available.value && mailLive.value && state.integration.ai.configured);
    const busy = computed(() => brief.running || brief.refreshing);
    const dirty = computed(() => enabled.value !== brief.schedule.enabled || time.value !== brief.schedule.time);
    const items = computed(() => (brief.result?.items || []).slice(0, props.compact ? 2 : 4));
    const message = computed(() => {
      if (busy.value) return "正在生成今日简报…";
      if (!available.value) return state.integration.loading ? "正在检查邮箱连接…" : "请在本机工作台查看邮箱简报。";
      if (!mailLive.value) return "连接理大邮箱后即可生成今日简报。";
      if (brief.result?.count === 0) return "今天还没有收到邮件。";
      if (!state.integration.ai.configured) return "配置 AI 后即可生成邮箱简报。";
      return "今日简报尚未生成。";
    });

    const sourceIsLoaded = item => state.mails.some(mail => mail.id === item.id);
    const timeOf = value => fmt.time.format(new Date(value));
    return {
      state, brief, enabled, time, available, ready, busy, dirty, items, message, timeOf, sourceIsLoaded, go, openMail, refreshMailBrief,
      save: () => saveMailBriefSchedule({ enabled: enabled.value, time: time.value, language: state.preferences.language })
    };
  },
  template: /* html */ `
    <section class="dash-panel mail-brief-panel"
      :id="compact ? null : 'mail-brief'" :tabindex="compact ? null : -1" :aria-label="$t('今日邮箱简报')">
      <header class="dash-panel-head">
        <h2><Icon name="sparkles"/>{{ $t('今日邮箱简报') }}</h2>
        <button v-if="compact" type="button" class="dash-text-link" @click="go('inbox', { section: 'brief' })">
          {{ $t('查看简报') }} <Icon name="arrow" :size="13"/>
        </button>
        <button v-else-if="available" type="button" class="btn ghost" :disabled="!ready || busy || brief.saving" @click="refreshMailBrief()">
          <Icon name="refresh" :size="15" :class="{spin: busy}" />{{ $t(busy ? '正在刷新简报…' : '刷新简报') }}
        </button>
      </header>

      <div v-if="brief.result?.count" class="mail-brief-content">
        <p class="mail-brief-meta">{{ $t('根据今天收到的 {0} 封邮件生成', brief.result.count) }} ·
          <time :datetime="brief.result.generatedAt">{{ $t('{0} 更新', timeOf(brief.result.generatedAt)) }}</time>
        </p>
        <p class="mail-brief-summary">{{ brief.result.summary }}</p>
        <ul v-if="items.length" class="mail-brief-items">
          <li v-for="item in items" :key="item.id">
            <button v-if="sourceIsLoaded(item)" type="button" class="link" @click="openMail(item.id)">{{ item.subject }}</button>
            <a v-else-if="item.link" class="link" :href="item.link" target="_blank" rel="noreferrer">{{ item.subject }}</a>
            <strong v-else>{{ item.subject }}</strong>
            <p>{{ item.note }}</p>
          </li>
        </ul>
        <p v-for="warning in brief.result.warnings" :key="warning" class="mail-brief-meta">{{ $t(warning) }}</p>
      </div>
      <div v-else class="dash-small-empty mail-brief-empty" role="status">
        <Icon name="mail"/>
        <span>{{ $t(message) }}</span>
        <time v-if="brief.result?.count === 0" class="mail-brief-meta" :datetime="brief.result.generatedAt">
          {{ $t('{0} 更新', timeOf(brief.result.generatedAt)) }}
        </time>
        <button v-if="!compact && available && mailLive && !state.integration.ai.configured" class="link" type="button"
          @click="go('settings', {section: 'ai'})">{{ $t('配置 AI') }}</button>
      </div>
      <p v-if="brief.error || brief.autoError" class="mail-brief-error" role="status">{{ $t(brief.error || brief.autoError) }}</p>

      <form v-if="!compact && available" class="mail-brief-schedule" @submit.prevent="save()">
        <fieldset :disabled="brief.saving">
          <legend>{{ $t('每日自动刷新') }}</legend>
          <div class="mail-brief-schedule-controls">
            <Toggle v-model="enabled" :label="$t('每日自动刷新')" />
            <label>{{ $t('刷新时间') }}<input v-model="time" type="time" required /></label>
            <button type="submit" class="btn ghost" :disabled="!dirty">{{ $t(brief.saving ? '正在保存…' : '保存时间') }}</button>
          </div>
          <p>{{ $t('按这台设备的时间运行。错过的简报会在当天再次打开时补刷。') }}</p>
          <p v-if="enabled">{{ $t('自动刷新时，今日邮件会发送给当前 AI 服务。') }}</p>
        </fieldset>
      </form>
    </section>`
};
