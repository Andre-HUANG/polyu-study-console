import { computed } from "vue";
import Icon from "./Icon.js";
import { state, toggleSaved, openMaterial } from "../store.js";
import { courseColor } from "../utils.js";

const types = {
  PDF: ["PDF 讲义", "file", "pdf"],
  SLIDES: ["幻灯片", "layers", "slides"],
  PAGE: ["课程页面", "book", "page"],
  READING: ["阅读材料", "book", "page"],
  VIDEO: ["视频", "video", "video"],
  LINK: ["外部链接", "link", "link"],
  TOOL: ["课程工具", "globe", "link"],
  ZIP: ["压缩文件", "download", "file"],
  FILE: ["文件", "file", "file"],
  TASK: ["作业", "task", "file"],
  QUIZ: ["测验", "task", "file"],
  DISCUSSION: ["讨论", "mail", "page"]
};
export function materialType(item) {
  const title = String(item?.title || "").trim();
  if (/\.pdf$/i.test(title)) return ["PDF 讲义", "file", "pdf"];
  if (/\.(?:pptx?|key)$/i.test(title)) return ["PPT 幻灯片", "layers", "slides"];
  if (/\.(?:docx?|rtf|odt)$/i.test(title)) return ["Word 文档", "file", "page"];
  if (/\.(?:xlsx?|csv)$/i.test(title)) return ["表格数据", "file", "file"];
  if (/\.(?:zip|rar|7z|tar|gz)$/i.test(title)) return ["压缩文件", "download", "file"];
  return types[String(item?.type || "").toUpperCase()] || ["资料", "file", "file"];
}
export function materialModule(item) {
  if (item.moduleName) return item.moduleName;
  if (item.meta && /\s*[·•]\s*Canvas\s*$/i.test(item.meta)) return item.meta.replace(/\s*[·•]\s*Canvas\s*$/i, "").trim() || "课程资料";
  const meta = String(item.meta || "").trim();
  if (meta && !/^\d+(?:[.,]\d+)?\s*(?:页|篇|分钟|KB|MB|GB)/i.test(meta)) return meta;
  return item.moduleId ? "课程模块" : "课程资料";
}

export default {
  components: { Icon },
  props: { m: { type: Object, required: true }, compact: Boolean },
  setup(props) {
    const saved = computed(() => state.saved.has(props.m.id));
    const kind = computed(() => materialType(props.m));
    const detail = computed(() => (props.m.meta || "").replace(/\s*[·•]\s*Canvas\s*$/i, ""));
    const href = computed(() => {
      if (!props.m.source) return null;
      try {
        const url = new URL(props.m.source);
        return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
      } catch { return null; }
    });
    return { saved, kind, detail, href, courseColor, toggleSaved, preview: () => openMaterial(props.m) };
  },
  template: /* html */ `
    <article class="cw-material" :class="['cw-file-' + kind[2], { 'cw-material-compact': compact }]">
      <button class="cw-material-open" type="button" :aria-label="$t('预览资料：' + m.title)" @click="preview()">
        <span class="cw-format">
          <span class="cw-file-icon"><Icon :name="kind[1]" :size="20" /></span>
          <span class="cw-kind-swap">
            <small class="cw-kind-default">{{ $t(kind[0]) }}</small>
            <small class="cw-kind-hover" aria-hidden="true">{{ $t('秒开精读 ↗') }}</small>
          </span>
        </span>
        <span class="cw-file-body"><strong>{{ $t(m.title) }}</strong>
          <span v-if="detail && !compact" class="cw-file-detail">{{ $t(detail) }}</span>
          <span v-if="compact" class="cw-file-detail">{{ $t(kind[0]) }}<template v-if="m.updated && m.updated !== '来自浏览器会话'"> {{ $t('· {0}', m.updated) }}</template></span>
        </span>
        <span v-if="compact" class="cw-compact-open-pill" aria-hidden="true">{{ $t('精读 ↗') }}</span>
        <span v-if="!compact" class="cw-file-footer"><span class="cw-course-name" :style="{ '--course': courseColor(m.course) }"><i></i>{{ $t(m.course || '课程资料') }}</span><Icon name="book" :size="13" /></span>
      </button>
      <button class="cw-bookmark" type="button" :class="{ active: saved }" :aria-pressed="saved" :aria-label="$t((saved ? '取消收藏：' : '收藏：') + m.title)"
        :title="$t(saved ? '取消收藏' : '收藏')" @click="toggleSaved(m.id)"><Icon name="bookmark" :size="16" /></button>
    </article>`
};
