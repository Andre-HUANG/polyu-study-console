import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Load the same browser ESM modules and the exact vendored Vue used in production.
export async function vueFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "polyflow-vue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vue = join(root, "node_modules/vue");
  await mkdir(vue, { recursive: true });
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(vue, "package.json"), '{"type":"module","main":"index.js"}');
  await cp(new URL("../web/vendor/vue.esm-browser.prod.js", import.meta.url), join(vue, "index.js"));
  await cp(new URL("../web/src/", import.meta.url), join(root, "src"), { recursive: true });
  return {
    root,
    load: name => import(pathToFileURL(join(root, "src", name)).href),
    vue: await import(pathToFileURL(join(vue, "index.js")).href)
  };
}
