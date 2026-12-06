import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { vueFixture } from "./vue-fixture.mjs";

test("the vendored Vue compiler accepts the application, all seven views and their nested dialogs", async t => {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement: { dataset: { deployment: "private" } }, createElement() { return {}; }
  });
  const { root, load, vue } = await vueFixture(t);
  const seen = new Set(), names = [];
  function check(component, name) {
    if (!component || typeof component.template !== "string" || seen.has(component)) return;
    seen.add(component);
    names.push(name);
    const errors = [];
    const render = vue.compile(component.template, {
      decodeEntities: text => text,
      onError(error) { errors.push(error); }
    });
    assert.deepEqual(errors.map(error => error.message), [], name);
    assert.equal(typeof render, "function", name);
    for (const [key, child] of Object.entries(component.components || {})) check(child, name + "/" + key);
  }
  check((await load("App.js")).default, "App");
  const views = await readdir(join(root, "src/views"));
  for (const file of ["HomeView", "AssignmentsView", "MaterialsView", "CalendarView", "InboxView", "SettingsView"]) {
    assert.ok(views.includes(file + ".js"), file);
  }
  for (const file of views.filter(name => name.endsWith(".js"))) check((await load("views/" + file)).default, file);
  for (const file of await readdir(join(root, "src/components"))) {
    if (!file.endsWith(".js")) continue;
    for (const [key, component] of Object.entries(await load("components/" + file))) check(component, file + "/" + key);
  }
  assert.ok(names.some(name => name.endsWith("/SearchPalette")));
  assert.ok(names.some(name => name.endsWith("/CalendarDialog")));
  assert.ok(names.some(name => name.endsWith("/AssignmentDrawer")));
  t.diagnostic(names.length + " Vue templates compiled");
});
