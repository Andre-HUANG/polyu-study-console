import { api, readStorage, writeStorage } from "./utils.js";

export const preferenceDefaults = { chineseFirst: true, deadlineAlerts: true, conciseSummary: true, autoAi: false, language: "zh" };
const profileLimits = { displayName: 40, subtitle: 80 };
const outbox = "polyflow-workspace-edits";
const endpoint = "./api/workspace-state";

function validEdit(edit) {
  if (!Array.isArray(edit) || edit.length !== 3) return false;
  const [field, key, value] = edit;
  if (typeof key !== "string") return false;
  if (field === "completed" || field === "saved") return key.trim() && [...key].length <= 160 && typeof value === "boolean";
  if (field === "preferences") return Object.hasOwn(preferenceDefaults, key) && (key === "language" ? ["zh", "en"].includes(value) : typeof value === "boolean");
  return field === "profile" && Object.hasOwn(profileLimits, key) && typeof value === "string" && [...value].length <= profileLimits[key];
}

// The API replaces each ID list as a whole. Rebase only the user's changed IDs
// on the latest server list so a stale phone does not undo earlier desktop edits.
function patchFor(remote, edits) {
  const patch = {};
  for (const [field, key, value] of edits) {
    if (field === "saved" || field === "completed") {
      const ids = patch[field] ??= new Set(remote[field]);
      if (value) ids.add(key);
      else ids.delete(key);
    } else {
      (patch[field] ??= {})[key] = value;
    }
  }
  for (const field of ["saved", "completed"]) if (patch[field]) patch[field] = [...patch[field]];
  return patch;
}

export function createWorkspaceSync(state, privateServer) {
  const stored = privateServer && readStorage(outbox, []);
  let edits = Array.isArray(stored) ? stored.filter(validEdit) : [];
  let applying = false;
  let initialized = false;
  let inflight;
  let timer;
  let poll;
  const enabled = () => privateServer && state.app.workspaceStateSync === true;

  function remember(edit) {
    const index = edits.findIndex(e => e[0] === edit[0] && e[1] === edit[1]);
    if (index < 0) edits.push(edit);
    else edits[index] = edit;
  }

  function changed(field, key, value) {
    const edit = [field, key, value];
    if (!privateServer || applying || (!enabled() && !state.integration.loading) || !validEdit(edit)) return;
    remember(edit);
    writeStorage(outbox, edits);
    if (enabled()) {
      clearTimeout(timer);
      timer = setTimeout(refresh, 140);
    }
  }

  function migrateLocal(remote) {
    if (remote.updatedAt !== null) return;
    const previous = edits;
    edits = [];
    for (const field of ["saved", "completed"]) {
      const list = readStorage("polyflow-" + field, []);
      if (Array.isArray(list)) for (const id of new Set(list)) {
        const edit = [field, id, true];
        if (validEdit(edit)) edits.push(edit);
      }
    }
    for (const field of ["profile", "preferences"]) {
      for (const [key, value] of Object.entries(readStorage("polyflow-" + field, {}) || {})) {
        const edit = [field, key, value];
        if (validEdit(edit)) edits.push(edit);
      }
    }
    for (const edit of previous) remember(edit);
    writeStorage(outbox, edits);
  }

  function apply(remote) {
    const local = patchFor(remote, edits);
    applying = true;
    try {
      state.completed = new Set(local.completed ?? remote.completed);
      state.saved = new Set(local.saved ?? remote.saved);
      Object.assign(state.profile, remote.profile, local.profile);
      Object.assign(state.preferences, preferenceDefaults, remote.preferences, local.preferences);
      writeStorage("polyflow-profile", state.profile);
    } finally {
      applying = false;
    }
  }

  async function exchange() {
    let reply = await api(endpoint, { withHeaders: true });
    let remote = reply.data;
    if (!enabled()) return;
    if (!Array.isArray(remote.completed) || !Array.isArray(remote.saved) || !remote.profile || !remote.preferences) {
      throw new Error("服务器返回的工作台状态不完整。");
    }
    if (!initialized) {
      migrateLocal(remote);
      initialized = true;
    }
    let conflicts = 0;
    while (edits.length && enabled()) {
      const batch = new Set(edits);
      const tag = reply.headers.get("etag");
      try {
        reply = await api(endpoint, { method: "PATCH", body: patchFor(remote, batch),
          headers: tag ? { "If-Match": tag } : {}, withHeaders: true });
      } catch (error) {
        if (error.status !== 412 || ++conflicts > 5) throw error;
        reply = await api(endpoint, { withHeaders: true });
        remote = reply.data;
        continue;
      }
      remote = reply.data;
      if (!enabled()) return;
      edits = edits.filter(edit => !batch.has(edit));
      writeStorage(outbox, edits);
    }
    apply(remote);
    state.workspaceError = "";
  }

  function refresh() {
    if (!enabled()) return;
    clearTimeout(timer);
    if (!inflight) {
      inflight = exchange().catch(error => {
        state.workspaceError = error.message;
      }).finally(() => { inflight = undefined; });
    }
    return inflight;
  }

  function whenVisible() {
    if (!document.hidden) return refresh();
  }

  function configure() {
    if (!enabled()) {
      clearTimeout(timer);
      if (poll) {
        clearInterval(poll);
        window.removeEventListener("online", whenVisible);
        document.removeEventListener("visibilitychange", whenVisible);
        poll = null;
      }
      return;
    }
    if (!poll) {
      window.addEventListener("online", whenVisible);
      document.addEventListener("visibilitychange", whenVisible);
      poll = setInterval(whenVisible, 15_000);
      poll.unref?.();
    }
    return refresh();
  }

  return { changed, refresh, configure };
}
