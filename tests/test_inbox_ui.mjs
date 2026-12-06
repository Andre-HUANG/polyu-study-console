import assert from "node:assert/strict";
import test from "node:test";

test("switching language updates mail source, last sync and combined Canvas notices without hiding date details", async t => {
  const { vueFixture } = await import("./vue-fixture.mjs");
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { dataset: { deployment: "private" } }, createElement() { return {}; } });
  const { load, vue } = await vueFixture(t);
  const { state } = await load("store.js");
  const { setDateLanguage } = await load("utils.js");
  setDateLanguage(() => state.preferences.language);
  const { default: Inbox } = await load("views/InboxView.js");
  const { default: Settings } = await load("views/SettingsView.js");
  const { default: Connections } = await load("components/PrivateConnections.js");
  state.preferences.chineseFirst = true;
  state.preferences.language = "zh";
  state.integration.outlook = { configured: true, source: "browser" };
  const stamp = "2026-12-01T06:00:00Z";
  state.mailSync.lastSync = stamp;
  const inbox = Inbox.setup(), settings = Settings.setup(), connections = Connections.setup();
  assert.match(inbox.lede.value, /上次更新于/);
  const m = { subjectEn: "Original subject", translatedSubject: "译文", subject: "Original subject" };
  assert.equal(inbox.listSubject(m), "译文");
  state.preferences.language = "en";
  await vue.nextTick();
  assert.match(inbox.lede.value, /Server Chrome.*last updated.*14:00/);
  assert.equal(inbox.listSubject(m), "Original subject");
  assert.equal(inbox.ib.showTranslation, false);
  assert.match(settings.lastSuccess(stamp), /Last successful sync.*Dec.*14:00/);
  assert.equal(connections.notice("有 2 门课程的作业列表未能完整读取。 日历活动暂时无法读取。"),
    "Assignment lists were incomplete for 2 courses. Calendar events are temporarily unavailable.");
  state.integration.outlook = { configured: true, source: "bridge", account: { name: "Test account" } };
  assert.match(settings.mailSource.value, /Outlook on the web.*Test account/);
  state.preferences.language = "zh";
  await vue.nextTick();
  assert.equal(inbox.ib.showTranslation, true);
});

test("the retired mail reader and desktop mail login leave browser-based mail available", async t => {
  const { mkdir, readFile, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { startFixture } = await import("./http-fixture.mjs");
  const site = await startFixture({ includeWeb: true, env: { OUTLOOK_LOCAL_ENABLED: "1" } });
  t.after(site.close);

  const directory = join(site.directory, ".data");
  await mkdir(directory, { recursive: true });
  const local = join(directory, "outlook-local.json");
  const reader = join(directory, "mail-reader.json");
  await writeFile(local, JSON.stringify({ app: "mail" }));
  await writeFile(reader, JSON.stringify({ revision: 1 }));
  const status = async () => (await (await fetch(site.address + "/api/integrations/status")).json()).outlook;

  assert.equal((await status()).configured, false);
  assert.equal((await status()).bridgeEnabled, true);
  const retired = await fetch(site.address + "/api/integrations/outlook/local/connect", { method: "POST" });
  assert.equal(retired.status, 404);
  assert.equal((await fetch(site.address + "/api/mail-reader/state")).status, 404);
  assert.equal((await fetch(site.address + "/src/views/MailReaderView.js")).status, 404);
  assert.equal((await fetch(site.address + "/api/outlook/sync")).status, 503);
  await writeFile(join(directory, "outlook-bridge.json"), JSON.stringify({ connectedAt: "2026-12-06T16:00:00Z" }));
  assert.equal((await status()).source, "bridge");
  assert.equal(JSON.parse(await readFile(local, "utf8")).app, "mail");
  assert.equal(JSON.parse(await readFile(reader, "utf8")).revision, 1);
});
