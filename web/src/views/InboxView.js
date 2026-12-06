import { computed, nextTick, ref, watch } from "vue";
import Icon from "../components/Icon.js";
import MailBrief from "../components/MailBrief.js";
import { PageHead, Segmented, Empty } from "../components/ui.js";
import {
  state, privateServer, go, unreadCount, priorityMails, mailLive, rewriteMail, copySummary, open, toast, syncOutlook, autoAi, changePrivateConnection, mailRanges, changeMailRange
} from "../store.js";
import { daysUntil, fmt } from "../utils.js";
import { makeTranslator } from "../i18n.js";
import { mailTaskId, mailTaskSuggestions } from "../mailActions.js";
import { addPersonalTask, personalTasks, taskBusy } from "../personalTasks.js";

export default {
  components: { Icon, MailBrief, PageHead, Segmented, Empty },
  setup() {
    const ib = state.inbox;
    const t = makeTranslator(state);
    const english = computed(() => state.preferences.language === "en");
    const defaultTranslation = () => !english.value && state.preferences.chineseFirst;
    watch(english, () => { ib.showTranslation = defaultTranslation(); }, { immediate: true });
    const list = computed(() => {
      if (ib.filter === "priority") return priorityMails.value;
      if (ib.filter === "all") return state.mails;
      return state.mails.filter((m) => ib.filter === "unread" ? m.unread : !m.unread);
    });
    const pageSize = 50;
    const page = ref(1);
    const mailList = ref(null);
    function turnPage(step) {
      page.value += step;
      mailList.value?.scrollTo({ top: 0 });
    }
    const pageCount = computed(() => Math.max(1, Math.ceil(list.value.length / pageSize)));
    const visibleMails = computed(() => list.value.slice((page.value - 1) * pageSize, page.value * pageSize));
    const first = computed(() => (page.value - 1) * pageSize + 1);
    const last = computed(() => Math.min(page.value * pageSize, list.value.length));
    watch(() => ib.filter, () => { page.value = 1; });
    watch(pageCount, count => { page.value = Math.min(page.value, count); });
    watch(() => ib.selected, id => {
      const index = list.value.findIndex(item => item.id === id);
      if (index >= 0) page.value = Math.floor(index / pageSize) + 1;
    });
    watch(() => state.routeParams.section, section => {
      if (state.route === "inbox" && section === "brief") nextTick(() => document.getElementById("mail-brief")?.focus());
    }, { immediate: true });

    const mail = computed(() => {
      if (ib.readerOpen && ib.filter === "unread") return state.mails.find((m) => m.id === ib.selected) || list.value[0];
      return list.value.find((m) => m.id === ib.selected) || list.value[0];
    });
    const ai = computed(() => state.integration.ai.configured);
    watch(mail, (current) => { if (!current) ib.readerOpen = false; }, { immediate: true });

    const summaries = computed(() => mailTaskSuggestions(mail.value));
    const actions = ref([]);
    const addingAction = ref(false);
    const taskIds = computed(() => new Set(personalTasks.value.map(task => task.id)));
    watch(summaries, async (rows, _, onCleanup) => {
      // An earlier digest can complete after the reader navigates to a different message.
      let current = true;
      onCleanup(() => { current = false; });
      actions.value = rows;
      const hashed = await Promise.all(rows.map(async row => ({ ...row, id: await mailTaskId(row) })));
      if (current) actions.value = hashed;
    }, { immediate: true });

    async function addAction(item) {
      if (!item.id || addingAction.value || taskBusy.value) return;
      addingAction.value = true;
      try {
        const extra = { note: item.deadline, ...(item.url && { sourceUrl: item.url }) };
        if (await addPersonalTask(item.title, item.date, extra, item.id)) {
          toast("已加入待办", { tone: "success" });
        }
      } finally {
        addingAction.value = false;
      }
    }

    function setFilter(value) {
      ib.filter = value;
      ib.selected = null;
      ib.readerOpen = false;
    }
    function select(m) {
      m.unread = false; // local only; the mailbox itself is never changed
      ib.selected = m.id;
      ib.readerOpen = true;
      ib.showTranslation = defaultTranslation();
      autoAi(m);
    }
    const lede = computed(() => {
      const o = state.integration.outlook;
      const synced = state.mailSync.lastSync ? new Date(state.mailSync.lastSync) : null;
      if (privateServer) {
        if (!o.configured) return t("连接学校 Outlook 后，这里会显示收件箱内带有旗标或高重要性的邮件。");
        const source = o.source === "graph" ? "Microsoft Graph" : o.source === "browser" ? "服务器 Chrome" : "Mac";
        return synced
          ? t("来自 {0} 的重点邮件，上次更新于 {1}。打开原邮件可查看全文。", source, fmt.short.format(synced) + " " + fmt.time.format(synced))
          : t("来自 {0} 的重点邮件。打开原邮件可查看全文。", source);
      }
      if (!mailLive.value) return t("当前为演示邮件。连接学校 Microsoft 365 后，可在这里跟进收件箱的旗标和高重要性邮件。");
      if (state.mailSync.busy && !synced) return t("正在读取邮件…");
      const from = "Outlook 网页版";
      return synced ? t("来自{0}，{1} 同步。只读，不会改动你的邮箱。", from, fmt.time.format(synced))
        : t("来自{0}。只读，不会改动你的邮箱。", from);
    });
    const listSubject = m => english.value ? m.subjectEn || m.subject : m.translatedSubject || m.subject;
    function timeOf(m) {
      if (!m.receivedAt) return t(m.time);
      const stamp = new Date(m.receivedAt);
      if (!Number.isFinite(stamp.getTime())) return t(m.time);
      const age = -daysUntil(m.receivedAt);
      if (age <= 0) return fmt.time.format(stamp);
      if (age === 1) return t("昨天");
      return (age < 7 ? fmt.weekday : fmt.short).format(stamp);
    }
    const subject = (m) => (ib.showTranslation ? m.translatedSubject || m.subject : m.subjectEn || m.subject);
    const body = (m) => (ib.showTranslation && m.translation ? m.translation : m.original);
    function primary(m) {
      if (m.assignment) open("assignment", m.assignment);
      else toast("演示邮件：连接 Outlook 后这里会打开对应页面");
    }

    return {
      state, privateServer, go, ib, list, mail, ai, lede, mailRanges, changeMailRange,
      actions, addingAction, addAction, taskIds, taskBusy,
      page, pageCount, mailList, turnPage, visibleMails, first, last, listSubject, timeOf, select, setFilter, subject, body, primary, rewriteMail, copySummary, open, syncOutlook,
      mailLive,
      readFlagged: () => state.integration.outlook.source === "graph"
        ? syncOutlook({ force: true }) : changePrivateConnection("browser-outlook", "POST"),
      filters: computed(() => [
        { value: "priority", label: "重点" },
        { value: "all", label: "全部" },
        { value: "unread", label: "未读", count: unreadCount.value },
        { value: "read", label: "已读" }
      ]),
      langs: [{ value: true, label: "中文" }, { value: false, label: "原文" }],
      busy: (task) => state.aiBusy?.task === task && state.aiBusy?.mailId === mail.value?.id
    };
  },
  template: /* html */ `
    <div class="page inbox-page">
      <PageHead :title="$t('理大邮箱')" :lede="lede">
        <label v-if="!privateServer && mailLive" class="mail-sync-range">
          {{ $t('同步范围') }}
          <select :value="state.mailSync.range" :disabled="state.mailSync.busy" @change="changeMailRange($event.target.value)">
            <option v-for="range in mailRanges" :key="range" :value="range">{{ $t(range === 'all' ? '全部邮件' : '最新 {0} 封', range) }}</option>
          </select>
        </label>
        <button v-if="mailLive" class="btn ghost" type="button" :disabled="state.mailSync.busy" @click="syncOutlook({ force: true })">
          <Icon name="refresh" :size="16" :class="{ spin: state.mailSync.busy }" />{{ $t(state.mailSync.busy ? '同步中' : '刷新邮件') }}
        </button>
        <button v-if="privateServer" class="btn" :class="mailLive ? 'ghost' : 'primary'" type="button" @click="go('settings')">{{ $t(mailLive ? '管理连接' : '连接学校邮箱') }}</button>
        <button v-if="!privateServer" class="btn" :class="mailLive ? 'ghost' : 'primary'" type="button" @click="open('outlook')">
          <Icon name="mail" :size="16" />{{ $t(mailLive ? '管理连接' : '连接理大邮箱') }}
        </button>
      </PageHead>

      <MailBrief />
      <p v-if="state.mailSync.loadedRange" class="mail-sync-result" role="status">
        {{ $t(state.mailSync.inboxComplete ? '已同步收件箱全部 {0} 封邮件' : state.mailSync.inboxTotal === null ? '已同步 {0} 封邮件' : '已同步 {0} 封，收件箱共 {1} 封', state.mails.length, state.mailSync.inboxTotal) }}
      </p>
      <p v-if="state.mailSync.error && !state.mailSync.busy" class="notice inbox-notice">
        {{ $t(state.mailSync.error) }}
      </p>
      <p v-for="w in state.mailSync.warnings" :key="w" class="notice inbox-notice soft">{{ $t(w) }}</p>

      <section v-if="!state.mails.length && state.app.browserEnabled && !state.mailSync.busy" class="mail-guide">
        <div class="guide-heading"><span class="guide-symbol"><Icon name="mail" :size="24" /></span><div><h2>{{ $t('从 Outlook 收集重点邮件') }}</h2><p>{{ $t('工作台会整理你已标记或设为高重要性的邮件。') }}</p></div></div>
        <ol class="mail-steps">
          <li><Icon name="globe"/><strong>{{ $t('登录学校 Outlook') }}</strong><span>{{ $t('在服务器 Chrome 打开学校邮箱。') }}</span></li>
          <li><Icon name="flag"/><strong>{{ $t('筛选已标记邮件') }}</strong><span>{{ $t('在收件箱选择“已标记”，保留这个视图。') }}</span></li>
          <li><Icon name="download"/><strong>{{ $t('读取到工作台') }}</strong><span>{{ $t('返回此页读取，查看邮件和摘要。') }}</span></li>
        </ol>
        <div class="guide-actions"><a class="btn ghost" href="/api/browser/ticket" target="_blank" rel="noopener noreferrer">{{ $t('打开服务器 Chrome') }} <Icon name="external" :size="14"/></a>
          <button class="btn primary" type="button" :disabled="!!state.mailSync.connecting" @click="readFlagged()"><Icon name="download" :size="15"/>{{ $t('读取已标记邮件') }}</button></div>
      </section>
      <Empty v-else-if="!state.mails.length" icon="mail" :title="$t(state.mailSync.busy ? '正在读取邮件…' : state.mailSync.error ? '邮件尚未载入' : privateServer ? (mailLive ? '没有需要跟进的重点邮件' : '尚未连接学校邮箱') : '收件箱里没有邮件')" />

      <div v-else class="inbox" :class="{ reading: ib.readerOpen }">
        <div ref="mailList" class="mail-list">
          <div class="mail-list-head">
            <Segmented :model-value="ib.filter" :options="filters" :label="$t('筛选邮件')" @update:model-value="setFilter" />
            <nav v-if="pageCount > 1" class="mail-list-pages" :aria-label="$t('邮件分页')">
              <button type="button" class="btn ghost" :disabled="page <= 1" @click="turnPage(-1)">{{ $t('上一页') }}</button>
              <span role="status">{{ $t('第 {0}–{1} 封，共 {2} 封', first, last, list.length) }}</span>
              <button type="button" class="btn ghost" :disabled="page >= pageCount" @click="turnPage(1)">{{ $t('下一页') }}</button>
            </nav>
          </div>
          <button v-for="m in visibleMails" :key="m.id" type="button" class="mail-item"
            :class="{ unread: m.unread, on: m.id === mail?.id }" @click="select(m)">
            <span class="mail-avatar">{{ $t(m.source) }}</span>
            <span class="mail-item-copy">
              <span class="mail-item-top"><strong>{{ m.sender }}</strong><small>{{ timeOf(m) }}</small></span>
              <span class="mail-item-subject"><span v-if="m.flagged || m.important" class="mail-mark" :title="$t(m.flagged ? '已加旗标' : '高重要性')"><Icon :name="m.flagged ? 'flag' : 'important'" :size="13" /><span class="mail-marker-name">{{ $t(m.flagged ? '已加旗标' : '高重要性') }}</span></span>{{ listSubject(m) }}</span>
              <span class="mail-item-preview">{{ $t(m.summary ? m.summary[0] : m.preview) }}</span>
            </span>
          </button>
          <p v-if="!list.length" class="muted pad">{{ $t(ib.filter === 'priority' ? '这里会显示 Outlook 收件箱中已加旗标或设为高重要性的邮件。' : '没有符合条件的邮件。') }}</p>
        </div>

        <article v-if="mail" class="reader">
          <div class="reader-bar">
            <button class="icon-btn back" type="button" :aria-label="$t('返回邮件列表')" @click="ib.readerOpen = false"><Icon name="left" /></button>
            <span class="reader-tag">{{ $t(mail.tag) }}</span>
            <Segmented v-model="ib.showTranslation" :options="langs" :label="$t('语言')" />
          </div>
          <h2 class="reader-subject">{{ subject(mail) }}</h2>
          <p v-if="mail.flagged || mail.important" class="reader-marks"><span v-if="mail.flagged"><Icon name="flag" :size="14" />{{ $t('已加旗标') }}</span><span v-if="mail.important"><Icon name="important" :size="14" />{{ $t('高重要性') }}</span></p>
          <p class="reader-from"><strong>{{ $t(mail.sender) }}</strong> {{ $t(mail.senderEmail) }}<span>{{ timeOf(mail) }}</span></p>

          <section v-if="state.preferences.conciseSummary" class="brief" :class="{ pending: !mail.summary }">
            <header>
              <span><Icon name="sparkles" :size="15" />{{ $t('摘要') }}</span>
              <button v-if="mail.summary" class="link" type="button" :disabled="!!state.aiBusy || !ai" @click="rewriteMail('summarize', mail)">
                {{ $t(busy('summarize') ? '正在生成…' : '重新生成摘要') }}
              </button>
            </header>
            <div v-if="mail.summary" class="brief-result">
              <p v-if="mail.summary.length === 1">{{ $t(mail.summary[0]) }}</p>
              <ul v-else><li v-for="(line, index) in mail.summary" :key="index">{{ $t(line) }}</li></ul>
              <section v-if="mail.deadlines?.length" class="brief-detail">
                <h3>{{ $t('截止时间') }}</h3>
                <ul><li v-for="(line, index) in mail.deadlines" :key="index">{{ line }}</li></ul>
              </section>
              <section v-if="actions.length" class="brief-detail">
                <h3>{{ $t('要做的事') }}</h3>
                <ul class="brief-actions">
                  <li v-for="item in actions" :key="item.title">
                    <div>
                      <p>{{ item.title }}</p>
                      <small v-if="item.deadline">{{ $t('截止 · {0}', item.deadline) }}</small>
                    </div>
                    <button v-if="taskIds.has(item.id)" class="btn ghost" type="button" @click="go('home', { task: item.id })">
                      <Icon name="check" :size="13" />{{ $t('查看待办') }}
                    </button>
                    <button v-else class="btn ghost" type="button" :disabled="!item.id || taskBusy || addingAction"
                      :aria-label="$t('将 {0} 加入待办', item.title)" @click="addAction(item)">
                      <Icon name="plus" :size="13" />{{ $t('加入待办') }}
                    </button>
                  </li>
                </ul>
              </section>
            </div>
            <div v-else class="brief-empty">
              <p v-if="ai">{{ $t('生成摘要时会把这封邮件发给 {0}。', state.integration.ai.label) }}</p>
              <p v-else>{{ $t('配置 AI 服务后即可生成摘要与翻译。') }}</p>
              <button v-if="ai" class="btn ghost" type="button" :disabled="!!state.aiBusy" @click="rewriteMail('summarize', mail)">
                <Icon name="sparkles" :size="16" />{{ $t(busy('summarize') ? '正在生成…' : '生成摘要') }}
              </button>
              <button v-else class="btn ghost" type="button" @click="go('settings', { section: 'ai' })">{{ $t('配置 AI') }}</button>
            </div>
          </section>

          <p v-if="ib.showTranslation && !mail.translation" class="translate-hint">
            <span>{{ $t('这封邮件还没有中文翻译，下面是原文。') }}</span>
            <button v-if="ai" class="link" type="button" :disabled="!!state.aiBusy" @click="rewriteMail('translate', mail)">
              {{ $t(busy('translate') ? '正在翻译…' : '翻译成中文') }}
            </button>
          </p>

          <div class="reader-text">
            <p v-for="(p, i) in body(mail)" :key="i">{{ p }}</p>
          </div>

          <footer class="reader-foot">
            <button v-if="mail.assignment || !mail.live" class="btn primary" type="button" @click="primary(mail)">{{ $t(mail.assignment && mail.live ? '查看相关作业' : mail.action) }}</button>
            <a v-if="mail.link?.startsWith('https://')" class="btn" :class="mail.assignment ? 'ghost' : 'primary'" :href="mail.link" target="_blank" rel="noreferrer">
              <Icon name="external" :size="16" />{{ $t('在 Outlook 中打开') }}</a>
            <button v-if="mail.summary" class="btn ghost" type="button" @click="copySummary(mail)"><Icon name="file" :size="16" />{{ $t('复制摘要') }}</button>
            <button v-if="ai && mail.translation" class="btn ghost" type="button" :disabled="!!state.aiBusy" @click="rewriteMail('translate', mail)">
              <Icon name="translate" :size="16" />{{ $t(busy('translate') ? '正在翻译…' : '重新翻译') }}
            </button>
          </footer>
        </article>
      </div>
    </div>`
};
