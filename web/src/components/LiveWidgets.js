import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { fmt } from "../utils.js";

// The clock owns its timer so the surrounding dashboard does not re-render while it ticks.
function useNow(interval) {
  const now = ref(Date.now());
  let timer;
  onMounted(() => { timer = setInterval(() => { now.value = Date.now(); }, interval); });
  onBeforeUnmount(() => clearInterval(timer));
  return now;
}

/** Hong Kong time with a softly blinking separator. */
export const LiveClock = {
  setup() {
    const now = useNow(5000);
    const parts = computed(() => fmt.time.format(new Date(now.value)).split(":"));
    const iso = computed(() => new Date(now.value).toISOString());
    return { parts, iso };
  },
  template: /* html */ `
    <time class="live-clock" :datetime="iso"><b>{{ parts[0] }}</b><i aria-hidden="true">:</i><b>{{ parts[1] }}</b><small>HKT</small></time>`
};
