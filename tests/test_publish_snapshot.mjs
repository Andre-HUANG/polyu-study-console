import assert from "node:assert/strict";
import { publishSnapshot, snapshotPayload } from "../server/publish-snapshot.mjs";

const fetchedAt = "2026-11-01T10:00:00.000Z";
const local = {
  fetchedAt, account: { name: "Private account" }, events: [{ title: "Private event" }],
  mails: [
    { id: "1", subject: "Marked", sender: "Tutor", flagged: true, unread: true, link: "https://outlook.example/mail/id/1?token=secret", preview: "Brief", body: "Private body" },
    { id: "2", subject: "Private unmarked" },
    { id: "3", subject: "Time sensitive", important: true, link: "message://%3Clocal%40example.org%3E" }
  ]
};
const published = snapshotPayload("outlook", local);
assert.deepEqual(published.mails.map((m) => m.subject), ["Marked", "Time sensitive"]);
assert.equal(published.mails[0].link, "https://outlook.example/mail/id/1");
assert.equal(published.mails[1].link, local.mails[2].link);
assert.deepEqual(published.counts, { mails: 2, unread: 1, events: 0 });
assert.doesNotMatch(JSON.stringify(published), /Private|secret|token|body|account/);
assert.deepEqual(snapshotPayload("outlook", published), published);

const canvas = {
  fetchedAt, account: { name: "Private account" }, token: "Private token",
  courses: [{ id: "1", name: "Math", students: ["Private roster"] }],
  assignments: [{ id: "a1", title: "Assignment", attempt: 2, isSubmitted: true, source: "https://canvas.example/courses/1/a/1?verifier=Private",
    requirements: ["Private rubric"], description: "Private full text" }],
  materials: [{ id: "m1", title: "Slides", source: "javascript:alert(1)" }]
};
const courseView = snapshotPayload("canvas", canvas);
assert.equal(courseView.assignments[0].source, "https://canvas.example/courses/1/a/1");
assert.equal(courseView.assignments[0].attempt, 2);
assert.equal(courseView.materials[0].source, null);
assert.doesNotMatch(JSON.stringify(courseView), /Private|verifier|token|roster|account/);
assert.deepEqual(snapshotPayload("canvas", courseView), courseView);
assert.throws(() => snapshotPayload("canvas", { fetchedAt }), /Invalid snapshot records/);

// Intercept transport, including loopback, so tests cannot contact any private endpoint.
let calls = 0;
let status = 204;
globalThis.fetch = async (url, options) => {
  calls++;
  assert.equal(url.href, "http://127.0.0.1:9999/api/device-sync/outlook");
  assert.equal(options.method, "PUT");
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(options.body), published);
  return new Response(status === 204 ? null : "Private remote error", { status });
};
delete process.env.POLYFLOW_REMOTE_URL;
process.env.POLYFLOW_SYNC_KEY = "test-key";
assert.equal(await publishSnapshot("outlook", local), null);
assert.equal(calls, 0);

for (const url of ["http://example.net", "https://user:password@example.net", "https://example.net/?token=secret"]) {
  process.env.POLYFLOW_REMOTE_URL = url;
  assert.match(await publishSnapshot("outlook", local), /HTTPS/);
}
process.env.POLYFLOW_REMOTE_URL = "http://127.0.0.1:9999";
assert.match(await publishSnapshot("outlook", { ...local, priorityComplete: false }), /部分/);
assert.match(await publishSnapshot("canvas", { ...canvas, unavailable: { assignments: ["1"] } }), /部分/);
assert.match(await publishSnapshot("canvas", { ...canvas, unavailable: { modules: [{ courseId: "1", moduleId: "1" }] } }), /部分/);
assert.equal(calls, 0);
assert.equal(await publishSnapshot("outlook", local), null);
assert.equal(calls, 1);
status = 403;
const warning = await publishSnapshot("outlook", local);
assert.match(warning, /无法更新/);
assert.doesNotMatch(warning, /Private|test-key|127\.0\.0\.1/);
assert.equal(calls, 2);
console.log("Snapshot projection and publication tests passed");
