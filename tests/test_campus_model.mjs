import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { STOPS, blockIds, frame, indexBuildings, nextCampusClass, parseRoom } from "../web/src/campus/campusModel.js";

const model = JSON.parse(await readFile(new URL("../web/assets/polyu-campus.json", import.meta.url), "utf8"));
const index = indexBuildings(model);

test("the OpenStreetMap campus model carries attribution and every tour stop resolves to real buildings", () => {
  assert.equal(model.license, "ODbL-1.0");
  assert.match(model.attribution, /OpenStreetMap/);
  for (const id of ["M", "V", "L", "Y", "Z", "PQ", "core-A"]) assert.ok(index.has(id), id);
  assert.ok(index.get("V").volumes.some((volume) => volume.skillion), "Innovation Tower keeps its sloped roofs");
  for (const stop of STOPS) {
    for (const id of stop.ids) assert.ok(index.has(id), `${stop.id} → ${id}`);
    if (stop.ids.length) assert.ok(frame(stop.ids, index).radius > 5, stop.id);
  }
});

test("room codes map to PolyU blocks without matching course codes or meeting links", () => {
  assert.deepEqual(parseRoom("Y302"), { block: "Y", code: "Y302" });
  assert.deepEqual(parseRoom("Lecture, PQ-703"), { block: "PQ", code: "PQ703" });
  assert.equal(parseRoom("AI101 案例工作坊"), null);
  assert.equal(parseRoom("Zoom 线上"), null);
  assert.equal(parseRoom("COMP5241"), null);
  assert.deepEqual(blockIds("P", index), ["P", "core-P"]);
});

test("the next campus class skips online sessions and classes that already ended", () => {
  const now = new Date("2026-12-02T13:00:00Z"); // 21:00 HKT
  const events = [
    { date: "2026-12-02", time: "09:00", end: "10:00", title: "Earlier", place: "M1603" },
    { date: "2026-12-03", time: "08:00", title: "Online", place: "Zoom" },
    { date: "2026-12-03", time: "09:30", title: "Cloud Computing", place: "Y302" }
  ];
  const next = nextCampusClass(events, index, now);
  assert.equal(next.event.title, "Cloud Computing");
  assert.deepEqual(next.ids, ["Y"]);
  assert.equal(nextCampusClass([], index, now), null);

  const personal = [
    { date: "2026-12-03", time: "14:00", end: "16:00", title: "Done Lab PQ703", done: true },
    { date: "2026-12-03", time: "18:30", end: "21:20", title: "GS503 人工智能导论", note: "教室 PQ703" }
  ];
  const fromSchedule = nextCampusClass(personal, index, now);
  assert.equal(fromSchedule.event.title, "GS503 人工智能导论");
  assert.equal(fromSchedule.room.code, "PQ703");
  assert.deepEqual(fromSchedule.ids, ["PQ"]);
});
