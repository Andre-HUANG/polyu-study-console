import Icon from "./Icon.js";

export default {
  components: { Icon },
  props: {
    heading: String,
    value: [String, Number],
    unit: String,
    foot: String,
    icon: String,
    progress: Number,
    progressLabel: String
  },
  emits: ["select"],
  template: `
    <button type="button" class="dash-metric" @click="$emit('select')">
      <span class="metric-heading">
        <Icon :name="icon" :size="17" /><span>{{ heading }}</span><Icon name="chevron" :size="13" class="metric-disclosure" />
      </span>
      <strong>{{ value }}<small v-if="unit">{{ unit }}</small></strong>
      <span class="metric-foot">{{ foot }}</span>
      <span class="metric-meter" :title="progressLabel" aria-hidden="true"><i :style="{ width: (progress * 100) + '%' }"></i></span>
      <span class="sr-only">{{ progressLabel }}</span>
    </button>
  `
};
