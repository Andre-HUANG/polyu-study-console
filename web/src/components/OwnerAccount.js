import { computed, ref, watch } from "vue";
import { state } from "../store.js";
import { api } from "../utils.js";
import Icon from "./Icon.js";

export async function logoutOwner() {
  await api("./api/auth/logout", { method: "POST", body: {} });
  location.replace("/login");
}

const labels = {
  zh: { heading: "账号与登录安全", account: "当前登录账号", edit: "修改账号或密码", close: "收起", signout: "退出登录",
    username: "工作台账号", accountHelp: "2–40 个字符", current: "当前密码", currentHelp: "用于确认身份",
    password: "新密码", optional: "留空保留当前密码", confirm: "确认新密码", confirmHelp: "再次输入新密码",
    submit: "保存账号设置", busy: "保存中…", saved: "已保存，你在此设备上的登录已续期。",
    mismatch: "两次输入的新密码不一致。", login: "登录已过期，请重新登录。", network: "暂时无法完成请求，请重试。",
    INVALID_USERNAME: "账号名须为 2–40 个字符，不能含冒号或控制字符。", INVALID_PASSWORD: "新密码须为 8–128 个字符，且须与设备同步密钥不同。",
    INCORRECT_PASSWORD: "当前密码有误。", AUTH_RATE_LIMIT: "尝试次数过多，请稍后再试。" },
  en: { heading: "Account & sign-in", account: "Signed in as", edit: "Edit account or password", close: "Close", signout: "Sign out",
    username: "Workspace username", accountHelp: "2–40 characters", current: "Current password", currentHelp: "Confirm your identity",
    password: "New password", optional: "Leave blank to keep your password", confirm: "Confirm new password", confirmHelp: "Re-enter your new password",
    submit: "Save account settings", busy: "Saving…", saved: "Saved. You’re still signed in on this device.",
    mismatch: "Your new passwords do not match.", login: "Your session has expired. Please sign in again.", network: "Request failed. Please try again.",
    INVALID_USERNAME: "Use 2–40 characters without colons or control characters.", INVALID_PASSWORD: "Use 8–128 characters and a password different from your device sync key.",
    INCORRECT_PASSWORD: "Your current password is incorrect.", AUTH_RATE_LIMIT: "Too many attempts. Please try again shortly." }
};

export default {
  name: "OwnerAccount",
  components: { Icon },
  setup() {
    const copy = computed(() => labels[state.preferences.language === "en" ? "en" : "zh"]);
    const username = ref(state.app.ownerUsername || ""), current = ref(""), password = ref(""), confirm = ref("");
    const editing = ref(false), busy = ref(false), notice = ref("");
    watch(() => state.app.ownerUsername, name => { if (!editing.value) username.value = name || ""; });
    function clearPasswords() { current.value = ""; password.value = ""; confirm.value = ""; }
    function toggle() {
      editing.value = !editing.value; notice.value = "";
      username.value = state.app.ownerUsername || "";
      clearPasswords();
    }
    function failure(error) {
      return Object.hasOwn(copy.value, error.code) ? error.code : error.code === "LOGIN_REQUIRED" ? "login" : "network";
    }
    async function save() {
      if (busy.value) return;
      if (password.value !== confirm.value) { notice.value = "mismatch"; return; }
      busy.value = true; notice.value = "";
      try {
        const result = await api("./api/auth/credentials", { method: "POST", body: { username: username.value.trim(),
          currentPassword: current.value, newPassword: password.value } });
        state.app.ownerUsername = result.ownerUsername;
        username.value = result.ownerUsername;
        clearPasswords(); editing.value = false; notice.value = "saved";
      } catch (err) { notice.value = failure(err); }
      finally { busy.value = false; }
    }
    async function signout() {
      if (busy.value) return;
      busy.value = true;
      try { await logoutOwner(); } catch (err) { notice.value = failure(err); busy.value = false; }
    }
    return { state, copy, username, current, password, confirm, editing, busy, notice, save, toggle, signout };
  },
  template: `
    <section class="owner-account" aria-labelledby="owner-account-heading">
      <header class="owner-account-head">
        <span class="owner-account-icon"><Icon name="lock" :size="21"/></span>
        <div class="owner-account-title"><h2 id="owner-account-heading">{{ copy.heading }}</h2>
          <p>{{ copy.account }} <strong>{{ state.app.ownerUsername }}</strong></p></div>
        <div class="owner-account-actions">
          <button class="btn ghost" type="button" @click="toggle" :disabled="busy" :aria-expanded="editing" aria-controls="owner-account-form">{{ editing ? copy.close : copy.edit }}</button>
          <button class="btn ghost" type="button" @click="signout" :disabled="busy">{{ copy.signout }}</button>
        </div>
      </header>
      <form v-if="editing" id="owner-account-form" @submit.prevent="save">
        <div class="owner-account-grid">
          <label class="field"><span>{{ copy.username }}</span><input v-model="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" :placeholder="copy.accountHelp" required /></label>
          <label class="field"><span>{{ copy.current }}</span><input v-model="current" name="currentPassword" type="password" autocomplete="current-password" :placeholder="copy.currentHelp" required /></label>
          <label class="field"><span>{{ copy.password }}</span><input v-model="password" name="newPassword" type="password" autocomplete="new-password" :placeholder="copy.optional" /></label>
          <label class="field"><span>{{ copy.confirm }}</span><input v-model="confirm" name="confirmPassword" type="password" autocomplete="new-password" :placeholder="copy.confirmHelp" :required="!!password" /></label>
        </div><button type="submit" class="btn primary" :disabled="busy">{{ busy ? copy.busy : copy.submit }}</button>
      </form>
      <p v-if="notice" class="owner-account-notice" :class="{ success: notice === 'saved' }" aria-live="polite">{{ copy[notice] }}</p>
    </section>`
};
