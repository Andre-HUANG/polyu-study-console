import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFixture } from "./http-fixture.mjs";

const campus = "https://canvas.example.edu";
const assignment = (id) => ({ id, name: `Task ${id}`, submission: { workflow_state: "graded" } });

if (process.argv[2] === "--fixture") {
  let round = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    assert.equal(url.origin, campus);
    const path = url.pathname;
    const next = (rows) => Response.json(rows, {
      headers: { Link: `<${campus}${path}?cursor=opaque>; rel="next"` }
    });
    const laterPage = url.searchParams.has("cursor");
    if (path === "/api/v1/courses") {
      if (laterPage) return Response.json([{ id: 2, name: "Course B" }]);
      round++;
      if (round === 4) return new Response("", { status: 401 });
      return next([{ id: 1, name: "Course A" }]);
    }
    if (path === "/api/v1/courses/1/assignments") {
      if (round > 1) return Response.json([]);
      if (laterPage) return Response.json([assignment(161)]);
      return next(Array.from({ length: 160 }, (_, i) => assignment(i + 1)));
    }
    if (path === "/api/v1/courses/2/assignments") {
      if (round === 2) return new Response("", { status: 503 });
      if (round === 5) return new Response("", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      return Response.json(round === 1 ? [assignment(200)] : []);
    }
    if (path === "/api/v1/courses/1/modules") {
      const items = [{ id: 12, type: "File", title: `Notes ${round}` }];
      return Response.json([{ id: 9 }, { id: 10, items }]);
    }
    if (path === "/api/v1/courses/1/modules/9/items") {
      if (round === 2) return new Response("", { status: 503 });
      return Response.json(round === 1 ? [{ id: 8, type: "File", title: "Slides" }] : []);
    }
    if (path === "/api/v1/courses/2/modules") return Response.json([]);
    throw new Error(`Unexpected fixture request ${path}`);
  };
  await import(pathToFileURL(process.argv[3]));
} else {
  const { address, close } = await startFixture({
    args: [fileURLToPath(import.meta.url), "--fixture"],
    env: { CANVAS_BASE_URL: campus, CANVAS_API_TOKEN: "test", CANVAS_BRIDGE_ENABLED: "0" }
  });
  try {
    async function refresh() {
      const response = await fetch(`${address}/api/canvas/sync?refresh=1`);
      assert.equal(response.status, 200);
      return response.json();
    }
    const first = await refresh();
    assert.equal(first.courses.length, 2);
    assert.equal(first.assignments.length, 162);
    assert.equal(first.counts.assignments, first.assignments.length);
    assert.equal(first.assignments.find((a) => a.assignmentId === "161").source, `${campus}/courses/1/assignments/161`);
    assert.equal(first.assignments[0].priority, "已提交");
    assert.equal(first.materials[0].source, `${campus}/courses/1/modules/items/8`);
    const partial = await refresh();
    assert.deepEqual(partial.assignments.map((a) => a.assignmentId), ["200"]);
    assert.deepEqual(partial.materials.map((m) => m.title).sort(), ["Notes 2", "Slides"]);
    assert.match(partial.warning, /2 门课程/);
    const recovered = await refresh();
    assert.deepEqual(recovered.assignments, []);
    assert.deepEqual(recovered.materials.map((m) => m.title), ["Notes 3"]);
    assert.ok(!recovered.warning);
    const forbidden = await fetch(address + "/api/canvas/sync?refresh=1");
    assert.equal((await forbidden.json()).code, "CANVAS_ACCESS_DENIED");
    const expired = await fetch(address + "/api/canvas/sync?refresh=1");
    assert.equal((await expired.json()).code, "CANVAS_AUTH_FAILED");
    console.log("Canvas token sync, paging, partial refresh and recovery passed");
  } finally {
    await close();
  }
}
