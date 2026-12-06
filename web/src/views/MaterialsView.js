import { searchableText } from "../i18n.js";
import { computed, ref, watch } from "vue";
import Icon from "../components/Icon.js";
import MaterialCard, { materialType, materialModule } from "../components/MaterialCard.js";
import { PageHead, Empty } from "../components/ui.js";
import { state, privateServer, calendarOnly, isLive, syncBrowserCourses, syncCanvas } from "../store.js";
import { courseColor } from "../utils.js";
import { courseOptions, matchesCourse, courseModulesLink, materialCourseId } from "../courseFilters.js";

const types = [
  { id: "", label: "全部类型" },
  { id: "pdf", label: "PDF 讲义", types: ["PDF"] },
  { id: "slides", label: "幻灯片", types: ["SLIDES"] },
  { id: "docs", label: "页面与文档", types: ["PAGE", "READING", "FILE", "ZIP"] },
  { id: "media", label: "视频与外链", types: ["VIDEO", "LINK", "TOOL"] }
];

export default {
  components: { Icon, MaterialCard, PageHead, Empty },
  setup() {
    const course = ref(""), type = ref(""), query = ref(""), savedOnly = ref(false), layout = ref("groups");
    const courses = computed(() => courseOptions(state.courses, state.materials));
    const chosenType = computed(() => types.find(t => t.id === type.value));
    const list = computed(() => {
      const q = query.value.trim().toLowerCase();
      return state.materials.filter(m => {
        const upper = String(m.type || "").toUpperCase();
        const kindGroup = materialType(m)[2];
        const matchesKind = !chosenType.value?.types || (
          chosenType.value.id === "pdf" ? (upper === "PDF" || kindGroup === "pdf")
          : chosenType.value.id === "slides" ? (upper === "SLIDES" || kindGroup === "slides")
          : chosenType.value.id === "docs" ? (chosenType.value.types.includes(upper) || kindGroup === "page" || kindGroup === "file")
          : (chosenType.value.types.includes(upper) && kindGroup === "link") || kindGroup === "video"
        );
        return matchesCourse(m, course.value, courses.value)
          && (!savedOnly.value || state.saved.has(m.id))
          && matchesKind
          && (!q || [m.title, m.course, m.meta, m.moduleName, m.type, materialType(m)[0]].map(text => searchableText(state.translations, text)).join(" ").toLowerCase().includes(q));
      });
    });
    const groups = computed(() => {
      const grouped = new Map();
      for (const item of list.value) {
        const key = materialCourseId(item, courses.value);
        if (!grouped.has(key)) grouped.set(key, { key, name: item.course || courses.value.find(c => c.id === key)?.name || "其他课程", modules: new Map(), count: 0 });
        const group = grouped.get(key), name = materialModule(item), id = item.moduleId || name;
        if (!group.modules.has(id)) group.modules.set(id, { id, name, items: [] });
        group.modules.get(id).items.push(item);
        group.count++;
      }
      return [...grouped.values()].map(g => ({ ...g, modules: [...g.modules.values()] }));
    });
    const savedCount = computed(() => state.materials.filter(m => state.saved.has(m.id)).length);
    const browserSource = computed(() => state.integration.canvas.source === "browser");
    const busy = computed(() => !!state.canvasSync.connecting || state.canvasSync.busy);
    const shortcuts = computed(() => state.courses.map(c => ({ ...c, url: courseModulesLink(state.integration.canvas.baseUrl, c.id) })).filter(c => c.url));
    watch(() => state.routeParams, params => {
      if (state.route !== "materials") return;
      course.value = params?.course || "";
      query.value = params?.query || "";
      savedOnly.value = params?.filter === "saved";
      type.value = "";
    }, { immediate: true });
    function reset() { course.value = ""; type.value = ""; savedOnly.value = false; query.value = ""; }
    function refresh() {
      if (browserSource.value || (privateServer && !isLive.value && state.app.browserEnabled)) return syncBrowserCourses();
      return syncCanvas({ force: true });
    }
    return { state, privateServer, calendarOnly, browserSource, course, type, query, savedOnly, layout, courses, types, list, groups, shortcuts, savedCount, busy, refresh, reset, courseColor };
  },
  template: /* html */ `
    <div class="page cw-page">
      <PageHead :title="$t('课程资料')" :lede="$t(courses.length + ' 门课程 · ' + state.materials.length + ' 份资料 · ' + savedCount + ' 份已收藏')">
        <a v-if="state.app.browserEnabled" class="btn ghost" href="/api/browser/ticket" target="_blank" rel="noopener noreferrer">{{ $t('打开服务器 Chrome') }}<Icon name="external" :size="14" /></a>
        <button class="btn primary" type="button" :disabled="busy" @click="refresh"><Icon name="refresh" :size="15" :class="{spin: busy}" />{{ $t(busy ? '正在同步…' : '同步课程与课件') }}</button>
      </PageHead>
      <p v-if="state.canvasSync.warning || state.canvasSync.error" class="cw-notice" role="status"><Icon name="alert" :size="16" />{{ $t(state.canvasSync.error || state.canvasSync.warning) }}</p>
      <template v-if="state.materials.length">
        <div class="cw-library-tools">
          <div class="cw-library-search">
            <label class="cw-search"><Icon name="search" :size="16" /><input v-model="query" type="search" :placeholder="$t('搜索资料、模块或课程名称')" :aria-label="$t('搜索资料、模块、课程或文件类型')" /></label>
            <button type="button" class="cw-saved-filter" :class="{ active:savedOnly }" :aria-pressed="savedOnly" @click="savedOnly = !savedOnly"><Icon name="bookmark" :size="15" />{{ $t('只看收藏') }}</button>
          </div>
          <div class="cw-filter-line" :aria-label="$t('课程筛选')"><b>{{ $t('课程') }}</b><div class="cw-chip-line">
            <button class="cw-chip" type="button" :aria-pressed="!course" @click="course = ''">{{ $t('全部课程') }}</button>
            <button v-for="c in courses" :key="c.id" class="cw-chip" type="button" :aria-pressed="course === c.id || course === c.name"
              @click="course = c.id" :title="$t(c.name)"><i :style="{background: courseColor(c.name)}"></i><span>{{ $t(c.name) }}</span><small>{{ $t(c.count) }}</small></button>
          </div></div>
          <div class="cw-filter-line" :aria-label="$t('文件类型筛选')"><b>{{ $t('类型') }}</b><div class="cw-chip-line">
            <button v-for="t in types" :key="t.id" class="cw-chip" type="button" :aria-pressed="type === t.id" @click="type = t.id">{{ $t(t.label) }}</button>
          </div></div>
        </div>
        <div class="cw-library-heading"><h2>{{ $t('资料库') }} <small>{{ $t(list.length) }}</small></h2>
          <div class="cw-view-switch" :aria-label="$t('资料排列方式')">
            <button type="button" :aria-pressed="layout === 'groups'" :aria-label="$t('按课程模块分组')" :title="$t('按课程模块分组')" @click="layout = 'groups'"><Icon name="list" :size="16" /><span>{{ $t('模块分组') }}</span></button>
            <button type="button" :aria-pressed="layout === 'grid'" :aria-label="$t('网格平铺')" :title="$t('网格平铺')" @click="layout = 'grid'"><Icon name="grid" :size="15" /><span>{{ $t('网格') }}</span></button>
          </div>
        </div>
        <div v-if="list.length && layout === 'groups'" class="cw-module-list">
          <section v-for="g in groups" :key="g.key" class="cw-module-panel" :style="{ '--course': courseColor(g.name) }">
            <header class="cw-module-header"><span class="cw-folder"><Icon name="folder" :size="19" /></span><h3>{{ $t(g.name) }}</h3><small>{{ $t('{0} 份', g.count) }}</small></header>
            <section v-for="mod in g.modules" :key="mod.id" class="cw-module">
              <h4>{{ $t(mod.name) }}</h4>
              <div class="cw-module-files">
                <MaterialCard v-for="m in mod.items" :key="m.id" :m="m" compact />
              </div>
            </section>
          </section>
        </div>
        <div v-else-if="list.length" class="cw-material-grid"><MaterialCard v-for="m in list" :key="m.id" :m="m" /></div>
        <Empty v-else icon="search" :title="$t('没有找到符合条件的资料')" :text="$t(savedOnly && !savedCount ? '点击资料旁的书签，即可将它收藏到这里。' : '试试其他关键词，或清除当前筛选。')">
          <button type="button" class="btn ghost" @click="reset">{{ $t('清除筛选') }}</button>
        </Empty>
      </template>
      <template v-else>
        <section class="cw-library-empty">
          <div class="cw-empty-folder"><Icon name="folder" :size="44" /><span><Icon name="file" :size="20" /></span></div>
          <div><h2>{{ $t('还没有同步到课程资料') }}</h2><p>{{ $t(calendarOnly ? '当前已连接 Canvas 日历。课程讲义和文件可在各课程的模块中查看。' : '点击「同步课程与课件」，即可从可访问的 Canvas 课程模块读取讲义、幻灯片和链接。') }}</p></div>
        </section>
        <template v-if="shortcuts.length"><h2 class="cw-section-title">{{ $t('前往 Canvas 课程模块') }}</h2><div class="cw-shortcuts">
          <a v-for="c in shortcuts" :key="c.id" :href="c.url" target="_blank" rel="noopener noreferrer" :style="{ '--course': courseColor(c.name) }">
            <span class="cw-folder"><Icon name="folder" :size="18" /></span><strong>{{ $t(c.name) }}</strong><Icon name="external" :size="14" />
          </a>
        </div></template>
      </template>
    </div>`
};
