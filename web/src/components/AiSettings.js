import { computed, nextTick, ref } from "vue";
import Icon from "./Icon.js";
import { Segmented } from "./ui.js";
import { makeTranslator } from "../i18n.js";
import { state, testAiConnection, updateAiKey, updateAiPreferences } from "../store.js";

const providers = [{ value: "deepseek", label: "DeepSeek" }, { value: "openai", label: "ChatGPT" }];
const effortLabels = { none: "关闭推理", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };

export default {
  components: { Icon, Segmented },
  setup() {
    const { integration } = state;
    const t = makeTranslator(state);
    const apiKey = ref("");
    const keyInput = ref(null);
    const replacing = ref(false);
    const pending = ref("");
    const feedback = ref("");
    const error = ref("");
    const active = computed(() => integration.ai);
    const keyStatus = computed(() => integration.aiConfig.providers[active.value.provider]);
    const models = computed(() => integration.aiConfig.openaiModels);
    const efforts = computed(() => models.value.find(model => model.id === active.value.model)?.efforts || []);
    const busy = computed(() => Boolean(pending.value || state.aiBusy));
    const ready = computed(() => integration.reachable && !integration.loading);
    const editable = computed(() => ready.value && integration.aiConfig.editable);
    const saved = computed(() => keyStatus.value?.source === "settings" && !keyStatus.value?.unreadable);
    const availableKey = computed(() => saved.value || (keyStatus.value?.source === "environment" && !keyStatus.value?.unreadable));
    const showKeyInput = computed(() => editable.value && (!availableKey.value || replacing.value));
    const removable = computed(() => saved.value || keyStatus.value?.unreadable);
    const status = computed(() => {
      if (integration.loading) return { label: "检查中", tone: "" };
      if (!ready.value) return { label: "本地服务未运行", tone: "warn" };
      if (active.value.mock) return { label: "Mock 模式", tone: "ok" };
      return active.value.configured ? { label: "已配置", tone: "ok" } : { label: "未配置", tone: "" };
    });
    const hint = computed(() => {
      if (replacing.value) return "输入新的 API Key 以替换当前密钥。";
      if (keyStatus.value?.unreadable) return "保存的密钥无法读取，请重新填写。";
      if (saved.value) return "密钥已加密保存在本机，重启后自动读取。";
      if (keyStatus.value?.source === "environment") return "当前使用服务端预设密钥。";
      return "保存后，应用重启时会自动读取密钥。";
    });

    async function perform(action, run) {
      if (busy.value) return;
      pending.value = action;
      feedback.value = "";
      error.value = "";
      try {
        await run();
      } catch (failure) {
        error.value = t(failure.message);
      } finally {
        pending.value = "";
      }
    }

    function selectProvider(provider) {
      if (!editable.value || provider === active.value.provider) return;
      return perform("provider", async () => {
        await updateAiPreferences({ provider });
        apiKey.value = "";
        replacing.value = false;
        feedback.value = t("已切换到 {0}。", active.value.label);
      });
    }

    async function changeOption(field, event) {
      const select = event.target;
      const previous = field === "openaiModel" ? active.value.model : active.value.reasoningEffort;
      if (!editable.value || select.value === previous) return;
      const value = select.value;
      select.value = previous;
      await perform("options", async () => {
        await updateAiPreferences({ [field]: value });
        feedback.value = t("AI 设置已保存。");
      });
    }

    async function replaceKey() {
      replacing.value = true;
      feedback.value = "";
      error.value = "";
      await nextTick();
      keyInput.value?.focus();
    }

    function cancelReplacement() {
      replacing.value = false;
      apiKey.value = "";
      error.value = "";
    }

    function changeKey(value) {
      if (!editable.value || value === "") return;
      return perform(value === null ? "remove" : "save", async () => {
        await updateAiKey(active.value.provider, value);
        apiKey.value = "";
        replacing.value = false;
        feedback.value = t(value === null ? "已移除保存的密钥。" : "密钥已保存，可以测试连接。");
      });
    }

    function testConnection() {
      return perform("test", async () => {
        const result = await testAiConnection();
        feedback.value = t("连接成功，当前模型为 {0}。", result.model);
      });
    }

    return { apiKey, keyInput, replacing, saved, showKeyInput, pending, feedback, error, busy, ready, editable, removable, status, hint,
      active, models, efforts, effortLabels, providers, selectProvider, changeOption, changeKey, testConnection, replaceKey, cancelReplacement };
  },
  template: /* html */ `
    <article id="ai-settings" class="svc ai-settings" tabindex="-1" aria-labelledby="ai-settings-title">
      <header class="ai-settings-header">
        <span class="svc-mark ai" aria-hidden="true"><Icon name="sparkles" :size="21" /></span>
        <div class="svc-copy">
          <h2 id="ai-settings-title">{{ $t('AI 设置') }} <span class="pill" :class="status.tone">{{ $t(status.label) }}</span></h2>
          <p>{{ $t('助手、翻译、邮件摘要和课件的 AI 请求会发送给所选服务。') }}</p>
        </div>
      </header>

      <fieldset class="ai-provider" :disabled="busy || !editable">
        <legend>{{ $t('使用的 AI') }}</legend>
        <Segmented :model-value="active.provider" :options="providers" :label="$t('使用的 AI')" @update:model-value="selectProvider" />
      </fieldset>

      <div v-if="active.provider === 'openai'" class="ai-options">
        <label>{{ $t('模型') }}
          <select :value="active.model" :disabled="busy || !editable" @change="changeOption('openaiModel', $event)">
            <option v-for="model in models" :key="model.id" :value="model.id">{{ model.label }}</option>
          </select>
        </label>
        <label>{{ $t('推理强度') }}
          <select :value="active.reasoningEffort" :disabled="busy || !editable" @change="changeOption('reasoningEffort', $event)">
            <option v-for="effort in efforts" :key="effort" :value="effort">{{ $t(effortLabels[effort]) }}</option>
          </select>
        </label>
      </div>
      <p v-else class="ai-key-hint">{{ $t('当前模型 {0}', active.model) }}</p>

      <form class="ai-key-form" method="post" autocomplete="off" :aria-busy="Boolean(pending)" @submit.prevent="changeKey(apiKey.trim())">
        <template v-if="showKeyInput">
          <label for="ai-api-key">{{ $t('{0} API Key', active.label) }}</label>
          <input id="ai-api-key" ref="keyInput" v-model="apiKey" type="password" autocomplete="off" autocapitalize="off"
            spellcheck="false" maxlength="512" aria-describedby="ai-key-hint" :disabled="busy"
            :placeholder="$t('粘贴 {0} API Key', active.label)" />
        </template>
        <div v-else-if="editable" class="ai-key-status">
          <strong>{{ $t('{0} API Key', active.label) }}</strong>
          <span class="pill ok">{{ $t(saved ? '已保存' : '服务端配置') }}</span>
        </div>
        <p v-if="editable" id="ai-key-hint" class="ai-key-hint">{{ $t(hint) }}</p>
        <p v-else-if="ready" class="ai-key-hint">{{ $t('此连接由服务器管理。') }}</p>
        <div class="ai-key-actions">
          <button v-if="showKeyInput" class="btn primary" type="submit" :disabled="busy || !apiKey.trim()">
            {{ $t(pending === 'save' ? '正在保存密钥…' : '保存密钥') }}
          </button>
          <button v-if="editable && !showKeyInput" class="btn ghost" type="button" :disabled="busy" @click="replaceKey()">
            {{ $t('更换密钥') }}
          </button>
          <button v-if="replacing" class="btn ghost" type="button" :disabled="busy" @click="cancelReplacement()">
            {{ $t('取消') }}
          </button>
          <button class="btn ghost" type="button" :disabled="!ready || busy || Boolean(apiKey.trim()) || !active.configured" @click="testConnection()">
            {{ $t(pending === 'test' ? '测试中…' : '测试连接') }}
          </button>
          <button v-if="editable && removable && !replacing" class="link ai-remove-key" type="button" :disabled="busy" @click="changeKey(null)">
            {{ $t(pending === 'remove' ? '正在移除密钥…' : '移除已保存密钥') }}
          </button>
        </div>
        <p v-if="error" class="ai-key-error" role="alert">{{ error }}</p>
        <p v-else-if="feedback" class="ai-key-feedback" role="status">{{ feedback }}</p>
      </form>
    </article>`
};
