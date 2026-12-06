import assert from "node:assert/strict";
import test from "node:test";
import { mailTaskId, mailTaskSuggestions } from "../web/src/mailActions.js";

const link = "https://outlook.cloud.microsoft/mail/inbox/id/Fixture%2F1";
const receipt = "2026-12-30T18:00:00Z";

test("mail actions retain only their own deadlines and the original Outlook link", () => {
  const mail = {
    id: "fixture-1", link, receivedAt: receipt,
    actions: ["提交报告", "查阅附录"],
    deadlines: ["查阅附录 · 2027-01-10"],
    actionItems: [
      { title: "提交报告", deadline: "1 月 2 日 23:59（香港时间）" },
      { title: "查阅附录", deadline: "" }
    ]
  };
  const [submit, read] = mailTaskSuggestions(mail);
  assert.deepEqual(submit, {
    title: "提交报告", deadline: "1 月 2 日 23:59（香港时间）",
    date: "2027-01-02", url: link, mailId: "fixture-1"
  });
  assert.equal(read.date, "");
  assert.equal(read.deadline, "");
  assert.equal(read.url, link);
});

test("date parsing supports calendar dates, Hong Kong relative days and ambiguous deadlines as notes", () => {
  for (const [deadline, date] of [
    ["2026-12-31 at 23:59 HKT", "2026-12-31"],
    ["2 Jan. 2027 at 10:00", "2027-01-02"],
    ["December 31, 2026, at 9 am", "2026-12-31"],
    ["明天 14:00 香港时间", "2027-01-01"],
    ["01/02/2027 at 10:00", ""],
    ["下周前 23:59", ""],
    ["12月31日至1月5日", ""]
  ]) {
    const [task] = mailTaskSuggestions({ id: "fixture", receivedAt: receipt, actionItems: [{ title: "处理事项", deadline }] });
    assert.equal(task.date, date, deadline);
    assert.equal(task.deadline, deadline);
  }
});

test("existing summaries attach only a uniquely matching deadline and IDs are stable across retries", async () => {
  const mail = {
    id: "fixture-legacy",
    link: "https://outside.example/email",
    actions: ["提交申请。", "问导师", "提交申请"],
    deadlines: ["提交申请 · 2027-01-02 17:30", "另一项活动 · 2027-01-04"],
    receivedAt: receipt
  };
  const [submit, ask] = mailTaskSuggestions(mail);
  assert.equal(mailTaskSuggestions(mail).length, 2);
  assert.equal(submit.date, "2027-01-02");
  assert.equal(submit.url, "");
  assert.equal(ask.date, "");
  const id = await mailTaskId(submit);
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(await mailTaskId({ ...submit, title: "提交申请" }), id);
  assert.notEqual(await mailTaskId({ ...submit, mailId: "another-email" }), id);
});
