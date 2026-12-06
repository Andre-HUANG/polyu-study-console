import { createHash } from "node:crypto";
import { ApiError } from "./http.mjs";

const outlookOrigins = new Set(["https://outlook.office.com", "https://outlook.office365.com", "https://outlook.cloud.microsoft"]);
export const browserViewMessages = Object.freeze({
  BROWSER_PROVIDER_TAB: "请在服务器 Chrome 中打开对应的学校日历或 Outlook 邮箱，并只保留一个该服务的标签页。",
  BROWSER_CANVAS_FEED: "请在学校 Canvas 的日历页打开“日历订阅源（Calendar Feed）”，让订阅地址显示在页面上，再重试。",
  BROWSER_OUTLOOK_FILTER: "请在 Outlook 邮件列表中选择“筛选 → 已标记（Flagged）”，再读取当前列表。",
  BROWSER_OUTLOOK_LIST: "当前页面没有显示可完整识别的已标记邮件列表。请等待列表加载完成再重试。原有邮件已保留。",
  BROWSER_PAGE_CHANGED: "学校页面已切换或关闭，请回到对应的标签页再试一次。"
});
const fail = (code) => { throw new ApiError(409, code, browserViewMessages[code]); };

// Runs inside a provider tab. Return only values represented by the rendered UI.
function readVisible({ provider, origin, pathname }) {
  if (location.origin !== origin || location.pathname !== pathname) return { error: "BROWSER_PAGE_CHANGED" };
  function visible(el) {
    if (!el || el.closest('[hidden],[inert],[aria-hidden="true"]') ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }
  const text = (value) => (value || "").trim().replace(/\s+/g, " ");
  const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
  const label = (node) => text(node.getAttribute("aria-label") || node.innerText || node.getAttribute("title"));

  if (provider === "canvas") {
    const feeds = new Set();
    function collect(raw) {
      let value;
      try { value = new URL(raw, origin); } catch { return; }
      if (value.href.length <= 4000 && value.origin === origin && !value.username && !value.password && !value.hash &&
          /^\/feeds\/calendars\/[\w.~-]+$/.test(value.pathname)) feeds.add(value.href);
    }
    const feedLabel = /calendar\s*feed|日[历曆](?:订阅|訂閱|来源|來源)|行事曆(?:摘要|訂閱)/i;
    for (const link of all(document, "a[href]")) {
      if (feedLabel.test(label(link))) collect(link.href);
    }
    for (const panel of all(document, '[role="dialog"],dialog,#calendar_feed_box')) {
      if (!feedLabel.test([label(panel), panel.innerText].join(" "))) continue;
      for (const link of all(panel, "a[href]")) collect(link.href);
      for (const input of all(panel, 'input:not([type]),input[type="text"],input[type="url"],textarea')) {
        collect(input.value);
      }
    }
    return feeds.size === 1 ? { feed: [...feeds][0] } : { error: "BROWSER_CANVAS_FEED" };
  }

  const listScopes = all(document, '[role="listbox"],[role="grid"],[role="list"],[data-app-section="MessageList"]')
    .filter((n) => n.getAttribute("data-app-section") === "MessageList" ||
      /^(?:message list|mail list|emails?|邮件列表|郵件清單|郵件列表|消息列表)(?:[,，:].*)?$/i.test(text(n.getAttribute("aria-label"))));
  const lists = listScopes.filter((n) => !listScopes.some((other) => other !== n && n.contains(other)));
  const flagName = /^(?:flagged(?: (?:messages|mail))?|已(?:标记|標記|加旗标|加上旗標|標幟)(?:的?郵件|的?邮件)?)$/i;
  const filterName = /^(?:filter(?:ed)?(?: by)?|筛选(?:条件)?|篩選(?:條件)?)(?:\s*[:：,(（-]\s*|\s+)(?:flagged|已标记|已標記|已加旗标|已加上旗標|已標幟)\s*[)）]?$/i;
  const rowSelector = '[role="option"],[role="row"],[role="listitem"],[data-convid],[data-item-id]';
  const selected = all(document, 'button,[role="button"],[aria-checked="true"],[aria-selected="true"],[aria-pressed="true"],[aria-current="page"]')
    .some((node) => {
      const containingRow = node.closest(rowSelector);
      if ((containingRow && lists.some((l) => l.contains(containingRow))) ||
          node.closest('article,[role="article"],[data-app-section="ReadingPane"]')) return false;
      const name = label(node);
      if (filterName.test(name)) return true;
      if (!flagName.test(name)) return false;
      const active = ["aria-checked", "aria-selected", "aria-pressed"].some((k) => node.getAttribute(k) === "true") ||
        node.getAttribute("aria-current") === "page";
      return active && (["menuitemradio", "menuitemcheckbox", "treeitem", "tab"].includes(node.getAttribute("role")) ||
        !!node.closest('[role="menu"],[role="toolbar"],[role="navigation"],nav'));
    });
  if (!selected) return { error: "BROWSER_OUTLOOK_FILTER" };
  const incomplete = () => ({ error: "BROWSER_OUTLOOK_LIST" });
  if (lists.length !== 1) return incomplete();
  const list = lists[0];
  if (list.closest('[aria-busy="true"]') || all(list, '[aria-busy="true"],[role="progressbar"]').length) return incomplete();
  const rows = [...list.querySelectorAll(rowSelector)].filter((n) => !n.parentElement.closest(rowSelector) ||
    !list.contains(n.parentElement.closest(rowSelector)));
  const count = Number(list.getAttribute("aria-rowcount"));
  if (rows.length > 40 || count === -1 || count > rows.length || rows.some((node, index) =>
    !visible(node) || Number(node.getAttribute("aria-setsize")) === -1 || Number(node.getAttribute("aria-setsize")) > rows.length ||
    (node.hasAttribute("aria-posinset") && Number(node.getAttribute("aria-posinset")) !== index + 1)
  )) return incomplete();
  for (let el = list; el && !el.matches('main,[role="main"],body'); el = el.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 2) return incomplete();
  }
  if (!rows.length) {
    const empty = /^(?:no (?:flagged )?(?:messages|items|emails)(?: (?:here|in this (?:view|folder)))?[.!]?|没有(?:已标记的)?邮件[。！]?|沒有(?:已標記的)?郵件[。！]?|沒有任何郵件[。！]?)$/i;
    const confirmed = [list, ...all(list, 'p,span,h2,h3,[role="status"]')].some((n) => empty.test(text(n.innerText)));
    return confirmed ? { items: [] } : incomplete();
  }
  function field(row, selector) {
    const node = all(row, selector)[0];
    return node ? text(node.innerText) : "";
  }
  const items = [];
  for (const row of rows) {
    const fields = all(row, '[aria-label],[title]');
    function prefixed(re) {
      for (const el of fields) {
        const match = re.exec(text(el.getAttribute("aria-label") || el.getAttribute("title")));
        if (match) return match[1];
      }
      return "";
    }
    const link = all(row, "a[href]").find((n) => {
      const url = new URL(n.href);
      return url.origin === origin && !url.username && !url.password && /^\/mail\/(?:[^/?#]+\/)*id\/[^/]+\/?$/i.test(url.pathname);
    });
    const href = link ? new URL(link.href) : null;
    const linkPath = href ? href.origin + href.pathname : "";
    const subject = field(row, '[data-field="subject"],[data-testid="message-subject"],[data-testid="messageSubject"],[role="heading"]') ||
      prefixed(/^(?:subject|主题|主旨)\s*[:：]\s*(.+)$/i) || (link && text(link.innerText));
    const identifier = row.getAttribute("data-item-id") || row.getAttribute("data-convid") || linkPath;
    if (!subject || !identifier || identifier.length > 4096) return incomplete();
    const time = all(row, "time[datetime]")[0];
    const received = time?.getAttribute("datetime") || "";
    const sender = field(row, '[data-field="sender"],[data-testid="message-sender"],[data-testid="senderName"]') ||
      prefixed(/^(?:from|发件人|寄件者|寄件人)\s*[:：]\s*(.+)$/i);
    const preview = field(row, '[data-field="preview"],[data-testid="message-preview"],[data-testid="messagePreview"]');
    const unread = fields.some((el) => /^(?:unread|mark as read|未读|未讀|标为已读|標示為已讀)$/i.test(text(el.getAttribute("aria-label") || el.getAttribute("title"))));
    items.push({ identifier, subject: subject.slice(0, 300), sender: sender.slice(0, 200), preview: preview.slice(0, 300), unread,
      received: received.slice(0, 50), link: linkPath || null });
  }
  return { items };
}

async function inspect(browser, provider, matches) {
  try {
    const pages = [];
    for (const page of await browser.pages()) {
      let url;
      try { url = new URL(page.url()); } catch { continue; }
      if (url.protocol === "https:" && !url.username && !url.password && matches(url)) pages.push({ page, url });
    }
    if (pages.length !== 1) fail("BROWSER_PROVIDER_TAB");
    const { page, url } = pages[0];
    const result = await page.evaluate(readVisible, { provider, origin: url.origin, pathname: url.pathname });
    if (result.error) fail(result.error);
    return { result, origin: url.origin };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    fail("BROWSER_PAGE_CHANGED");
  }
}

export async function readCanvasFeed(browser, canvasOrigin) {
  const origin = new URL(canvasOrigin).origin;
  const { result } = await inspect(browser, "canvas", (u) => u.origin === origin && /^\/calendar\/?$/.test(u.pathname));
  return result.feed;
}

export async function readFlaggedMail(browser) {
  const { result, origin } = await inspect(browser, "outlook", (u) => outlookOrigins.has(u.origin) && /^\/(?:mail|owa)(?:\/|$)/i.test(u.pathname));
  const ids = new Set();
  const mails = result.items.map((item) => {
    const id = "web-" + createHash("sha256").update(origin + "\n" + item.identifier).digest("hex");
    if (ids.has(id)) fail("BROWSER_OUTLOOK_LIST");
    ids.add(id);
    const iso = /^\d{4}-\d{2}-\d{2}T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(item.received);
    const date = iso && Date.parse(item.received);
    return { id, subject: item.subject, sender: item.sender, preview: item.preview, link: item.link,
      flagged: true, important: false, unread: item.unread, receivedAt: Number.isFinite(date) ? new Date(date).toISOString() : "" };
  });
  return { fetchedAt: new Date().toISOString(), mails, events: [], counts: { mails: mails.length, unread: mails.filter((m) => m.unread).length, events: 0 } };
}
