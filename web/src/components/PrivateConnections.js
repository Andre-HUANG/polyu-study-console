import { computed, ref } from "vue";
import Icon from "./Icon.js";
import { state, authorizeSchoolAccount, browserCanvasNeedsLogin, changePrivateConnection, loadStatus, syncBrowserCourses, syncCanvas, syncOutlook } from "../store.js";
import { dateTime } from "../utils.js";
import { makeTranslator } from "../i18n.js";

export default {
  components: { Icon },
  setup() {
    const calendarUrl = ref("");
    const t = makeTranslator(state);
    // The server may concatenate a cache notice, a login error and partial-read counts.
    function notice(raw) {
      if (!raw || state.preferences.language !== "en") return raw || "";
      const whole = t(raw);
      if (!/[\u3400-\u9fff]/u.test(whole)) return whole;
      return (raw.match(/[^。]+。|[^。]+$/g) || [raw]).map(part => t(part.trim())).join(" ");
    }
    const canvas = computed(() => state.integration.canvas);
    const outlook = computed(() => state.integration.outlook);
    const browserEnabled = computed(() => state.app.browserEnabled === true && state.integration.reachable);
    const canvasNeedsAuthorization = computed(() => canvas.value.oauthNeedsLogin || state.canvasSync.errorCode === "CANVAS_OAUTH_REAUTH");
    const calendarPage = computed(() => {
      try {
        const site = new URL(canvas.value.baseUrl);
        if (site.protocol === "https:" && !site.username && !site.password) return site.origin + "/calendar";
      } catch { /* A calendar URL is optional. */ }
      return null;
    });
    async function saveCalendar() {
      const url = calendarUrl.value.trim();
      if (!url) return;
      if (await changePrivateConnection("canvas", "POST", { url })) {
        calendarUrl.value = "";
      }
    }
    const canvasState = computed(() => {
      if (canvasNeedsAuthorization.value || browserCanvasNeedsLogin.value) return { label: "需登录验证", tone: "warn" };
      if (state.canvasSync.busy || state.canvasSync.connecting) return { label: "同步中", tone: "info" };
      if (state.canvasSync.error || state.canvasSync.warning) return { label: "同步提醒", tone: "warn" };
      return canvas.value.configured ? { label: state.canvasSync.lastSync ? "已同步" : "已连接", tone: "ok" } : { label: "可选配置", tone: "" };
    });
    const mailStatus = computed(() => outlook.value.needsLogin ? { label: "需登录验证", tone: "warn" }
      : state.mailSync.error ? { label: "同步提醒", tone: "warn" } : state.mailSync.busy ? { label: "同步中", tone: "info" }
      : outlook.value.configured ? { label: "已连接", tone: "ok" } : { label: "可选配置", tone: "" });
    return { state, notice, canvasState, mailStatus, canvas, outlook, browserEnabled, browserCanvasNeedsLogin, canvasNeedsAuthorization, calendarPage, calendarUrl, saveCalendar, dateTime, authorizeSchoolAccount,
      syncBrowserCourses, stopBrowserCourses: () => changePrivateConnection("browser-courses", "DELETE"),
      importBrowserCalendar: () => changePrivateConnection("browser-canvas", "POST"),
      readFlaggedMail: () => changePrivateConnection("browser-outlook", "POST"),
      stopBrowserMail: () => changePrivateConnection("browser-outlook", "DELETE"),
      disconnectCalendar: () => changePrivateConnection("canvas", "DELETE"),
      disconnectCanvasOAuth: () => changePrivateConnection("canvas-oauth", "DELETE"),
      disconnectGraph: () => changePrivateConnection("outlook", "DELETE"),
      loadStatus, syncCanvas, syncOutlook };
  },
  template: /* html */ `
    <section class="svc-list">
      <p v-if="state.integration.loading" class="muted" role="status">{{ $t('正在读取连接设置…') }}</p>
      <div v-else-if="!state.integration.reachable" class="notice">
        {{ $t('暂时无法读取服务器设置。') }}<button type="button" class="link" @click="loadStatus()">{{ $t('重试') }}</button>
      </div>
      <article v-if="browserEnabled" class="svc">
        <span class="svc-mark browser" aria-hidden="true"><Icon name="globe" :size="20" /></span>
        <div class="svc-copy">
          <h2>{{ $t('服务器 Chrome') }} <span class="pill info">{{ $t('已启用') }}</span></h2>
          <p>{{ $t('手机和电脑登录这个私人工作台后，共用同一个浏览器窗口。打开 Canvas 或 Outlook，在学校或微软的官方页面登录，并按提示完成验证。') }}</p>
        </div>
        <div class="svc-actions">
          <a class="btn primary" href="/api/browser/ticket" target="_blank" rel="noopener noreferrer">{{ $t('打开服务器 Chrome') }} <Icon name="external" :size="16" /></a>
        </div>
      </article>
      <article class="svc">
        <span class="svc-mark canvas" aria-hidden="true">C</span>
        <div class="svc-copy">
          <h2>{{ $t('学校 Canvas') }} <span class="pill" :class="canvasState.tone">{{ $t(canvasState.label) }}</span></h2>
          <p v-if="canvas.source === 'oauth' && canvasNeedsAuthorization">{{ $t('当前使用学校账号连接 Canvas，需要重新授权后才能继续同步。') }}</p>
          <p v-else-if="canvas.source === 'oauth'">{{ $t('已通过学校账号授权，服务器可同步课程、作业、提交状态和课程资料。') }}</p>
          <p v-else-if="canvas.source === 'browser'">{{ $t('已连接服务器 Chrome，每五分钟尝试更新课程、作业和课件。') }}<template v-if="canvas.calendarConnected">{{ $t('课程活动来自已订阅的 Canvas 日历。') }}</template></p>
          <p v-else-if="canvas.source === 'calendar'">{{ $t('日历已订阅，显示有日期的作业和课程活动。') }}</p>
          <p v-else-if="canvas.source === 'token'">{{ $t('服务器通过 Canvas API 同步作业、提交状态和课程资料。') }}</p>
          <p v-else-if="canvas.source === 'device'">{{ $t('当前显示 Mac 同步的作业和课程资料。') }}</p>
          <p v-else-if="browserEnabled">{{ $t('使用服务器 Chrome 中的 Canvas 登录读取课程、作业和课件。') }}</p>
          <p v-else-if="canvas.oauthEnabled">{{ $t('用学校账号授权后，课程、作业、提交状态和资料会同步到工作台。') }}</p>
          <p v-else-if="canvas.calendarEnabled">{{ $t('订阅后，Canvas 里的作业截止日期和课程活动会出现在你的工作台日历中。') }}</p>
          <p v-if="canvas.oauthNeedsLogin && !canvas.oauthConnected" class="svc-error" role="alert">{{ $t('上次的 Canvas 授权已无法使用，可以重新登录。') }}</p>
          <p class="svc-stats">{{ $t('{0} 门课程 · {1} 项作业 · {2} 份课件', state.courses.length, state.assignments.length, state.materials.length) }}<span v-if="state.canvasSync.lastSync"> {{ $t('· {0} 同步', dateTime(state.canvasSync.lastSync)) }}</span></p>
          <p v-if="browserCanvasNeedsLogin && !canvas.oauthConnected" class="svc-error" role="alert">{{ $t('学校要求验证身份。请打开服务器 Chrome，在学校页面完成登录。') }}<template v-if="canvas.source === 'browser' && state.canvasSync.lastSync">{{ $t('目前显示上次同步的作业。') }}</template></p>
          <p v-else-if="state.canvasSync.error || state.canvasSync.warning" class="svc-error" role="alert"><template v-if="canvas.source === 'browser' && state.canvasSync.error && state.canvasSync.lastSync">{{ $t('目前显示上次同步的作业。') }}</template>{{ notice(state.canvasSync.error || state.canvasSync.warning) }}</p>
          <details v-if="canvas.calendarEnabled && !canvas.oauthConnected" class="calendar-option" :open="!browserEnabled && !canvas.configured && !canvas.oauthEnabled" @toggle="!$event.target.open && (calendarUrl = '')">
            <summary>{{ $t(canvas.calendarConnected || canvas.source === 'calendar' ? '管理日历订阅' : '订阅 Canvas 日历') }}</summary>
            <p id="calendar-instructions">{{ $t('在 Canvas 的日历页面点 Calendar Feed，再导入订阅或粘贴链接。') }}</p>
            <button v-if="browserEnabled" class="btn ghost" type="button" :disabled="state.canvasSync.busy || !!state.canvasSync.connecting" @click="importBrowserCalendar()">{{ $t(state.canvasSync.connecting === 'browser' ? '正在导入…' : '从服务器 Chrome 导入日历订阅') }}</button>
            <a v-if="calendarPage && !browserEnabled" class="link" :href="calendarPage" target="_blank" rel="noopener noreferrer">{{ $t('打开 Canvas 日历') }}</a>
            <form class="private-calendar" @submit.prevent="saveCalendar()">
              <label class="field"><span>{{ $t('私人日历订阅链接') }}</span>
                <input type="password" v-model="calendarUrl" required spellcheck="false" autocomplete="off" autocapitalize="none"
                  inputmode="url" :placeholder="$t('粘贴 Calendar Feed 链接')" aria-describedby="calendar-instructions" />
              </label>
              <button type="submit" class="btn ghost" :disabled="!calendarUrl.trim() || state.canvasSync.busy || state.canvasSync.connecting">{{ $t(state.canvasSync.connecting === true ? '正在保存…' : '订阅日历') }}</button>
            </form>
            <button v-if="canvas.source === 'calendar' || canvas.calendarConnected" type="button" class="btn danger" :disabled="state.canvasSync.busy || !!state.canvasSync.connecting" @click="disconnectCalendar()">{{ $t('断开日历订阅') }}</button>
          </details>
          <p v-if="canvas.source === 'calendar'" class="svc-stats">{{ $t('课程资料、成绩和作业提交状态请在 Canvas 中查看。') }}</p>
        </div>
        <div class="svc-actions">
          <a v-if="browserCanvasNeedsLogin && !canvas.oauthConnected" class="btn primary" href="/api/browser/ticket" target="_blank" rel="noopener noreferrer">{{ $t('去学校登录') }} <Icon name="external" :size="16" /></a>
          <button v-if="browserEnabled && !canvas.oauthConnected" class="btn" :class="browserCanvasNeedsLogin ? 'ghost' : 'primary'" type="button" :disabled="state.canvasSync.busy || !!state.canvasSync.connecting" @click="syncBrowserCourses()">{{ $t(state.canvasSync.connecting === 'courses' || (canvas.source === 'browser' && state.canvasSync.busy) ? '正在读取课程和作业…' : '同步课程和作业') }}</button>
          <button v-if="browserEnabled && canvas.browserConnected" class="btn danger" type="button" :disabled="state.canvasSync.busy || !!state.canvasSync.connecting" @click="stopBrowserCourses()">{{ $t('停止浏览器同步') }}</button>
          <button v-if="canvas.oauthEnabled && (!canvas.oauthConnected || canvasNeedsAuthorization)" class="btn primary" type="button" :disabled="!!state.canvasSync.connecting" @click="authorizeSchoolAccount('canvas')">{{ $t(state.canvasSync.connecting === 'oauth' ? '正在打开 Canvas…' : canvasNeedsAuthorization ? '重新授权 Canvas' : '用学校账号登录 Canvas') }}</button>
          <button v-if="canvas.configured && canvas.source !== 'browser'" class="btn ghost" type="button" :disabled="state.canvasSync.busy || state.canvasSync.connecting" @click="syncCanvas({ force: true })">{{ $t('刷新') }}</button>
          <button v-if="canvas.oauthConnected" type="button" class="btn danger" :disabled="!!state.canvasSync.connecting" @click="disconnectCanvasOAuth()">{{ $t('断开学校账号') }}</button>
        </div>
      </article>
      <article class="svc">
        <span class="svc-mark outlook" aria-hidden="true">O</span>
        <div class="svc-copy">
          <h2>{{ $t('理大邮箱') }} <span class="pill" :class="mailStatus.tone">{{ $t(mailStatus.label) }}</span></h2>
          <p v-if="outlook.source === 'graph'">{{ $t('已连接学校邮箱，收件箱里已加旗标或设为高重要性的邮件会同步到这里。') }}</p>
          <p v-else-if="outlook.source === 'browser'">{{ $t('当前显示从服务器 Chrome 读取的已标记邮件。保持 Outlook 的“已标记”视图打开，工作台每五分钟更新一次可见列表。') }}</p>
          <p v-else-if="outlook.source === 'device'">{{ $t('当前显示 Mac 同步的重点邮件。') }}</p>
          <p v-else-if="outlook.graphEnabled">{{ $t('在微软页面授权后，即可查看收件箱里已加旗标或设为高重要性的邮件。') }}</p>
          <p v-else-if="state.integration.reachable && !browserEnabled">{{ $t('此工作台尚未启用邮箱同步。你可以在 Outlook 中查看重点邮件。') }}</p>
          <p v-if="browserEnabled && outlook.source !== 'graph' && outlook.source !== 'browser'">{{ $t('在服务器 Chrome 里打开 Outlook，手动筛选“已标记”邮件。保留这个视图，回到这里读取列表中可见的邮件。') }}</p>
          <p v-if="outlook.needsLogin" class="svc-error">{{ $t('Microsoft 授权已到期，请重新授权学校邮箱。') }}</p>
          <p class="svc-stats">{{ $t('{0} 封重点邮件', state.mails.length) }}<span v-if="state.mailSync.lastSync"> {{ $t('· {0} 同步', dateTime(state.mailSync.lastSync)) }}</span></p>
          <p v-if="state.mailSync.error" class="svc-error" role="alert">{{ notice(state.mailSync.error) }}</p>
          <p v-for="warning in state.mailSync.warnings" :key="warning" class="svc-error">{{ notice(warning) }}</p>
        </div>
        <div class="svc-actions">
          <a v-if="state.integration.reachable && !outlook.graphEnabled && !outlook.configured && !browserEnabled" class="btn ghost" href="https://outlook.office.com/mail/" target="_blank" rel="noopener noreferrer">{{ $t('打开 Outlook') }} <Icon name="external" :size="16" /></a>
          <button v-if="browserEnabled && outlook.source !== 'graph'" class="btn ghost" type="button" :disabled="state.mailSync.busy || !!state.mailSync.connecting" @click="readFlaggedMail()">{{ $t(state.mailSync.connecting === 'browser' ? '正在处理…' : '读取已标记邮件') }}</button>
          <button v-if="outlook.graphEnabled" class="btn primary" type="button" :disabled="!!state.mailSync.connecting" @click="authorizeSchoolAccount('outlook')">{{ $t(state.mailSync.connecting ? '正在连接…' : (outlook.source === 'graph' || outlook.needsLogin) ? '重新授权' : '授权学校邮箱') }}</button>
          <button v-if="outlook.configured && outlook.source !== 'browser'" class="btn ghost" type="button" :disabled="state.mailSync.busy || !!state.mailSync.connecting" @click="syncOutlook({ force: true })">{{ $t('刷新') }}</button>
          <button v-if="browserEnabled && outlook.source === 'browser'" class="btn danger" type="button" :disabled="state.mailSync.busy || !!state.mailSync.connecting" @click="stopBrowserMail()">{{ $t('停止读取并移除导入的邮件') }}</button>
          <button v-if="outlook.source === 'graph'" class="btn danger" type="button" :disabled="!!state.mailSync.connecting" @click="disconnectGraph()">{{ $t('断开邮箱') }}</button>
        </div>
      </article>
    </section>`
};
