import { test } from "node:test";
import assert from "node:assert/strict";
import { syncCanvasCalendar } from "../server/cloud-canvas.mjs";

const campus = "https://school.example.test";
const subscription = campus + "/feeds/calendars/user_fixture-only.ics";
function feed(...events) {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "X-WR-TIMEZONE:Asia/Hong_Kong",
    ...events.map((lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n")), "END:VCALENDAR"].join("\r\n");
}
const assignmentLink = campus + "/calendar?include_contexts=course_22&month=12&year=2026#assignment_8";

test("reads Canvas assignments, overrides and calendar entries, with stable identities and safe app links", async (t) => {
  const input = feed(
    ["UID:event-assignment-8", "SUMMARY:实验\\, 第一部", " 分 [CS101]", "DTSTART;TZID=UTC:20261201T113000", "URL:" + assignmentLink,
      "BEGIN:VALARM", "SUMMARY:Nested alert", "END:VALARM"],
    ["UID:event-assignment-override-19", "SUMMARY:重交 [CS101]", "DTSTART;VALUE=DATE:20261202", "URL:" + assignmentLink],
    ["UID:event-calendar-event-2", "SUMMARY:图书馆", "LOCATION:Library\\; A", "DTSTART;VALUE=DATE:20261205", "URL:" + subscription],
    ["UID:event-calendar-event-3", "SUMMARY:课程会面 [CS101]", "DTSTART:20261201T100000Z",
      "DTEND:20261201T110000Z", "URL:" + campus + "/calendar?include_contexts=course_22&unrelated=private#calendar_event_3"],
  );
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, subscription);
    assert.equal(options.redirect, "manual");
    return new Response(input);
  });
  const result = await syncCanvasCalendar(subscription, campus);
  assert.deepEqual(result.counts, { courses: 1, assignments: 2, materials: 0, events: 2 });
  assert.equal(result.assignments[0].title, "实验, 第一部分");
  assert.equal(result.assignments[0].course, "CS101");
  assert.equal(result.assignments[0].source, assignmentLink);
  assert.equal(result.assignments[0].due, "2026-12-01T11:30:00.000Z");
  assert.equal(result.assignments[0].submissionState, "unknown");
  assert.equal(result.assignments[1].dueAllDay, true);
  assert.equal(result.assignments[1].due, "2026-12-02T15:59:59.000Z");
  assert.notEqual(result.assignments[0].id, result.assignments[1].id);
  assert.equal(result.events[0].start, "2026-12-05");
  assert.equal(result.events[0].location, "Library; A");
  assert.equal(result.events[0].source, campus + "/calendar");
  assert.equal(result.events[1].source, campus + "/calendar?include_contexts=course_22#calendar_event_3");
  assert.ok(!JSON.stringify(result).includes("fixture-only"));
  assert.equal((await syncCanvasCalendar(subscription, campus)).assignments[0].id, result.assignments[0].id);
});

test("honors IANA time zones at DST boundaries and treats floating times in the calendar zone", async (t) => {
  const input = feed(
    ["UID:event-assignment-1", "SUMMARY:Spring", 'DTSTART;TZID="America/New_York":20260308T023000'],
    ["UID:event-assignment-2", "SUMMARY:Fall", "DTSTART;TZID=America/New_York:20261101T013000"],
    ["UID:event-assignment-3", "SUMMARY:Local", "DTSTART:20260701T120000"],
  );
  t.mock.method(globalThis, "fetch", async () => new Response(input));
  assert.deepEqual((await syncCanvasCalendar(subscription, campus)).assignments.map((a) => a.due),
    ["2026-03-08T07:30:00.000Z", "2026-11-01T05:30:00.000Z", "2026-07-01T04:00:00.000Z"]);
});

test("skips cancelled assignments, preserves distinct instances and accepts an empty calendar", async (t) => {
  const input = feed(
    ["UID:event-assignment-8", "SEQUENCE:1", "STATUS:CANCELLED"],
    ["UID:event-assignment-8", "SEQUENCE:0", "SUMMARY:Old", "DTSTART:20261201T110000Z"],
    ["UID:event-calendar-event-9", "RECURRENCE-ID:20261202T110000Z", "DTSTART:20261202T112000Z", "SUMMARY:one"],
    ["UID:event-calendar-event-9", "RECURRENCE-ID:20261209T110000Z", "DTSTART:20261209T112000Z", "SUMMARY:two"]
  );
  let body = input;
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const result = await syncCanvasCalendar(subscription, campus);
  assert.equal(result.assignments.length, 0);
  assert.equal(new Set(result.events.map((e) => e.id)).size, 2);
  body = feed();
  assert.equal((await syncCanvasCalendar(subscription, campus)).events.length, 0);
});

test("rejects off-origin, non-HTTPS, wrong-path and credentialed feeds and redirects without disclosing secrets", async (t) => {
  const requests = [];
  const redirect = { status: 302, headers: { location: "https://other.example.test/" } };
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url.href);
    return new Response(null, redirect);
  });
  for (const url of [subscription.replace("https", "http"), subscription.replace("school", "other"),
    subscription.replace("school.", "abc@school."), campus + "/unrelated/fixture-only", subscription]) {
    await assert.rejects(syncCanvasCalendar(url, campus), (e) => e.code === "CANVAS_CALENDAR_URL" && !String(e).includes("fixture-only"));
  }
  assert.deepEqual(requests, [subscription]);
  redirect.headers.location = "/feeds/calendars/moved.ics";
  await assert.rejects(syncCanvasCalendar(subscription, campus), { code: "CANVAS_CALENDAR_INVALID" });
  assert.equal(requests[2], campus + "/feeds/calendars/moved.ics");
});

test("invalid, private or revoked upstream responses cannot become an empty successful sync", async (t) => {
  const responses = [
    async () => new Response("<html>School login</html>"),
    async () => new Response(feed(["UID:event-assignment-1", "DTSTART:20260231T100000Z"])),
    async () => new Response(feed(["UID:event-assignment-1", "DTSTART;TZID=Unknown/Zone:20260101T100000"])),
    async () => new Response("sensitive upstream error", { status: 403 }),
    async () => { throw new Error(subscription); }
  ];
  t.mock.method(globalThis, "fetch", () => responses.shift()());
  for (const code of ["CANVAS_CALENDAR_INVALID", "CANVAS_CALENDAR_INVALID", "CANVAS_CALENDAR_TIMEZONE", "CANVAS_CALENDAR_ACCESS", "CANVAS_CALENDAR_NETWORK"]) {
    await assert.rejects(syncCanvasCalendar(subscription, campus), (e) => e.code === code && !/fixture-only|sensitive/.test(String(e)));
  }
});
