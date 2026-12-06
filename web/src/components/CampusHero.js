// Interactive 3D PolyU campus behind the dashboard greeting: orbit it, tap buildings,
// step through landmarks one block at a time, or open it full screen.
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import Icon from "./Icon.js";
import { agendaEvents, state } from "../store.js";
import { personalSchedule } from "../personalSchedule.js";
import { reducedMotion } from "../motion.js";
import { addDays, dayKey, fmt } from "../utils.js";
import { SEASONS, WEATHER, campusSeason, campusTimeMode, campusWeatherNow, cycleCampusTimeMode, seasonOf, setCampusSeason, toggleCampusWeather } from "../campus/campusState.js";
import { CAMPUS_URL, STOPS, buildingName, buildingTag, frame, indexBuildings, nextCampusClass } from "../campus/campusModel.js";

const SEASON_DAY = { spring: [3, 15], summer: [6, 15], autumn: [9, 20], winter: [0, 15] };
const LANDMARKS = { V: ["V 创新楼", "V Innovation Tower"], M: ["M 李嘉诚楼", "M Li Ka Shing Tower"], L: ["L 图书馆", "L Library"],
  Y: ["Y 李兆基楼", "Y Lee Shau Kee"], Z: ["Z 座", "Block Z"] };

export default {
  name: "CampusHero",
  components: { Icon },
  props: { night: Boolean },
  setup(props) {
    const stage = ref(null), canvas = ref(null), expandButton = ref(null), closeButton = ref(null);
    const status = ref("loading");
    const expanded = ref(false);
    const stopIndex = ref(0);
    const picked = ref(null);
    const hover = reactive({ id: null, x: 0, y: 0 });
    const index = shallowRef(null);
    const pinElements = new Map();
    const seasonNote = ref(null);
    let noteTimer = 0;
    const english = computed(() => state.preferences.language === "en");
    let scene = null, currentFrame = null, visible = true, observer, resizer, clock, unmounted = false, lastSize = "";

    const stop = computed(() => STOPS[stopIndex.value]);
    const focusIds = computed(() => (picked.value ? [picked.value] : stop.value.ids));
    const campusEntries = computed(() => [
      ...agendaEvents.value,
      ...personalSchedule.value.filter((item) => !item.done).map((item) => ({
        date: item.date,
        time: item.start,
        end: item.end,
        title: item.title,
        note: item.note || "",
        done: item.done
      }))
    ]);
    const nextClass = computed(() => (index.value ? nextCampusClass(campusEntries.value, index.value) : null));
    const building = (id) => index.value?.get(id) || null;

    function when(event) {
      const today = dayKey(new Date());
      const day = event.date === today ? (english.value ? "Today" : "今天")
        : event.date === addDays(today, 1) ? (english.value ? "Tomorrow" : "明天")
          : fmt.weekday.format(new Date(event.date + "T12:00:00+08:00"));
      return event.time && event.time !== "全天" ? day + " " + event.time : day;
    }

    const card = computed(() => {
      const en = english.value;
      const lead = building(picked.value || (stop.value.ids.length === 1 ? stop.value.ids[0] : ""));
      const own = picked.value ? STOPS.find((s) => s.ids.length > 1 && s.ids.includes(picked.value)) : null;
      const title = picked.value ? buildingName(lead, en) : en ? stop.value.en : stop.value.zh;
      const tag = lead ? buildingTag(lead, en) : stop.value.tag || "";
      const ref = lead?.ref && !lead.id.startsWith("core-") ? lead.ref : "";
      const note = picked.value
        ? (ref ? (en ? `Rooms here start with ${ref}, e.g. ${ref}301` : `这里的课室编号以 ${ref} 开头，如 ${ref}301`) : own ? own.note[en ? 1 : 0] : "")
        : stop.value.note[en ? 1 : 0];
      const next = nextClass.value;
      const here = next && next.ids.some((id) => focusIds.value.includes(id));
      return {
        title, tag, note,
        next: here ? (en ? "Your next class is here: " : "你的下节课在这里：") + `${next.event.title} · ${when(next.event)} · ${next.room.code}` : ""
      };
    });

    const pins = computed(() => {
      if (!index.value || status.value !== "ready") return [];
      const list = [], en = english.value;
      if (!picked.value && stop.value.id === "overview") {
        // Landmark names crowd the small banner; they only show in the full-screen explorer.
        if (expanded.value) for (const [id, label] of Object.entries(LANDMARKS)) if (index.value.has(id)) list.push({ key: "l-" + id, id, label: label[en ? 1 : 0], kind: "landmark" });
      } else if (!picked.value && stop.value.ids.length > 1) {
        for (const id of stop.value.ids) {
          const b = building(id);
          if (b?.ref && !id.startsWith("core-")) list.push({ key: "r-" + id, id, label: b.ref, kind: "ref" });
        }
      }
      const next = nextClass.value;
      if (focusIds.value.length === 1 && !next?.ids.includes(focusIds.value[0])) {
        const b = building(focusIds.value[0]);
        if (b) list.push({ key: "f-" + b.id, id: b.id, label: buildingName(b, en), kind: "focus" });
      }
      if (next) list.push({ key: "next", id: next.ids[0], label: (en ? "Next class " : "下节课 ") + next.room.code, kind: "next" });
      return list;
    });

    const hoverLabel = computed(() => {
      const b = building(hover.id);
      return b ? [buildingName(b, english.value), buildingTag(b, english.value)].filter(Boolean).join(" · ") : "";
    });

    const weatherOption = computed(() => WEATHER[campusSeason.value]?.find((option) => option.id === campusWeatherNow.value) || null);
    const timeLabel = computed(() => campusTimeMode.value === "day" ? "☀️ 白昼" : campusTimeMode.value === "night" ? "🌙 夜色"
      : props.night ? "◐ 自动·夜" : "◐ 自动·昼");

    function setPin(key, element) {
      if (element) pinElements.set(key, element);
      else pinElements.delete(key);
    }

    function placePins(current) {
      const { width = 0, height = 0 } = current.size || {};
      const top = expanded.value || width <= 760 ? 16 : 50;  // keep labels clear of the control bar
      for (const pin of pins.value) {
        const element = pinElements.get(pin.key);
        if (!element) continue;
        const anchor = current.anchor(pin.id);
        const point = anchor && current.project(anchor.x, anchor.y, anchor.z);
        const shown = point?.visible && point.x > 12 && point.x < width - 12 && point.y > top && point.y < height - 6;
        if (point) element.style.transform = `translate(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px)`;
        element.classList.toggle("off", !shown);
      }
    }

    function atmosphere() {
      if (!scene) return;
      const season = campusSeason.value, now = new Date();
      let date = now;
      if (seasonOf(now) !== season) {
        const [month, day] = SEASON_DAY[season];
        date = new Date(Date.UTC(now.getUTCFullYear(), month, day, now.getUTCHours(), now.getUTCMinutes()));
      }
      if (campusTimeMode.value === "day") date = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 6, 30));
      scene.setAtmosphere({ season, night: props.night, date, weather: campusWeatherNow.value });
    }

    function show(instant = false) {
      if (!scene || !index.value) return;
      currentFrame = focusIds.value.length ? frame(focusIds.value, index.value) : null;
      const [yaw, pitch] = (!picked.value && stop.value.view) || [];
      scene.focus(currentFrame, { instant, yaw, pitch });
      scene.select(focusIds.value, currentFrame);
      nextTick(() => scene?.render());
    }

    function go(delta) {
      picked.value = null;
      stopIndex.value = (stopIndex.value + delta + STOPS.length) % STOPS.length;
      show();
    }

    function goStop(i) {
      picked.value = null;
      stopIndex.value = i;
      show();
    }

    function pick(id) {
      if (!id || !building(id)?.en) return;
      const own = STOPS.findIndex((s) => s.ids.length === 1 && s.ids[0] === id);
      if (own >= 0) {
        goStop(own);
        return;
      }
      picked.value = id;
      const cluster = STOPS.findIndex((s) => s.ids.includes(id));
      if (cluster >= 0) stopIndex.value = cluster;
      show();
    }

    function showNextClass() {
      const next = nextClass.value;
      if (next) pick(next.ids[0]);
    }

    function layout() {
      if (!scene || !stage.value) return;
      const width = stage.value.clientWidth, height = stage.value.clientHeight;
      const key = `${width}x${height}x${expanded.value}`;
      if (key === lastSize) return;
      lastSize = key;
      scene.resize(width, height, Math.min(globalThis.devicePixelRatio || 1, 2));
      if (expanded.value) scene.setLayout(width > 900 ? { cx: 0.58, cy: 0.5, fillV: 0.9, fillH: 0.62, focus: 1.05 } : { cx: 0.5, cy: 0.44, fillV: 0.8, fillH: 0.9, focus: 1.1 });
      else if (width <= 760) scene.setLayout({ cx: 0.5, cy: 0.42, fillV: 1.05, fillH: 0.95, focus: 1.35 });
      else scene.setLayout({ cx: 0.5, cy: 0.51, fillV: 0.93, fillH: 0.83, focus: 1.25 });
      scene.focus(currentFrame, { instant: true });
    }

    function activate() {
      scene?.setActive(status.value === "ready" && (visible || expanded.value) && document.visibilityState !== "hidden");
    }

    async function setExpanded(value) {
      expanded.value = value;
      document.documentElement.classList.toggle("campus-open", value);
      scene?.setInteraction({ zoom: value });
      await nextTick();
      lastSize = "";
      layout();
      activate();
      (value ? closeButton : expandButton).value?.focus({ preventScroll: true });
    }

    function onKey(event) {
      if (!expanded.value && !stage.value?.contains(document.activeElement)) return;
      if (event.key === "Escape" && expanded.value) setExpanded(false);
      else if (event.key === "ArrowRight" && !event.target.closest?.("input, textarea")) go(1);
      else if (event.key === "ArrowLeft" && !event.target.closest?.("input, textarea")) go(-1);
      else return;
      event.preventDefault();
    }

    function onHover(id, point) {
      hover.id = id || null;
      if (point) Object.assign(hover, { x: point.x, y: point.y });
      if (canvas.value) canvas.value.style.cursor = id ? "pointer" : "";
    }

    const onVisibility = () => activate();

    onMounted(async () => {
      window.addEventListener("keydown", onKey);
      document.addEventListener("visibilitychange", onVisibility);
      try {
        const [module, model] = await Promise.all([
          import("../campus/campusScene.js"),
          fetch(CAMPUS_URL).then((response) => (response.ok ? response.json() : Promise.reject(new Error("campus " + response.status))))
        ]);
        if (unmounted) return;
        index.value = indexBuildings(model);
        scene = new module.CampusScene(canvas.value, model, index.value, { onFrame: placePins, onHover, onPick: pick });
        scene.setInteraction({ zoom: false, autoRotate: true, reduced: reducedMotion() });
        atmosphere();
        status.value = "ready";
        await nextTick();
        layout();
        show(true);
        resizer = new ResizeObserver(() => layout());
        resizer.observe(stage.value);
        observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; activate(); }, { threshold: 0.02 });
        observer.observe(stage.value);
        clock = setInterval(() => { if (campusTimeMode.value === "auto") atmosphere(); }, 60_000);
      } catch (error) {
        console.warn("3D campus unavailable:", error);
        status.value = "unavailable";
      }
    });

    onBeforeUnmount(() => {
      unmounted = true;
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onVisibility);
      document.documentElement.classList.remove("campus-open");
      clearInterval(clock);
      clearTimeout(noteTimer);
      resizer?.disconnect();
      observer?.disconnect();
      scene?.dispose();
      scene = null;
    });

    watch([campusSeason, campusTimeMode, campusWeatherNow, () => props.night], atmosphere);
    watch([campusSeason, campusWeatherNow], ([id, weather]) => {  // name the season briefly while the campus changes
      const season = SEASONS.find((item) => item.id === id);
      const option = WEATHER[id]?.find((item) => item.id === weather);
      clearTimeout(noteTimer);
      seasonNote.value = season ? { id: id + weather, icon: option && weather !== "clear" ? option.icon : season.icon, title: season.weather?.[weather] || season.title } : null;
      noteTimer = setTimeout(() => { seasonNote.value = null; }, 2600);
    });
    watch(pins, () => nextTick(() => scene?.render()));

    return {
      stage, canvas, expandButton, closeButton, status, expanded, seasonNote, stopIndex, stops: STOPS, stop, card, pins, hover, hoverLabel,
      seasons: SEASONS, campusSeason, campusWeatherNow, weatherOption, toggleCampusWeather, timeLabel, english, setPin, go, goStop, showNextClass, setExpanded,
      setCampusSeason, cycleCampusTimeMode
    };
  },
  template: /* html */ `
    <div class="campus-host">
      <Teleport to="body" :disabled="!expanded">
        <div ref="stage" class="campus-stage" :class="['season-' + campusSeason, 'weather-' + campusWeatherNow, { expanded, night, ready: status === 'ready', failed: status === 'unavailable' }]"
          :role="expanded ? 'dialog' : null" :aria-modal="expanded ? 'true' : null" :aria-label="$t('3D 理大校园')">
          <canvas ref="canvas" class="campus-canvas" aria-hidden="true"></canvas>
          <div class="campus-pins" aria-hidden="true">
            <span v-for="pin in pins" :key="pin.key" :ref="el => setPin(pin.key, el)" class="campus-pin off" :class="pin.kind"><b @click="pin.kind === 'next' && showNextClass()">{{ pin.label }}</b></span>
          </div>
          <div v-if="hover.id && hoverLabel" class="campus-tip" :style="{ transform: 'translate(' + hover.x + 'px,' + hover.y + 'px)' }" aria-hidden="true">{{ hoverLabel }}</div>
          <p v-if="status === 'loading'" class="campus-loading" role="status"><i></i>{{ $t('3D 校园加载中…') }}</p>
          <p v-else-if="status === 'unavailable'" class="campus-loading" role="status">{{ $t('当前设备无法显示 3D 校园。') }}</p>
          <p v-if="seasonNote && status === 'ready'" :key="seasonNote.id" class="campus-season-note" aria-live="polite"><i>{{ seasonNote.icon }}</i>{{ $t(seasonNote.title) }}</p>

          <div class="campus-controls" role="group" :aria-label="$t('理大校园四季切换')">
            <span class="campus-badge"><Icon name="pin" :size="12"/>{{ $t('香港理工大学') }}</span>
            <div class="campus-seasons">
              <button v-for="s in seasons" :key="s.id" type="button" class="campus-season" :aria-pressed="campusSeason === s.id" :aria-label="$t(s.title)" :title="$t(s.title)" @click="setCampusSeason(s.id)">
                <i>{{ s.icon }}</i><span>{{ $t(s.label) }}</span>
              </button>
            </div>
            <button v-if="weatherOption" type="button" class="campus-time campus-weather" :title="$t('切换天气')" @click="toggleCampusWeather()"><i>{{ weatherOption.icon }}</i>{{ $t(weatherOption.label) }}</button>
            <button type="button" class="campus-time" :title="$t('切换白昼 / 夜色 / 自动跟随时间')" @click="cycleCampusTimeMode()">{{ $t(timeLabel) }}</button>
            <button v-if="!expanded && status === 'ready'" ref="expandButton" type="button" class="campus-icon-btn" :title="$t('全屏探索 3D 校园')" :aria-label="$t('全屏探索 3D 校园')" @click="setExpanded(true)"><Icon name="expand" :size="14"/></button>
            <button v-if="expanded" ref="closeButton" type="button" class="campus-icon-btn" :title="$t('关闭')" :aria-label="$t('关闭')" @click="setExpanded(false)"><Icon name="close" :size="15"/></button>
          </div>

          <nav v-if="expanded && status === 'ready'" class="campus-list" :aria-label="$t('校园建筑')">
            <p>{{ $t('一块一块看理大') }}</p>
            <button v-for="(s, i) in stops" :key="s.id" type="button" :aria-current="stopIndex === i ? 'true' : null" @click="goStop(i)">
              <b>{{ s.tag || s.id }}</b><span>{{ english ? s.en : s.zh }}</span>
            </button>
          </nav>

          <div v-if="status === 'ready'" class="campus-card">
            <button type="button" class="campus-nav" :aria-label="$t('上一处')" :title="$t('上一处')" @click="go(-1)"><Icon name="left" :size="16"/></button>
            <div class="campus-card-body" aria-live="polite">
              <small><span>{{ stopIndex + 1 }} / {{ stops.length }}</span><em v-if="card.tag">{{ card.tag }}</em></small>
              <strong>{{ card.title }}</strong>
              <span v-if="card.note" class="campus-note">{{ card.note }}</span>
              <span v-if="card.next" class="campus-here"><Icon name="pin" :size="12"/>{{ card.next }}</span>
            </div>
            <button type="button" class="campus-nav" :aria-label="$t('下一处')" :title="$t('下一处')" @click="go(1)"><Icon name="chevron" :size="16"/></button>
          </div>
          <a v-if="status === 'ready'" class="campus-credit" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">{{ $t('地图数据') }} © OpenStreetMap</a>
        </div>
      </Teleport>
    </div>
  `
};
