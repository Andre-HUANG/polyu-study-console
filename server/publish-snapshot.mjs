// Both ends project from an allowlist. Provider responses can also contain accounts,
// private bodies, signed download URLs and bridge diagnostics meant for the Mac alone.
function textFields(row, limits) {
  const fields = {};
  for (const [name, limit] of Object.entries(limits)) {
    if (typeof row[name] === "string") fields[name] = row[name].slice(0, limit);
  }
  return fields;
}

function originalLink(value, mail = false) {
  if (typeof value !== "string" || value.length > 4000) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (mail && /^message:\/\/%3c[^/?#<>\s]+%3e$/i.test(value)) return url.href;
    if (url.protocol !== "https:") return null;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

const courseFields = { id: 160, name: 160, code: 80 };
const assignmentFields = {
  id: 160, courseId: 160, assignmentId: 160, course: 160, code: 80, title: 240,
  due: 50, points: 80, submission: 160, format: 160, priority: 80, summary: 180,
  category: 50, submissionState: 50, submittedAt: 50
};
const materialFields = { id: 160, courseId: 160, course: 160, title: 240, type: 40, meta: 200, updated: 80 };
const mailFields = { id: 160, subject: 300, sender: 200, receivedAt: 50, preview: 300 };

function records(rows, required) {
  if (!Array.isArray(rows) || rows.some((row) =>
    !row || !required.every((key) => typeof row[key] === "string" && row[key].trim())
  )) {
    throw new TypeError("Invalid snapshot records");
  }
  return rows;
}

export function snapshotPayload(source, data) {
  if (typeof data?.fetchedAt !== "string" || !Number.isFinite(Date.parse(data.fetchedAt))) {
    throw new TypeError("Invalid snapshot timestamp");
  }
  const fetchedAt = new Date(data.fetchedAt).toISOString();
  if (source === "outlook") {
    const mails = records(data.mails, ["id", "subject"])
      .filter((m) => m.flagged === true || m.important === true)
      .map((m) => ({
        ...textFields(m, mailFields),
        flagged: m.flagged === true,
        important: m.important === true,
        unread: m.unread === true,
        link: originalLink(m.link, true)
      }));
    return { fetchedAt, mails, events: [], counts: { mails: mails.length, unread: mails.filter((m) => m.unread).length, events: 0 } };
  }
  if (source !== "canvas") throw new TypeError("Invalid snapshot source");
  const courses = records(data.courses, ["id", "name"]).map((c) => textFields(c, courseFields));
  const assignments = records(data.assignments, ["id", "title"]).map((a) => ({
    ...textFields(a, assignmentFields),
    isSubmitted: a.isSubmitted === true,
    attempt: Number.isSafeInteger(a.attempt) && a.attempt >= 0 ? a.attempt : 0,
    source: originalLink(a.source),
    live: true
  }));
  const materials = records(data.materials, ["id", "title"]).map((m) => ({
    ...textFields(m, materialFields), source: originalLink(m.source), live: true
  }));
  return { fetchedAt, courses, assignments, materials, counts: { courses: courses.length, assignments: assignments.length, materials: materials.length } };
}

/** Returns a displayable warning on failure. A failed relay never invalidates a local sync. */
export async function publishSnapshot(source, data) {
  const remoteUrl = process.env.POLYFLOW_REMOTE_URL?.trim();
  const key = process.env.POLYFLOW_SYNC_KEY?.trim();
  if (!remoteUrl) return null;
  if (!key) return "本机同步完成。请配置 POLYFLOW_SYNC_KEY 后再同步到私人服务器。";
  if (data?.priorityComplete === false || Object.values(data?.unavailable || {}).some((missing) => missing?.length)) {
    return "本次只读到部分内容，私人服务器上的记录将保留到下次完整同步。";
  }
  let destination;
  try {
    const remote = new URL(remoteUrl);
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(remote.hostname);
    if (remote.protocol !== "https:" && !(remote.protocol === "http:" && loopback)) throw new Error();
    if (remote.username || remote.password || remote.search || remote.hash || remote.pathname !== "/") throw new Error();
    destination = new URL(`/api/device-sync/${source}`, remote);
  } catch {
    return "本机同步完成。请检查 POLYFLOW_REMOTE_URL，填写私人服务器的 HTTPS 站点地址。";
  }
  try {
    const payload = snapshotPayload(source, data);
    const response = await fetch(destination, {
      method: "PUT",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    });
    await response.body?.cancel();
    if (response.ok) return null;
  } catch {
    // Transport errors and remote response bodies may contain private data.
  }
  return "本机同步完成，暂时无法更新私人服务器。请检查服务器地址、同步密钥及网络连接后重试。";
}
