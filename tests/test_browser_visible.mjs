import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { readCanvasFeed, readFlaggedMail } from "../server/browser-visible.mjs";
import { snapshotPayload } from "../server/publish-snapshot.mjs";

const campus = "https://campus.example.test";
const calendar = campus + "/calendar";
const feed = campus + "/feeds/calendars/fixture.ics";
const mail = "https://outlook.office.com/mail/0/inbox";
const errorCode = (code) => (error) => error.code === code && error.status === 409;

// Synthetic render tree exercising the same evaluated function as the Chrome adapter.
// There are no network, authentication, storage, or navigation APIs in this fixture.
class Element {
  constructor(tag, attrs = {}, content = "", children = []) {
    Object.assign(this, { tag, attrs, content, children, parentElement: null, clientHeight: 500, scrollHeight: 500 });
    for (const child of children) child.parentElement = this;
  }
  get innerText() { return [this.content, ...this.children.map((child) => child.innerText)].filter(Boolean).join("\n"); }
  get href() { return this.attrs.href; }
  get value() { return this.attrs.value; }
  getAttribute(name) { return this.attrs[name] ?? null; }
  hasAttribute(name) { return name in this.attrs; }
  checkVisibility() { return !this.attrs.invisible; }
  getBoundingClientRect() { return { top: 1, bottom: 15, left: 0, right: 40, width: 40, height: 14 }; }
  matches(selector) {
    return selector.split(",").some((part) => {
      if (part.startsWith("#")) return this.attrs.id === part.slice(1);
      if (part === "input:not([type])") return this.tag === "input" && !("type" in this.attrs);
      const match = /^([a-z0-9]+)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(part);
      if (!match) throw new Error("Fixture does not support selector " + part);
      const [, tag, attr, value] = match;
      return (!tag || this.tag === tag) && (!attr || (attr in this.attrs && (value === undefined || this.attrs[attr] === value)));
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
  contains(node) { return this === node || this.children.some((c) => c.contains(node)); }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
}
const el = (...args) => new Element(...args);
const page = (url, document, domUrl = url) => ({
  url: () => url,
  evaluate: (read, args) => runInNewContext("(" + read.toString() + ")(args)", {
    document, location: new URL(domUrl), URL, args, innerHeight: 800, innerWidth: 1000,
    getComputedStyle: (node) => ({ overflowY: node.attrs.overflow || "visible" })
  })
});
const browser = (...pages) => ({ pages: async () => pages });
const button = (attrs, content = "") => el("button", attrs, content);
const active = () => button({ "aria-label": "Filter: Flagged" });
const row = (id = "item-1") => el("div", { role: "option", "data-item-id": id }, "", [
  el("span", { "data-field": "subject" }, "Office hours"),
  el("span", { "aria-label": "From: Professor" }, "Professor"),
  el("span", { "data-field": "preview" }, "Please sign up"),
  el("time", { datetime: "2026-11-29T00:30:00+08:00" }, "8:30")
]);
const list = (children, attrs = {}) => el("div", { role: "listbox", "aria-label": "Message list", ...attrs }, "", children);
const inbox = (controls, children, attrs = {}) => browser(page(mail, el("body", {}, "", [...controls, list(children, attrs)])));

test("Canvas reads only a displayed school calendar feed link or a visible feed dialog", async () => {
  const contents = el("body", {}, "", [
    el("a", { href: "https://someone.example/feeds/calendars/other" }, "Calendar Feed"),
    el("a", { href: campus + "/feeds/calendars/visitor" }, "Assignment link"),
    el("div", { role: "dialog", "aria-label": "Calendar Feed" }, "", [
      el("input", { type: "password", value: campus + "/feeds/calendars/password" }),
      el("input", { type: "url", value: feed })
    ])
  ]);
  assert.equal(await readCanvasFeed(browser(page(calendar, contents)), campus), feed);
  assert.equal(await readCanvasFeed(browser(page(calendar, el("body", {}, "", [el("a", { href: feed }, "日历订阅源")]))), campus), feed);
  contents.children[2].attrs.hidden = "";
  await assert.rejects(readCanvasFeed(browser(page(calendar, contents)), campus), errorCode("BROWSER_CANVAS_FEED"));
  await assert.rejects(readCanvasFeed(browser(page(campus + "/courses/1", contents)), campus), errorCode("BROWSER_PROVIDER_TAB"));
});

test("ambiguous tabs, off-site navigation, and multiple visible feeds never select an account", async () => {
  const doc = el("body", {}, "", [el("a", { href: feed }, "Calendar Feed"), el("a", { href: feed + "b" }, "Calendar Feed")]);
  await assert.rejects(readCanvasFeed(browser(page(calendar, doc), page(calendar, doc)), campus), errorCode("BROWSER_PROVIDER_TAB"));
  await assert.rejects(readCanvasFeed(browser(page(calendar, doc, "https://login.example/")), campus), errorCode("BROWSER_PAGE_CHANGED"));
  await assert.rejects(readCanvasFeed(browser(page(calendar, doc)), campus), errorCode("BROWSER_CANVAS_FEED"));
  await assert.rejects(readFlaggedMail(browser(page("https://outlook.office.com.evil.test/mail/", doc))), errorCode("BROWSER_PROVIDER_TAB"));
});

test("the displayed flagged view yields only message summaries, stable IDs and complete, unambiguous timestamps", async () => {
  const message = row();
  const sample = inbox([active()], [message]);
  const first = snapshotPayload("outlook", await readFlaggedMail(sample));
  assert.deepEqual(first.counts, { mails: 1, unread: 0, events: 0 });
  assert.equal(first.mails[0].subject, "Office hours");
  assert.equal(first.mails[0].sender, "Professor");
  assert.equal(first.mails[0].preview, "Please sign up");
  assert.equal(first.mails[0].receivedAt, "2026-11-28T16:30:00.000Z");
  assert.match(first.mails[0].id, /^web-[a-f0-9]{64}$/);
  assert.ok(first.mails[0].flagged);
  message.children[3].attrs.datetime = "08:30";
  const next = (await readFlaggedMail(sample)).mails[0];
  assert.equal(next.id, first.mails[0].id);
  assert.equal(next.receivedAt, "");
});

test("an inbox, a per-message flag button, and a focused inbox are not a selected flagged view", async () => {
  const m = row();
  const flag = button({ "aria-pressed": "true", "aria-label": "Filter: Flagged" });
  m.children.push(flag);
  flag.parentElement = m;
  const sample = inbox([button({ "aria-pressed": "true" }, "Focused")], [m]);
  await assert.rejects(readFlaggedMail(sample), errorCode("BROWSER_OUTLOOK_FILTER"));
});

test("only a confirmed empty list can clear old data; incomplete rows, virtual lists, and loading retain previous data", async () => {
  const sample = inbox([active()], [el("span", {}, "No flagged messages")]);
  assert.equal((await readFlaggedMail(sample)).mails.length, 0);
  for (const partial of [
    inbox([active()], []),
    inbox([active()], [row()], { "aria-busy": "true" }),
    inbox([active()], [row()], { "aria-rowcount": "70" }),
    inbox([active()], [row(), row()]),
    inbox([active()], [row("")]),
    inbox([active()], [el("div", { role: "option", "data-convid": "x" }, "No clear subject")])
  ]) await assert.rejects(readFlaggedMail(partial), errorCode("BROWSER_OUTLOOK_LIST"));
});
