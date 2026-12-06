import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./components/Icon.js";
import WorkspaceCopilot from "./components/WorkspaceCopilot.js";
import FocusTimerCapsule from "./components/FocusTimerCapsule.js";
import Overlays from "./components/Overlays.js";
import HomeView from "./views/HomeView.js";
import AssignmentsView from "./views/AssignmentsView.js";
import MaterialsView from "./views/MaterialsView.js";
import CalendarView from "./views/CalendarView.js";
import GradesView from "./views/GradesView.js";
import { logoutOwner } from "./components/OwnerAccount.js";
import InboxView from "./views/InboxView.js";
import SettingsView from "./views/SettingsView.js";
import { state, privateServer, go, open, close, toast, isAttendance, isResolved, unreadCount, isLive, needsLogin,
  browserCanvasNeedsLogin, dismissDemo, refreshWorkspace, applyTheme, runToastAction } from "./store.js";
import { loadSchoolLoginStatus, schoolLoginState } from "./schoolLogin.js";
import { fmt, readStorage, writeStorage } from "./utils.js";

const views = { home: HomeView, assignments: AssignmentsView, materials: MaterialsView, calendar: CalendarView, grades: GradesView, inbox: InboxView, settings: SettingsView };

export default {
  components: { Icon, Overlays, WorkspaceCopilot, FocusTimerCapsule },
  setup() {
    const nav = computed(() => [
      { route: "home", label: "今日概览", short: "今日", icon: "grid", group: "学习核心" },
      { route: "assignments", label: "作业与测验", short: "作业", shortEn: "Work", icon: "task", count: state.assignments.filter(a => !isAttendance(a) && !isResolved(a)).length },
      { route: "materials", label: "课程资料", short: "资料", icon: "folder" },
      { route: "calendar", label: "日程日历", short: "日历", icon: "calendar", group: "规划与算分" },
      { route: "grades", label: "成绩与算分", short: "算分", icon: "graduation" },
      { route: "inbox", label: "理大邮箱", short: "邮箱", icon: "mail", group: "邮件与连接", count: unreadCount.value, accent: true },
      { route: "settings", label: "连接与设置", short: "设置", icon: "sliders" }
    ]);
    const desktopApp = document.documentElement.dataset.deployment === "desktop";
    const view = computed(() => views[state.route] || HomeView);
    const tabs = computed(() => nav.value.slice(0, 4));
    const outsideTabs = computed(() => !tabs.value.some(item => item.route === state.route));
    const copilotOpen = ref(false);
    let copilotTrigger;
    function closeCopilot({ restoreFocus = true } = {}) {
      copilotOpen.value = false;
      nextTick(() => {
        if (!restoreFocus || state.overlay || copilotOpen.value) return;
        const target = copilotTrigger?.isConnected ? copilotTrigger
          : document.querySelector(".copilot-trigger");
        target?.focus({ preventScroll: true });
      });
    }
    function toggleCopilot(event) {
      if (copilotOpen.value) return closeCopilot();
      copilotTrigger = event?.currentTarget || document.activeElement;
      close();
      state.menuOpen = false;
      state.profileMenu = false;
      copilotOpen.value = true;
    }
    const initial = computed(() => [...(state.profile.displayName || "同")][0]);
    const refreshing = ref(false);
    const busy = computed(() => refreshing.value || state.canvasSync.busy || state.mailSync.busy);
    const syncLine = computed(() => {
      if (busy.value) return { tone: "busy", text: "正在同步", sub: "正在更新工作台数据" };
      if (state.integration.loading) return { tone: "busy", text: "正在连接", sub: "检查同步状态" };
      if (!state.integration.reachable) return { tone: "warn", text: "服务暂时离线", sub: "查看连接与设置" };
      if ((browserCanvasNeedsLogin.value && !schoolLoginState.configured) || needsLogin.value) return { tone: "warn", text: "需要登录验证", sub: "前往设置查看 Canvas" };
      if (state.canvasSync.error && !schoolLoginState.configured) return { tone: "warn", text: "Canvas 同步失败", sub: "查看最近同步记录" };
      if (schoolLoginState.configured && browserCanvasNeedsLogin.value) {
        return { tone: "ok", text: "Python 自动登录就绪", sub: state.courses.length + " 门课 · 直连读取中" };
      }
      const stamp = state.canvasSync.lastSync;
      if (stamp) return { tone: state.canvasSync.warning ? "warn" : "ok", text: state.canvasSync.warning ? "Canvas 部分同步" : "Canvas 已同步",
        sub: fmt.time.format(new Date(stamp)) + " 同步 · " + state.courses.length + " 门课" };
      return privateServer ? { tone: "ok", text: "个人服务器在线", sub: "查看连接与设置" }
        : { tone: "", text: isLive.value ? "Canvas 已连接" : "演示工作台", sub: isLive.value ? "等待首次同步" : "连接账号以同步" };
    });
    const systemTheme = window.matchMedia?.("(prefers-color-scheme: dark)");
    const systemDark = ref(systemTheme?.matches);
    const isDark = computed(() => state.theme === "dark" || (state.theme === "system" && systemDark.value));
    const onTheme = e => { systemDark.value = e.matches; };
    function toggleTheme() {
      state.theme = isDark.value ? "light" : "dark";
      applyTheme();
    }

    const collapsed = ref(Boolean(readStorage("polyflow-side-collapsed", false)));
    watch(collapsed, value => writeStorage("polyflow-side-collapsed", value));
    const compactMedia = window.matchMedia?.("(max-width: 820px)");
    const compact = ref(Boolean(compactMedia?.matches));
    const menuVisible = computed(() => compact.value && state.menuOpen);
    const sidebar = ref(null);
    const closeMenuButton = ref(null);
    const moreButton = ref(null);
    const profileButton = ref(null);
    const blocked = computed(() => Boolean(state.overlay || copilotOpen.value));
    function onResize(event) {
      compact.value = event.matches;
      if (!event.matches) state.menuOpen = false;
    }
    function showMenu() {
      state.profileMenu = false;
      state.menuOpen = true;
      nextTick(() => closeMenuButton.value?.focus());
    }
    function dismissMenu() {
      state.menuOpen = false;
      nextTick(() => moreButton.value?.focus({ preventScroll: true }));
    }
    function chooseRoute(route) {
      const fromMenu = menuVisible.value;
      go(route);
      if (fromMenu) nextTick(() => document.getElementById("main")?.focus({ preventScroll: true }));
    }
    function keepMenuFocus(event) {
      if (!menuVisible.value) return;
      const controls = [...sidebar.value.querySelectorAll("button:not(:disabled), a[href]")]
        .filter(element => element.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }

    async function sync() {
      if (busy.value) return;
      refreshing.value = true;
      try { await refreshWorkspace(); } finally { refreshing.value = false; }
    }
    function onKey(e) {
      if (e.defaultPrevented || e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (!e.repeat) toggleCopilot();
        return;
      }
      if (e.key === "Escape" && copilotOpen.value) {
        e.preventDefault(); closeCopilot(); return;
      }
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing && state.toast?.action) {
        e.preventDefault(); runToastAction(); return;
      }
      if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") || (e.key === "/" && !typing && !state.overlay)) {
        e.preventDefault(); copilotOpen.value = false; open("search");
      } else if (e.key === "Escape") {
        if (state.overlay) close();
        else if (menuVisible.value) dismissMenu();
        else if (state.profileMenu) {
          state.profileMenu = false;
          nextTick(() => profileButton.value?.focus());
        }
      }
    }
    let installPrompt;
    const beforeInstall = e => { e.preventDefault(); installPrompt = e; };
    onMounted(() => {
      document.addEventListener("keydown", onKey);
      systemTheme?.addEventListener("change", onTheme);
      compactMedia?.addEventListener("change", onResize);
      window.addEventListener("beforeinstallprompt", beforeInstall);
      loadSchoolLoginStatus();
    });
    onBeforeUnmount(() => {
      document.removeEventListener("keydown", onKey);
      systemTheme?.removeEventListener("change", onTheme);
      compactMedia?.removeEventListener("change", onResize);
      window.removeEventListener("beforeinstallprompt", beforeInstall);
      document.body.classList.remove("locked");
    });
    let overlayTrigger;
    watch(() => state.overlay, (overlay, previous) => {
      if (overlay && !previous) overlayTrigger = document.activeElement;
      if (overlay) copilotOpen.value = false;
      else if (previous) nextTick(() => overlayTrigger?.focus({ preventScroll: true }));
    }, { flush: "sync" });
    watch([menuVisible, blocked], ([menu, dialog]) => {
      document.body.classList.toggle("locked", menu || dialog);
    });
    async function install() {
      state.profileMenu = false;
      if (installPrompt) { await installPrompt.prompt(); installPrompt = null; }
      else toast(/iPhone|iPad/i.test(navigator.userAgent) ? "在 Safari 点分享，再选“添加到主屏幕”" : "在浏览器菜单里选择“安装应用”");
    }
    async function signOut() {
      try { await logoutOwner(); } catch (error) { toast(error.message); }
    }
    return {
      state, signOut, privateServer, desktopApp, nav, tabs, outsideTabs, view, initial, syncLine, isDark, isLive, go, open, install,
      dismissDemo, busy, sync, unreadCount, copilotOpen, closeCopilot, toggleCopilot, toggleTheme, collapsed, compact, menuVisible,
      sidebar, closeMenuButton, moreButton, profileButton, blocked, showMenu, dismissMenu, chooseRoute, keepMenuFocus, runToastAction
    };
  },
  template: `
    <a class="skip" href="#main" :inert="menuVisible || blocked"
      @click.prevent="$el.ownerDocument.getElementById('main')?.focus()">{{ $t('跳到主要内容') }}</a>
    <div class="shell" :class="{ 'menu-open': menuVisible, 'side-collapsed': collapsed }">
      <aside id="workspace-navigation" ref="sidebar" class="side" :role="menuVisible ? 'dialog' : null"
        :aria-modal="menuVisible ? 'true' : null" :aria-label="$t('工作台侧栏')" :inert="blocked || (compact && !menuVisible)"
        @keydown.tab="keepMenuFocus">
        <header class="side-head">
          <a class="brand" href="#home" :aria-label="state.app.name" @click.prevent="chooseRoute('home')">
            <img src="./assets/polyu-favicon.ico" alt="" width="34" height="34" />
            <span class="side-label brand-copy">
              <strong>{{ state.app.name }}</strong>
              <small v-if="state.app.institution && state.app.institution !== 'Your University'">{{ state.app.institution }}</small>
            </span>
          </a>
          <button class="icon-btn side-toggle" type="button"
            :aria-label="$t(collapsed ? '展开侧栏' : '收起侧栏')" :title="$t(collapsed ? '展开侧栏' : '收起侧栏')"
            :aria-expanded="!collapsed" aria-controls="workspace-sidebar-links" @click="collapsed = !collapsed">
            <Icon :name="collapsed ? 'chevron' : 'left'" :size="15" />
          </button>
          <button ref="closeMenuButton" class="icon-btn side-close" type="button" :aria-label="$t('关闭菜单')" @click="dismissMenu">
            <Icon name="close" />
          </button>
        </header>
        <nav id="workspace-sidebar-links" class="side-nav" :aria-label="$t('主导航')">
          <template v-for="n in nav" :key="n.route">
            <span v-if="n.group" class="side-group">{{ $t(n.group) }}</span>
            <a :href="'#' + n.route" class="nav-item" :class="{ on: state.route === n.route }"
              :aria-current="state.route === n.route ? 'page' : null" :title="collapsed ? $t(n.label) : null"
              @click.prevent="chooseRoute(n.route)">
              <Icon :name="n.icon" :size="19" /><span class="side-label">{{ $t(n.label) }}</span>
              <em v-if="n.count" class="nav-count" :class="{ accent: n.accent }">{{ $t(n.count) }}</em>
            </a>
          </template>
        </nav>
        <div class="side-foot">
          <div class="sync-card">
            <div class="sync-card-main">
              <button class="sync-line" type="button" :class="syncLine.tone" :title="collapsed ? $t(syncLine.text) : null" @click="chooseRoute('settings')">
                <i aria-hidden="true"></i><span class="side-label"><strong>{{ $t(syncLine.text) }}</strong><small>{{ $t(syncLine.sub) }}</small></span>
              </button>
              <button class="icon-btn" type="button" :aria-label="$t('立即同步')" :title="$t('立即同步')" :disabled="busy" @click="sync">
                <Icon name="refresh" :size="16" :class="{ spin: busy }" />
              </button>
            </div>
            <a v-if="state.app.browserEnabled" class="browser-shortcut" href="/api/browser/ticket" target="_blank" rel="noopener noreferrer"
              :title="collapsed ? $t('打开服务器 Chrome') : null">
              <Icon name="globe" :size="15" /><span class="side-label">{{ $t('打开服务器 Chrome') }}</span><Icon name="external" :size="12" />
            </a>
          </div>
        </div>
      </aside>
      <div v-if="menuVisible" class="side-scrim" aria-hidden="true" @click="dismissMenu"></div>
      <div class="main" :inert="menuVisible || blocked">
        <header class="top">
          <a class="brand top-brand" href="#home" @click.prevent="go('home')">
            <img src="./assets/polyu-favicon.ico" alt="" width="28" height="28" /><strong>{{ state.app.name }}</strong>
          </a>
          <button class="search-btn" type="button" :aria-label="$t('全局搜索')" aria-keyshortcuts="Meta+K Control+K" @click="open('search')">
            <Icon name="search" :size="19" /><span>{{ $t('搜索工作台…') }}</span><kbd>⌘ K</kbd>
          </button>
          <div class="top-actions">
            <FocusTimerCapsule />
            <button class="copilot-trigger" type="button" aria-controls="workspace-copilot" :aria-expanded="copilotOpen"
              :aria-label="$t('问问助手')" :title="$t('问问助手')" aria-keyshortcuts="Control+J Meta+J" @click="toggleCopilot">
              <Icon name="sparkles" :size="19" /><span>{{ $t('问问助手') }}</span>
            </button>
            <button class="icon-btn top-sync" type="button" :aria-label="$t('同步更新')" :title="$t('同步更新')" :disabled="busy" @click="sync">
              <Icon name="refresh" :size="18" :class="{spin:busy}" />
            </button>
            <div class="profile">
              <button ref="profileButton" class="avatar-button" type="button" :aria-label="$t('个人菜单')" aria-controls="workspace-profile-menu"
                :aria-expanded="state.profileMenu" @click.stop="state.profileMenu = !state.profileMenu">
                <span class="avatar" aria-hidden="true">{{ $t(initial) }}</span>
              </button>
              <div v-if="state.profileMenu" id="workspace-profile-menu" class="menu" @click.stop>
                <div class="menu-head">
                  <span class="avatar" aria-hidden="true">{{ $t(initial) }}</span>
                  <span><strong>{{ state.profile.displayName }}</strong><small>{{ $t(state.profile.subtitle) }}</small></span>
                </div>
                <div class="menu-locale">
                  <span>{{ $t('界面语言') }}</span>
                  <div class="locale-switch" role="group" :aria-label="$t('界面语言')">
                    <button v-for="l in ['zh','en']" :key="l" type="button" :lang="l === 'zh' ? 'zh-CN' : 'en'"
                      :aria-label="l === 'zh' ? '中文' : 'English'" :aria-pressed="state.preferences.language === l"
                      @click="state.preferences.language = l">{{ l === 'zh' ? '中' : 'EN' }}</button>
                  </div>
                </div>
                <button type="button" @click="toggleTheme"><Icon :name="isDark ? 'sun' : 'moon'" :size="16" />{{ $t(isDark ? '切换到浅色' : '切换到深色') }}</button>
                <button v-if="!desktopApp" type="button" @click="install()"><Icon name="download" :size="16" />{{ $t('安装到主屏幕') }}</button>
                <button type="button" @click="state.profileMenu = false; go('settings')"><Icon name="settings" :size="16" />{{ $t('连接与设置') }}</button>
                <button v-if="privateServer" type="button" @click="signOut"><Icon name="external" :size="16" />{{ $t('退出登录') }}</button>
              </div>
            </div>
          </div>
        </header>
        <div v-if="!privateServer && !state.integration.loading && (!isLive || !state.integration.outlook.configured) && !state.demoDismissed"
          class="demo-note">
          <Icon name="info" :size="16" />
          <span role="status">{{ $t(!isLive && !state.integration.outlook.configured ? '正在预览示例课程和邮件。' : !isLive ? '课程和资料为演示数据。' : '邮件和日程为演示数据。') }}</span>
          <button class="link" type="button" @click="go('settings')">{{ $t('连接账号') }}</button>
          <button class="icon-btn" type="button" :aria-label="$t('关闭演示提示')" @click="dismissDemo()"><Icon name="close" :size="15" /></button>
        </div>
        <main id="main" tabindex="-1"><component :is="view" :key="state.route" /></main>
      </div>
      <nav class="tabbar" :aria-label="$t('移动端主导航')" :inert="menuVisible || blocked">
        <a v-for="n in tabs" :key="n.route" :href="'#' + n.route" :class="{ on: state.route === n.route }"
          :aria-current="state.route === n.route ? 'page' : null" :aria-label="$t(n.label)" @click.prevent="go(n.route)">
          <span class="tab-icon"><Icon :name="n.icon" :size="21" /></span>
          <span>{{ state.preferences.language === 'en' && n.shortEn ? n.shortEn : $t(n.short) }}</span>
        </a>
        <button ref="moreButton" type="button" :class="{ on: outsideTabs }" :aria-expanded="menuVisible"
          aria-controls="workspace-navigation" :aria-label="unreadCount ? $t('更多，{0} 封未读邮件', unreadCount) : $t('更多')" @click="showMenu">
          <span class="tab-icon"><Icon name="more" :size="21" /><i v-if="unreadCount" class="tab-notice" aria-hidden="true"></i></span>
          <span>{{ $t('更多') }}</span>
        </button>
      </nav>
    </div>
    <WorkspaceCopilot :visible="copilotOpen" @close="closeCopilot" />
    <Overlays />
    <div class="toast-region" aria-live="polite">
      <div v-if="state.toast" :key="state.toast.key" class="toast" :class="{ 'toast-success': state.toast.tone === 'success', 'has-action': state.toast.action }">
        <span v-if="state.toast.tone === 'success'" class="toast-icon" aria-hidden="true"><Icon name="check" :size="13" /></span>
        <span class="toast-text">{{ $t(state.toast.message) }}</span>
        <button v-if="state.toast.action" type="button" class="toast-action" aria-keyshortcuts="Meta+Z Control+Z" @click="runToastAction">
          {{ $t(state.toast.action.label) }}<kbd aria-hidden="true">⌘Z</kbd>
        </button>
      </div>
    </div>`
};
