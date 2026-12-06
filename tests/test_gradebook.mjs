import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createGradebook } from "../server/gradebook.mjs";
import { vueFixture } from "./vue-fixture.mjs";

function callGradebook(service, method, body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.url = "/api/gradebook";
    const res = {
      status: 200,
      writeHead(s) { this.status = s; },
      end(text) { resolve({ status: this.status, data: JSON.parse(text) }); }
    };
    service.handle(req, res, "/api/gradebook").catch(reject);
  });
}

test("gradebook API persists weighted course plans with 0600 permissions and rejects stale revisions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "polyflow-gradebook-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createGradebook({ directory: dir });

  const initial = await callGradebook(service, "GET");
  assert.deepEqual(initial.data, { revision: 0, scale: "polyu43", courses: [] });

  const coursePlan = {
    courseKey: "gs506",
    name: "ENTREPRENEURIAL FINANCE AND LEGAL CONSIDERATIONS",
    code: "GS506",
    credits: 3,
    includeGpa: true,
    targetGrade: "A",
    items: [
      { id: "p1", title: "Group Project", weight: 40, score: 88, maxScore: 100 },
      { id: "p2", title: "Final Exam", weight: 60, score: null, maxScore: 100 }
    ]
  };

  const saved = await callGradebook(service, "PUT", { revision: 0, scale: "polyu43", courses: [coursePlan] });
  assert.equal(saved.data.revision, 1);
  assert.equal(saved.data.courses[0].items[0].score, 88);
  assert.equal((await stat(join(dir, "gradebook.json"))).mode & 0o777, 0o600);

  await assert.rejects(
    callGradebook(service, "PUT", { revision: 0, scale: "polyu43", courses: [] }),
    { status: 409 }
  );
});

test("PolyU 4.3 and Standard 4.0 grade calculator computes current averages, reverse target scores and weighted GPA", async t => {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} },
    createElement: () => ({})
  });
  const storage = new Map();
  globalThis.localStorage = {
    length: 0,
    getItem: k => storage.get(k) || null,
    setItem: (k, v) => storage.set(k, v)
  };
  const { load } = await vueFixture(t);
  const { evaluateCoursePlan, gradeForScore, isNonCreditCourseTitle } = await load("gradebook.js");

  assert.equal(gradeForScore(91, "polyu43").gp, 4.3);
  assert.equal(gradeForScore(86, "polyu43").letter, "A");
  assert.equal(gradeForScore(86, "polyu43").gp, 4.0);
  assert.equal(isNonCreditCourseTitle("IT Security Online Training for PolyU Student 2026"), true);
  assert.equal(isNonCreditCourseTitle("ENTREPRENEURIAL FINANCE AND LEGAL CONSIDERATIONS"), false);

  const evaluated = evaluateCoursePlan({
    courseKey: "506",
    name: "GS506",
    credits: 3,
    includeGpa: true,
    targetGrade: "A",
    items: [
      { id: "1", title: "Project", weight: 50, score: 43, maxScore: 50 },
      { id: "2", title: "Final Exam", weight: 50, score: null, maxScore: 100 }
    ]
  }, "polyu43");

  assert.equal(evaluated.earnedWeighted, 43);
  assert.equal(evaluated.currentPercent, 86);
  assert.equal(evaluated.currentBand.letter, "A");
  // Target A requires 85 total; 85 - 43 = 42 across remaining 50% weight -> 84%
  assert.equal(evaluated.requiredRemainingPercent, 84);
  assert.equal(evaluated.targetStatus, "reachable");
});

test("gradebook sync-canvas imports real graded Canvas items, replaces untouched placeholders, and preserves user-customized weights on re-sync", async t => {
  const dir = await mkdtemp(join(tmpdir(), "polyflow-gradebook-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let quizScore = 96;
  let reportScore = null;
  const mockSchoolLogin = {
    async fetchGrades() {
      return {
        gradedItemsCount: reportScore !== null ? 2 : 1,
        courses: [
          {
            courseKey: "6309",
            name: "FUTURE TECHNOLOGIES: ARTIFICIAL INTELLIGENCE AND EMERGING INDUSTRIES",
            code: "GS503_26271_A",
            canvasCurrentScore: 96,
            items: [
              { id: "ca-1", title: "个人案例分析报告", weight: 33.3, score: reportScore, maxScore: 100, status: reportScore !== null ? "graded" : "submitted" },
              { id: "ca-2", title: "小组项目", weight: 33.3, score: null, maxScore: 100, status: "submitted" },
              { id: "ca-3", title: "课堂测验", weight: 33.4, score: quizScore, maxScore: 100, status: "graded" }
            ]
          },
          {
            courseKey: "3446",
            name: "Understanding China and the Hong Kong Special Administrative Region",
            code: "UCHKSAR_TPg_Chi_2026",
            canvasCurrentScore: null,
            items: [{ id: "ca-9", title: "多项选择测试题", weight: 100, score: null, maxScore: 10, status: "unsubmitted" }]
          }
        ]
      };
    }
  };

  const service = createGradebook({ directory: dir, schoolLogin: mockSchoolLogin });

  // Seed untouched placeholder rows first (simulating pre-existing placeholder state)
  await callGradebook(service, "PUT", {
    revision: 0,
    scale: "polyu43",
    courses: [
      {
        courseKey: "6309",
        name: "未来科技：人工智能与新兴产业",
        code: "GS503",
        credits: 3,
        includeGpa: true,
        targetGrade: "A",
        items: [
          { id: "p1", title: "平时作业 / 小组项目", weight: 50, score: null, maxScore: 100 },
          { id: "p2", title: "期末考试 / 期末报告", weight: 50, score: null, maxScore: 100 }
        ]
      }
    ]
  });

  // Trigger POST /api/gradebook/sync-canvas
  const synced = await new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([Buffer.from("{}")]), { method: "POST", url: "/api/gradebook/sync-canvas" });
    const res = { status: 200, writeHead(s) { this.status = s; }, end(txt) { resolve(JSON.parse(txt)); } };
    service.handle(req, res, "/api/gradebook/sync-canvas").catch(reject);
  });

  const aiCourse = synced.courses.find(c => c.courseKey === "6309");
  assert.equal(aiCourse.items.length, 3);
  assert.equal(aiCourse.items[2].title, "课堂测验");
  assert.equal(aiCourse.items[2].score, 96);
  assert.equal(aiCourse.items[0].status, "submitted");

  const uchk = synced.courses.find(c => c.courseKey === "3446");
  assert.equal(uchk.includeGpa, false);
  assert.equal(uchk.credits, 0);

  // User customizes weights to 30 / 40 / 30, then teacher grades 个人案例分析报告 = 91
  aiCourse.items[0].weight = 30;
  aiCourse.items[1].weight = 40;
  aiCourse.items[2].weight = 30;
  await callGradebook(service, "PUT", { revision: synced.revision, scale: "polyu43", courses: synced.courses });

  reportScore = 91;
  const resynced = await new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([Buffer.from("{}")]), { method: "POST", url: "/api/gradebook/sync-canvas" });
    const res = { status: 200, writeHead(s) { this.status = s; }, end(txt) { resolve(JSON.parse(txt)); } };
    service.handle(req, res, "/api/gradebook/sync-canvas").catch(reject);
  });

  const updatedAi = resynced.courses.find(c => c.courseKey === "6309");
  assert.deepEqual(updatedAi.items.map(i => i.weight), [30, 40, 30]); // Custom weights preserved!
  assert.equal(updatedAi.items[0].score, 91); // New score synced!
});
