import { reactive } from "vue";
import { api } from "./utils.js";

export const schoolLoginState = reactive({
  loaded: false,
  loading: false,
  saving: false,
  configured: false,
  maskedUsername: "",
  accountName: "",
  verifiedAt: "",
  updatedAt: "",
  courseCount: 0,
  error: "",
  success: ""
});

export async function loadSchoolLoginStatus(force = false) {
  if (schoolLoginState.loading || (schoolLoginState.loaded && !force)) return schoolLoginState;
  schoolLoginState.loading = true;
  try {
    const res = await api("./api/school-login");
    schoolLoginState.configured = Boolean(res?.configured);
    schoolLoginState.maskedUsername = res?.maskedUsername || "";
    schoolLoginState.accountName = res?.accountName || "";
    schoolLoginState.verifiedAt = res?.verifiedAt || "";
    schoolLoginState.updatedAt = res?.updatedAt || "";
    schoolLoginState.loaded = true;
  } catch {
    // Keep silent on background status check
  } finally {
    schoolLoginState.loading = false;
  }
  return schoolLoginState;
}

export async function saveSchoolLoginCredentials(username, password) {
  schoolLoginState.saving = true;
  schoolLoginState.error = "";
  schoolLoginState.success = "";
  try {
    const res = await api("./api/school-login", {
      method: "POST",
      body: { username, password }
    });
    schoolLoginState.configured = Boolean(res?.configured);
    schoolLoginState.maskedUsername = res?.maskedUsername || "";
    schoolLoginState.accountName = res?.accountName || "";
    schoolLoginState.verifiedAt = res?.verifiedAt || "";
    schoolLoginState.updatedAt = res?.updatedAt || "";
    schoolLoginState.courseCount = Number(res?.courseCount) || 0;
    schoolLoginState.loaded = true;
    schoolLoginState.success = "saved";
    return { ok: true, data: res };
  } catch (err) {
    schoolLoginState.error = err?.message || "学校账号验证未通过，请核对学号与密码。";
    return { ok: false, error: err };
  } finally {
    schoolLoginState.saving = false;
  }
}

export async function clearSchoolLoginCredentials() {
  schoolLoginState.saving = true;
  schoolLoginState.error = "";
  schoolLoginState.success = "";
  try {
    await api("./api/school-login", { method: "DELETE" });
    schoolLoginState.configured = false;
    schoolLoginState.maskedUsername = "";
    schoolLoginState.accountName = "";
    schoolLoginState.verifiedAt = "";
    schoolLoginState.updatedAt = "";
    schoolLoginState.courseCount = 0;
    schoolLoginState.success = "cleared";
    return true;
  } catch (err) {
    schoolLoginState.error = err?.message || "清除失败，请稍后重试。";
    return false;
  } finally {
    schoolLoginState.saving = false;
  }
}
