import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "../components/Icon.js";
import { PageHead } from "../components/ui.js";
import { isAttendance, state, toast } from "../store.js";
import { courseColor } from "../utils.js";
import { courseOptions, matchesCourse, shortCourseCode } from "../courseFilters.js";
import { loadSchoolLoginStatus, schoolLoginState } from "../schoolLogin.js";
import {
  ensureSyncedCoursesInGradebook,
  evaluatedCourses,
  gpaSummary,
  GRADE_SCALES,
  gradebook,
  loadGradebook,
  saveGradebook,
  syncGradesFromCanvas
} from "../gradebook.js";

function makeId() {
  return crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 14);
}

export default {
  name: "GradesView",
  components: { Icon, PageHead },
  setup() {
    const selectedKey = ref("");
    const customCourseName = ref("");
    const customCourseCredits = ref(3);
    let saveTimer = null;

    function queueSave() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => { saveGradebook(); }, 420);
    }

    const activeScale = computed(() => GRADE_SCALES[gradebook.scale] || GRADE_SCALES.polyu43);
    const targetChoices = computed(() => activeScale.value.bands.filter(b => b.letter !== "F"));

    function pickBestDefaultCourse() {
      if (!evaluatedCourses.value.length) return "";
      const withScore = evaluatedCourses.value.find(c => c.includeGpa && c.gradedCount > 0);
      if (withScore) return withScore.courseKey;
      const creditCourse = evaluatedCourses.value.find(c => c.includeGpa && c.credits > 0);
      return (creditCourse || evaluatedCourses.value[0]).courseKey;
    }

    const activeEvaluated = computed(() => {
      if (!evaluatedCourses.value.length) return null;
      return evaluatedCourses.value.find(c => c.courseKey === selectedKey.value) || evaluatedCourses.value[0];
    });

    const activeCourse = computed(() => {
      if (!activeEvaluated.value) return null;
      return gradebook.courses.find(c => c.courseKey === activeEvaluated.value.courseKey) || null;
    });

    const matchingAssignments = computed(() => {
      const current = activeCourse.value;
      if (!current) return [];
      const roster = courseOptions(state.courses, state.assignments);
      return state.assignments.filter(a => !isAttendance(a) && (
        a.courseId === current.courseKey ||
        a.course === current.name ||
        matchesCourse(a, current.courseKey, roster)
      ));
    });

    function selectCourse(key) {
      selectedKey.value = key;
    }

    function changeScale(scaleId) {
      if (gradebook.scale === scaleId) return;
      gradebook.scale = scaleId;
      queueSave();
    }

    async function handleSyncCanvas(silent = false) {
      if (gradebook.syncingCanvas) return;
      const prevKey = selectedKey.value;
      const ok = await syncGradesFromCanvas({ silent });
      if (ok && (!prevKey || !gradebook.courses.some(c => c.courseKey === prevKey))) {
        selectedKey.value = pickBestDefaultCourse();
      } else if (ok) {
        const cur = evaluatedCourses.value.find(c => c.courseKey === prevKey);
        if (cur && !cur.includeGpa) {
          selectedKey.value = pickBestDefaultCourse();
        }
      }
    }

    function addItem() {
      if (!activeCourse.value) return;
      if (activeCourse.value.items.length >= 60) {
        toast("每门课最多添加 60 个评分项");
        return;
      }
      const used = activeCourse.value.items.reduce((sum, it) => sum + (Number(it.weight) || 0), 0);
      const suggestedWeight = used < 100 ? Math.max(0, Math.round((100 - used) * 10) / 10) : 10;
      activeCourse.value.items.push({
        id: makeId(),
        title: `考核项目 ${activeCourse.value.items.length + 1}`,
        weight: suggestedWeight,
        score: null,
        maxScore: 100
      });
      queueSave();
    }

    function fillRemainingWeight() {
      if (!activeCourse.value || !activeEvaluated.value) return;
      const diff = Math.round((100 - activeEvaluated.value.totalWeight) * 100) / 100;
      if (diff <= 0) return;
      activeCourse.value.items.push({
        id: makeId(),
        title: "期末考核 / 剩余权重",
        weight: diff,
        score: null,
        maxScore: 100
      });
      queueSave();
    }

    function removeItem(itemId) {
      if (!activeCourse.value) return;
      const idx = activeCourse.value.items.findIndex(it => it.id === itemId);
      if (idx >= 0) {
        activeCourse.value.items.splice(idx, 1);
        queueSave();
      }
    }

    function updateScore(item, rawVal) {
      const str = String(rawVal ?? "").trim();
      if (str === "") {
        item.score = null;
      } else {
        const num = Number(str);
        if (Number.isFinite(num) && num >= 0) item.score = Math.min(10000, num);
      }
      queueSave();
    }

    function updateWeight(item, rawVal) {
      const num = Number(rawVal);
      item.weight = Number.isFinite(num) ? Math.min(100, Math.max(0, num)) : 0;
      queueSave();
    }

    function updateMaxScore(item, rawVal) {
      const num = Number(rawVal);
      item.maxScore = Number.isFinite(num) && num > 0 ? Math.min(10000, num) : 100;
      queueSave();
    }

    function importAssignments() {
      const current = activeCourse.value;
      if (!current) return;
      const existingTitles = new Set(current.items.map(it => it.title.trim().toLowerCase()));
      const candidates = matchingAssignments.value.filter(a => a.title && !existingTitles.has(a.title.trim().toLowerCase()));
      if (!candidates.length) {
        toast("该科目的同步作业已全部在列表中");
        return;
      }
      const isDefaultTemplate = current.items.length === 2 &&
        current.items.every(it => it.score === null && /平时作业|期末考试|期末考核/.test(it.title));
      if (isDefaultTemplate) current.items.splice(0, current.items.length);

      const slotsLeft = Math.max(0, 60 - current.items.length);
      const batch = candidates.slice(0, slotsLeft);
      for (const a of batch) {
        const ptsMatch = /(\d+(?:\.\d+)?)/.exec(String(a.points || ""));
        current.items.push({
          id: makeId(),
          title: a.title.slice(0, 180),
          weight: 0,
          score: null,
          maxScore: ptsMatch ? Math.max(1, Number(ptsMatch[1])) : 100,
          status: a.isSubmitted || a.submissionState === "submitted" ? "submitted" : "unsubmitted"
        });
      }
      if (isDefaultTemplate && current.items.length) {
        const share = Math.floor((100 / current.items.length) * 10) / 10;
        current.items.forEach((it, i) => {
          it.weight = i === current.items.length - 1
            ? Math.max(0, Math.round((100 - share * (current.items.length - 1)) * 10) / 10)
            : share;
        });
      }
      queueSave();
      toast(`已导入 ${batch.length} 项课程作业，可按课程大纲微调权重`);
    }

    function addCustomCourse() {
      const name = customCourseName.value.trim();
      if (!name) return;
      const key = "custom-" + makeId();
      const credits = Math.max(0, Math.min(20, Number(customCourseCredits.value) || 3));
      gradebook.courses.push({
        courseKey: key,
        name: name.slice(0, 160),
        code: "",
        credits,
        includeGpa: credits > 0,
        targetGrade: "A",
        items: [
          { id: makeId(), title: "平时作业 / 测验", weight: 50, score: null, maxScore: 100 },
          { id: makeId(), title: "期末考核", weight: 50, score: null, maxScore: 100 }
        ]
      });
      selectedKey.value = key;
      customCourseName.value = "";
      customCourseCredits.value = 3;
      queueSave();
    }

    function removeCourse(courseKey) {
      const idx = gradebook.courses.findIndex(c => c.courseKey === courseKey);
      if (idx < 0) return;
      gradebook.courses.splice(idx, 1);
      if (selectedKey.value === courseKey) {
        selectedKey.value = pickBestDefaultCourse();
      }
      queueSave();
    }

    watch(() => state.courses.length, () => {
      if (!gradebook.loaded) return;
      if (ensureSyncedCoursesInGradebook()) queueSave();
      if (!selectedKey.value && evaluatedCourses.value.length) {
        selectedKey.value = pickBestDefaultCourse();
      }
    });

    onMounted(async () => {
      await Promise.all([loadGradebook(), loadSchoolLoginStatus()]);
      if (ensureSyncedCoursesInGradebook()) queueSave();
      if (!selectedKey.value && evaluatedCourses.value.length) {
        selectedKey.value = pickBestDefaultCourse();
      }
      // Auto-sync real Canvas scores on first visit if school login is configured and items are still placeholders
      const hasRealCanvasItems = gradebook.courses.some(c => c.items.some(it => String(it.id || "").startsWith("ca-")));
      if (schoolLoginState.configured && !hasRealCanvasItems) {
        await handleSyncCanvas(true);
      }
    });

    onBeforeUnmount(() => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveGradebook();
      }
    });

    return {
      state, gradebook, schoolLoginState, activeScale, targetChoices, evaluatedCourses, gpaSummary,
      selectedKey, activeCourse, activeEvaluated, matchingAssignments,
      customCourseName, customCourseCredits,
      courseColor, shortCourseCode, selectCourse, changeScale, queueSave, handleSyncCanvas,
      addItem, fillRemainingWeight, removeItem, updateScore, updateWeight, updateMaxScore,
      importAssignments, addCustomCourse, removeCourse
    };
  },
  template: /* html */ `
    <div class="page grades-page">
      <PageHead :title="$t('成绩与算分')" :lede="$t('自动同步 Canvas 已出分测验与作业，支持自定义各科权重、目标倒推与学期 GPA 计算。')">
        <div class="grades-top-bar">
          <button type="button" class="btn ghost grades-sync-btn" :disabled="gradebook.syncingCanvas" @click="handleSyncCanvas(false)">
            <Icon name="refresh" :size="15" :class="{ spin: gradebook.syncingCanvas }" />
            <span>{{ $t(gradebook.syncingCanvas ? '正在同步出分…' : '同步 Canvas 出分') }}</span>
          </button>
          <div class="grade-scale-switch" role="group" :aria-label="$t('绩点换算制度')">
            <button type="button" :aria-pressed="gradebook.scale==='polyu43'" @click="changeScale('polyu43')">{{ $t('PolyU 4.3 制') }}</button>
            <button type="button" :aria-pressed="gradebook.scale==='std40'" @click="changeScale('std40')">{{ $t('通用 4.0 制') }}</button>
          </div>
        </div>
      </PageHead>

      <section class="grades-metrics" :aria-label="$t('学期成绩概览')">
        <div class="dash-panel grade-stat-card accent">
          <span class="grade-stat-label"><Icon name="graduation" :size="16" />{{ $t('预计当前 GPA') }}</span>
          <strong>{{ gpaSummary.projectedGpa || '—' }}<small>/ {{ gpaSummary.maxGpa.toFixed(1) }}</small></strong>
          <p>{{ gpaSummary.gradedCourseCount ? $t('基于已出分的 {0} 门计分科目实时折算', gpaSummary.gradedCourseCount) : $t('同步或录入任意科目得分后自动折算') }}</p>
        </div>
        <div class="dash-panel grade-stat-card">
          <span class="grade-stat-label"><Icon name="flag" :size="16" />{{ $t('目标学期 GPA') }}</span>
          <strong>{{ gpaSummary.targetGpa || '—' }}<small>/ {{ gpaSummary.maxGpa.toFixed(1) }}</small></strong>
          <p>{{ $t('按各科设定的目标等级加权汇总') }}</p>
        </div>
        <div class="dash-panel grade-stat-card">
          <span class="grade-stat-label"><Icon name="layers" :size="16" />{{ $t('计入 GPA 学分') }}</span>
          <strong>{{ gpaSummary.totalCredits }}<small>{{ $t('学分') }}</small></strong>
          <p>{{ $t('共 {0} 门课程 · {1}', gradebook.courses.length, gradebook.saving ? '正在保存…' : '自动跨端保存') }}</p>
        </div>
      </section>

      <div class="grades-layout">
        <aside class="dash-panel grades-sidebar">
          <header class="grades-side-head">
            <h2><Icon name="book" :size="16" />{{ $t('我的科目') }}</h2>
            <small>{{ $t('{0} 门', evaluatedCourses.length) }}</small>
          </header>
          <div v-if="evaluatedCourses.length" class="grades-course-list">
            <button v-for="c in evaluatedCourses" :key="c.courseKey" type="button" class="grade-course-item"
              :class="{ active: activeCourse?.courseKey === c.courseKey, muted: !c.includeGpa }"
              :style="{ '--course': courseColor(c.name) }"
              @click="selectCourse(c.courseKey)">
              <div class="grade-course-top">
                <span class="grade-course-code"><i></i>{{ $t(shortCourseCode(c.code, c.name)) }}</span>
                <span v-if="c.currentBand && c.includeGpa" class="grade-letter-badge">{{ c.currentBand.letter }} · {{ c.currentPercent }}%</span>
                <span v-else-if="c.currentPercent !== null" class="grade-letter-badge">{{ c.currentPercent }}%</span>
                <span v-else class="grade-letter-badge quiet">{{ $t(c.includeGpa ? '目标 ' + c.targetBand.letter : '不计 GPA') }}</span>
              </div>
              <strong>{{ $t(c.name) }}</strong>
              <div class="grade-course-foot">
                <span>{{ c.includeGpa ? $t('{0} 学分', c.credits) : $t('Pass / 不计绩点') }}</span>
                <span>{{ c.gradedCount > 0 ? $t('已出 {0} 项 ({1}%)', c.gradedCount, c.gradedWeight) : $t('暂未出分') }}</span>
              </div>
              <div class="grade-mini-bar"><i :style="{ width: Math.min(100, c.gradedWeight) + '%' }"></i></div>
            </button>
          </div>
          <p v-else class="grades-empty-side">{{ $t('暂无同步课程，可在下方手动添加科目。') }}</p>

          <form class="grades-add-course" @submit.prevent="addCustomCourse">
            <label>{{ $t('添加自定义科目') }}</label>
            <div class="grades-add-row">
              <input v-model="customCourseName" maxlength="160" required :placeholder="$t('例如：AF5108 Accounting')" autocomplete="off" />
              <input v-model.number="customCourseCredits" type="number" min="0" max="20" step="0.5" :aria-label="$t('学分')" />
              <button type="submit" class="btn primary grades-sm-btn" :disabled="!customCourseName.trim()"><Icon name="plus" :size="14" />{{ $t('添加') }}</button>
            </div>
          </form>
        </aside>

        <section v-if="activeCourse && activeEvaluated" class="dash-panel grades-detail" :style="{ '--course': courseColor(activeCourse.name) }">
          <header class="grades-detail-head">
            <div class="grades-detail-title">
              <div class="grades-detail-chips">
                <span class="dash-course-tag"><i></i>{{ $t(shortCourseCode(activeCourse.code, activeCourse.name)) }}</span>
                <span v-if="activeCourse.canvasCurrentScore != null" class="grades-canvas-pill">Canvas 当前均分 {{ activeCourse.canvasCurrentScore }}%</span>
              </div>
              <h2>{{ $t(activeCourse.name) }}</h2>
            </div>
            <button v-if="activeCourse.courseKey.startsWith('custom-')" type="button" class="btn ghost grades-sm-btn grades-del-course" @click="removeCourse(activeCourse.courseKey)">
              <Icon name="trash" :size="14" />{{ $t('移除科目') }}
            </button>
          </header>

          <div class="grades-config-bar">
            <label class="grades-field">
              <span>{{ $t('学分') }}</span>
              <input type="number" min="0" max="20" step="0.5" v-model.number="activeCourse.credits" @input="queueSave" />
            </label>
            <label v-if="activeCourse.includeGpa" class="grades-field">
              <span>{{ $t('目标等级') }}</span>
              <select v-model="activeCourse.targetGrade" @change="queueSave">
                <option v-for="b in targetChoices" :key="b.letter" :value="b.letter">{{ b.letter }} (≥{{ b.min }}% · {{ b.gp.toFixed(1) }})</option>
              </select>
            </label>
            <label class="grades-gpa-toggle">
              <input type="checkbox" v-model="activeCourse.includeGpa" @change="activeCourse.includeGpa && activeCourse.credits === 0 && (activeCourse.credits = 3); queueSave()" />
              <span>{{ $t('计入学期 GPA') }}</span>
            </label>
            <div class="grades-head-actions">
              <button v-if="matchingAssignments.length" type="button" class="btn ghost grades-sm-btn" @click="importAssignments">
                <Icon name="download" :size="14" />{{ $t('导入作业 ({0})', matchingAssignments.length) }}
              </button>
              <button type="button" class="btn primary grades-sm-btn" @click="addItem">
                <Icon name="plus" :size="14" />{{ $t('新增考核项') }}
              </button>
            </div>
          </div>

          <div class="grades-target-banner" :class="!activeCourse.includeGpa ? 'status-neutral' : ('status-' + activeEvaluated.targetStatus)">
            <div class="grades-target-main">
              <span class="grades-target-tag">
                <Icon :name="activeCourse.includeGpa ? 'sparkles' : 'info'" :size="14" />
                {{ $t(activeCourse.includeGpa ? '目标倒推计算' : 'Pass / 不计绩点科目') }}
              </span>
              <p v-if="!activeCourse.includeGpa">
                {{ $t('该科目当前设为 Pass / 不计绩点，不会纳入上方学期 GPA。若本课实为计分学分课，可勾选上方「计入学期 GPA」。') }}
              </p>
              <p v-else-if="activeEvaluated.targetStatus === 'pending'">
                {{ $t('当前暂无已批改出分的项目（已提交作业正待老师评分）。要达到目标 {0}（≥{1} 分），全科加权总评需拿到 {1} 分。', activeEvaluated.targetBand.letter, activeEvaluated.targetBand.min) }}
              </p>
              <p v-else-if="activeEvaluated.targetStatus === 'achieved'">
                {{ $t('已稳拿目标！当前已获加权 {0} 分，已超过 {1}（≥{2} 分）等级线。', activeEvaluated.earnedWeighted, activeEvaluated.targetBand.letter, activeEvaluated.targetBand.min) }}
              </p>
              <p v-else-if="activeEvaluated.targetStatus === 'impossible'">
                {{ $t('当前已获加权 {0} 分；即使剩余 {1}% 权重全部满分，理论最高总评为 {2} 分（{3}），可适当调整目标等级或核对大纲权重。', activeEvaluated.earnedWeighted, activeEvaluated.remainingWeight, activeEvaluated.maxPossibleTotal, activeEvaluated.maxPossibleBand.letter) }}
              </p>
              <p v-else>
                {{ $t('当前已获加权 {0} 分（已出分均分 {1}% · {2}）。要达到目标 {3}（≥{4} 分），剩余 {5}% 考核平均需拿到 {6}%。', activeEvaluated.earnedWeighted, activeEvaluated.currentPercent, activeEvaluated.currentBand?.letter || '—', activeEvaluated.targetBand.letter, activeEvaluated.targetBand.min, activeEvaluated.remainingWeight, activeEvaluated.requiredRemainingPercent) }}
              </p>
            </div>
            <div v-if="activeCourse.includeGpa || activeEvaluated.currentPercent !== null" class="grades-live-score">
              <small>{{ $t('当前折算') }}</small>
              <strong>{{ activeEvaluated.currentBand ? activeEvaluated.currentBand.letter : '—' }}</strong>
              <span>{{ activeEvaluated.currentPercent !== null ? activeEvaluated.currentPercent + '%' : $t('待出分') }}</span>
            </div>
          </div>

          <div class="grades-table-wrap">
            <div class="grades-table-head">
              <span>{{ $t('考核项名称') }}</span>
              <span>{{ $t('权重 %') }}</span>
              <span>{{ $t('得分 / 满分') }}</span>
              <span style="text-align:right">{{ $t('状态 / 折算') }}</span>
              <span></span>
            </div>
            <div v-for="(item, idx) in activeCourse.items" :key="item.id" class="grades-row">
              <input class="grades-item-title" v-model="item.title" maxlength="200" :placeholder="$t('考核项名称')" @input="queueSave" />
              <label class="grades-weight-box" :title="$t('占总评权重百分比')">
                <span class="grades-inline-lbl">{{ $t('权重') }}</span>
                <input type="number" min="0" max="100" step="0.1" :value="item.weight" :aria-label="$t('权重百分比')" @input="updateWeight(item, $event.target.value)" />
                <span>%</span>
              </label>
              <div class="grades-score-box">
                <span class="grades-inline-lbl">{{ $t('得分') }}</span>
                <input type="number" min="0" max="10000" step="0.1" :value="item.score ?? ''" :placeholder="item.status === 'submitted' ? $t('待批改') : $t('待出分')" :aria-label="$t('得分')" @input="updateScore(item, $event.target.value)" />
                <span>/</span>
                <input type="number" min="1" max="10000" step="1" :value="item.maxScore" :aria-label="$t('满分')" @input="updateMaxScore(item, $event.target.value)" />
              </div>
              <div class="grades-row-result">
                <template v-if="activeEvaluated.items[idx]?.hasScore">
                  <strong>+{{ activeEvaluated.items[idx].weightedPoints }}</strong>
                  <small>{{ activeEvaluated.items[idx].percent }}%</small>
                </template>
                <span v-else-if="item.status === 'submitted'" class="grades-submitted-pill">{{ $t('已交待批') }}</span>
                <span v-else class="grades-pending-pill">{{ $t('待出分') }}</span>
              </div>
              <button type="button" class="work-icon grades-row-del" :aria-label="$t('删除评分项')" @click="removeItem(item.id)">
                <Icon name="trash" :size="15" />
              </button>
            </div>
          </div>

          <footer class="grades-detail-foot">
            <div class="grades-weight-total" :class="{ ok: Math.abs(activeEvaluated.totalWeight - 100) < 0.15, warn: Math.abs(activeEvaluated.totalWeight - 100) >= 0.15 }">
              <Icon :name="Math.abs(activeEvaluated.totalWeight - 100) < 0.15 ? 'check' : 'alert'" :size="15" />
              <span>{{ $t('权重合计：{0}%', activeEvaluated.totalWeight) }}</span>
              <button v-if="activeEvaluated.totalWeight < 99.9" type="button" class="grades-fill-btn" @click="fillRemainingWeight">
                {{ $t('补齐剩余 {0}%', Math.round((100 - activeEvaluated.totalWeight) * 10) / 10) }}
              </button>
            </div>
            <div class="grades-earned-summary">
              {{ $t('累计已获加权分：{0} 分（已出分权重 {1}%）', activeEvaluated.earnedWeighted, activeEvaluated.gradedWeight) }}
            </div>
          </footer>

          <details class="grades-scale-ref">
            <summary>{{ $t('查看等级分数线换算参考（{0}）', activeScale.label) }}</summary>
            <div class="grades-bands">
              <span v-for="b in activeScale.bands" :key="b.letter"><b>{{ b.letter }}</b> ≥{{ b.min }}% ({{ b.gp.toFixed(1) }})</span>
            </div>
          </details>
        </section>
      </div>
    </div>`
};
