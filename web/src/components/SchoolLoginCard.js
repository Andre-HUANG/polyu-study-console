import { computed, onMounted, ref } from "vue";
import Icon from "./Icon.js";
import { state } from "../store.js";
import { dateTime } from "../utils.js";
import {
  clearSchoolLoginCredentials,
  loadSchoolLoginStatus,
  saveSchoolLoginCredentials,
  schoolLoginState
} from "../schoolLogin.js";

const copyMap = {
  zh: {
    heading: "学校账号自动登录（Python 直连）",
    badgeOn: "自动续期已启用",
    badgeOff: "推荐配置",
    descEmpty: "填写学校统一身份认证账号（NetID / 学号）与密码后，服务端 Python 会在登录过期时自动重新登录并直接拉取 PDF / Word / PPT 课件，无需再打开服务器浏览器手动验证。",
    descSaved: "当前已加密保存学校账号",
    verified: "最近验证",
    edit: "修改账号或测试",
    setup: "填写学校账号",
    close: "收起",
    clear: "清除账号",
    retest: "立即测试登录",
    usernameLabel: "学校账号（NetID / 学号）",
    usernameHint: "例如学校 NetID 或学号（无需手动加域名前缀）",
    passwordLabel: "学校登录密码",
    passwordHintNew: "输入统一身份认证密码（服务端 AES-256-GCM 加密存储）",
    passwordHintSaved: "留空可沿用已保存密码直接测试重登，或输入新密码覆盖",
    submit: "保存并用 Python 验证登录",
    saving: "Python 正在登录验证…",
    savedMsg: "验证成功！Python 已直连学校 Canvas，后续点开任何课件都会自动登录拉取。",
    clearedMsg: "已从服务器清除保存的学校账号与会话。"
  },
  en: {
    heading: "School Account Auto-Login (Python SAML)",
    badgeOn: "Auto Re-login On",
    badgeOff: "Recommended",
    descEmpty: "Save your university NetID and password (encrypted with AES-256-GCM on your server) so Python can automatically re-authenticate via SAML/ADFS and fetch lecture files whenever your Canvas session expires.",
    descSaved: "Encrypted school account",
    verified: "Last verified",
    edit: "Update or Test",
    setup: "Configure Account",
    close: "Close",
    clear: "Remove",
    retest: "Test Re-login",
    usernameLabel: "School NetID / Username",
    usernameHint: "e.g. your NetID or student ID",
    passwordLabel: "School Password",
    passwordHintNew: "Encrypted at rest on your server (0600)",
    passwordHintSaved: "Leave blank to test existing password, or enter a new one",
    submit: "Save & Verify with Python",
    saving: "Verifying via Python…",
    savedMsg: "Verified! Python connected to Canvas and will auto-refresh expired sessions.",
    clearedMsg: "Removed stored school credentials and session cookies."
  }
};

export default {
  name: "SchoolLoginCard",
  components: { Icon },
  setup() {
    const copy = computed(() => copyMap[state.preferences.language === "en" ? "en" : "zh"]);
    const editing = ref(false);
    const username = ref("");
    const password = ref("");

    onMounted(() => {
      loadSchoolLoginStatus();
    });

    function toggle() {
      editing.value = !editing.value;
      schoolLoginState.error = "";
      schoolLoginState.success = "";
      password.value = "";
    }

    async function submit() {
      if (schoolLoginState.saving) return;
      const res = await saveSchoolLoginCredentials(username.value.trim(), password.value);
      if (res.ok) {
        password.value = "";
        username.value = "";
        editing.value = false;
      }
    }

    async function quickRetest() {
      if (schoolLoginState.saving) return;
      await saveSchoolLoginCredentials("", "");
    }

    async function remove() {
      if (schoolLoginState.saving) return;
      if (await clearSchoolLoginCredentials()) {
        username.value = "";
        password.value = "";
        editing.value = false;
      }
    }

    return {
      copy,
      schoolLoginState,
      editing,
      username,
      password,
      dateTime,
      toggle,
      submit,
      quickRetest,
      remove
    };
  },
  template: /* html */ `
    <section class="owner-account school-login-card" aria-labelledby="school-login-heading">
      <header class="owner-account-head">
        <span class="owner-account-icon school-login-icon"><Icon name="sparkles" :size="20" /></span>
        <div class="owner-account-title">
          <h2 id="school-login-heading">
            {{ copy.heading }}
            <span class="pill" :class="schoolLoginState.configured ? 'ok' : 'info'" style="margin-inline-start:8px;vertical-align:middle">
              {{ schoolLoginState.configured ? copy.badgeOn : copy.badgeOff }}
            </span>
          </h2>
          <p v-if="schoolLoginState.configured">
            {{ copy.descSaved }} <strong>{{ schoolLoginState.maskedUsername }}</strong>
            <template v-if="schoolLoginState.accountName"> · {{ schoolLoginState.accountName }}</template>
            <template v-if="schoolLoginState.verifiedAt"> · {{ copy.verified }} {{ dateTime(schoolLoginState.verifiedAt) }}</template>
          </p>
          <p v-else>{{ copy.descEmpty }}</p>
        </div>
        <div class="owner-account-actions">
          <button v-if="schoolLoginState.configured && !editing" class="btn ghost" type="button" :disabled="schoolLoginState.saving" @click="quickRetest">
            <Icon name="refresh" :size="15" :class="{ spin: schoolLoginState.saving }" />{{ schoolLoginState.saving ? copy.saving : copy.retest }}
          </button>
          <button class="btn" :class="schoolLoginState.configured || editing ? 'ghost' : 'primary'" type="button" :disabled="schoolLoginState.saving" :aria-expanded="editing" @click="toggle">
            {{ editing ? copy.close : (schoolLoginState.configured ? copy.edit : copy.setup) }}
          </button>
          <button v-if="schoolLoginState.configured" class="btn danger" type="button" :disabled="schoolLoginState.saving" @click="remove">
            {{ copy.clear }}
          </button>
        </div>
      </header>

      <form v-if="editing" @submit.prevent="submit">
        <div class="owner-account-grid">
          <label class="field">
            <span>{{ copy.usernameLabel }}</span>
            <input
              v-model="username"
              name="schoolUsername"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              :placeholder="schoolLoginState.configured ? schoolLoginState.maskedUsername : copy.usernameHint"
              :required="!schoolLoginState.configured"
            />
          </label>
          <label class="field">
            <span>{{ copy.passwordLabel }}</span>
            <input
              v-model="password"
              name="schoolPassword"
              type="password"
              autocomplete="new-password"
              :placeholder="schoolLoginState.configured ? copy.passwordHintSaved : copy.passwordHintNew"
              :required="!schoolLoginState.configured"
            />
          </label>
        </div>
        <button type="submit" class="btn primary" :disabled="schoolLoginState.saving">
          <Icon name="lock" :size="15" />{{ schoolLoginState.saving ? copy.saving : copy.submit }}
        </button>
      </form>

      <p v-if="schoolLoginState.error" class="owner-account-notice" role="alert">{{ schoolLoginState.error }}</p>
      <p v-else-if="schoolLoginState.success === 'saved'" class="owner-account-notice success" aria-live="polite">{{ copy.savedMsg }}</p>
      <p v-else-if="schoolLoginState.success === 'cleared'" class="owner-account-notice" aria-live="polite">{{ copy.clearedMsg }}</p>
    </section>
  `
};
