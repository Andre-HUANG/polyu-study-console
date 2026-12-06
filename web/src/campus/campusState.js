// Season and time-of-day preferences for the 3D campus (kept across visits).
import { computed, ref } from "vue";

const SEASON_KEY = "polyflow.campusSeason";
const TIME_KEY = "polyflow.campusTimeMode";
const WEATHER_KEY = "polyflow.campusWeather";
const SEASON_IDS = ["spring", "summer", "autumn", "winter"];
const TIME_MODES = ["auto", "day", "night"];

export const SEASONS = [
  { id: "spring", icon: "🌸", label: "春", title: "春日：木棉与紫荆花开" },
  { id: "summer", icon: "🌿", label: "夏", title: "盛夏：浓荫与凤凰木", weather: { rain: "盛夏：一场骤雨" } },
  { id: "autumn", icon: "🍁", label: "秋", title: "秋日：金黄树冠" },
  { id: "winter", icon: "❄️", label: "冬", title: "冬日：低角度暖阳", weather: { snow: "冬日：校园飘雪" } }
];

// Spring always has petals and autumn falling leaves; winter and summer can change the weather.
export const WEATHER = {
  winter: [{ id: "snow", icon: "🌨️", label: "下雪" }, { id: "clear", icon: "☀️", label: "晴天" }],
  summer: [{ id: "rain", icon: "🌧️", label: "下雨" }, { id: "clear", icon: "☀️", label: "晴天" }]
};

export function seasonOf(date = new Date()) {
  const month = new Date(date).getMonth() + 1;
  if (month >= 3 && month <= 5) return "spring";
  if (month >= 6 && month <= 8) return "summer";
  if (month >= 9 && month <= 11) return "autumn";
  return "winter";
}

function stored(key, allowed, fallback) {
  try {
    const value = globalThis.localStorage?.getItem(key);
    if (allowed.includes(value)) return value;
  } catch {}
  return fallback;
}

function store(key, value) {
  try { globalThis.localStorage?.setItem(key, value); } catch {}
}

export const campusSeason = ref(stored(SEASON_KEY, SEASON_IDS, seasonOf()));
export const campusTimeMode = ref(stored(TIME_KEY, TIME_MODES, "auto"));

function storedWeather() {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(WEATHER_KEY) || "{}");
    return Object.fromEntries(Object.entries(WEATHER).map(([season, options]) =>
      [season, options.some((option) => option.id === saved[season]) ? saved[season] : options[0].id]));
  } catch {
    return Object.fromEntries(Object.entries(WEATHER).map(([season, options]) => [season, options[0].id]));
  }
}

export const campusWeather = ref(storedWeather());

/** The weather showing now: snow/rain/clear in winter and summer, otherwise the season's own. */
export const campusWeatherNow = computed(() => campusWeather.value[campusSeason.value] || "clear");

export function toggleCampusWeather() {
  const options = WEATHER[campusSeason.value];
  if (!options) return;
  const index = options.findIndex((option) => option.id === campusWeatherNow.value);
  campusWeather.value = { ...campusWeather.value, [campusSeason.value]: options[(index + 1) % options.length].id };
  store(WEATHER_KEY, JSON.stringify(campusWeather.value));
}

export function setCampusSeason(id) {
  if (!SEASON_IDS.includes(id)) return;
  campusSeason.value = id;
  store(SEASON_KEY, id);
}

export function cycleCampusTimeMode() {
  const next = TIME_MODES[(TIME_MODES.indexOf(campusTimeMode.value) + 1) % TIME_MODES.length];
  campusTimeMode.value = next;
  store(TIME_KEY, next);
}
