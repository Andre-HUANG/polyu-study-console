import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ApiError } from "./http.mjs";

const parser = fileURLToPath(new URL("../bridge/server_canvas_reader.py", import.meta.url));
const challenges = new WeakMap();
class CoursePageDisabled extends Error {}
const incomplete = () => new ApiError(409, "BROWSER_CANVAS_INCOMPLETE", "未能完整读取 Canvas 当前课程和作业，原有数据已保留。");
const loginRequired = () => new ApiError(409, "CANVAS_BROWSER_LOGIN_REQUIRED", "请在服务器 Chrome 的学校登录标签页完成验证。");

function signInPage(href, origin, authOrigin) {
  const url = URL.canParse(href) ? new URL(href) : null;
  if (!url) return false;
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.origin === origin) return /^\/(?:login|saml2)(?:\/|$)/.test(url.pathname);
  if ([authOrigin, "https://login.microsoftonline.com", "https://login.windows.net"].includes(url.origin)) return true;
  return /login\.microsoftonline\.com|duosecurity\.com|shibboleth|adfs|connect\.polyu\.edu\.hk|idp\./i.test(url.hostname);
}

// Executed by Chrome on one fixed school page. Only inspect the rendered course
// table, assignment lists and their ordinary navigation controls.
function readList({ origin, path, courseId }) {
  if (location.origin !== origin || location.pathname.replace(/\/$/, "") !== path) return { error: true };
  const shown = (el) => el && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    !el.closest('[hidden],[inert]') && el.getClientRects().length > 0;
  const text = (el) => shown(el) ? el.innerText.trim().replace(/\s+/g, " ") : "";
  const visible = (root, selector) => [...root.querySelectorAll(selector)].filter(shown);
  const main = document.querySelector("#content, main, [role=main]");
  if (!main || visible(main, '.loadingIndicator,[aria-busy="true"],[role="progressbar"]').length) return false;
  const account = document.querySelector('#global_nav_profile_link img[alt]')?.getAttribute('alt') || "";
  const profileLink = visible(document, 'a#global_nav_profile_link[href]')[0];
  const profileURL = profileLink && new URL(profileLink.href);
  const userId = profileURL?.origin === origin ? /^\/users\/(\d+)\/?$/.exec(profileURL.pathname)?.[1] : undefined;
  const next = visible(main, 'a[rel="next"],.pagination a.next_page').filter(a => !a.matches('.disabled,[aria-disabled="true"]'));
  let nextPage = null;
  for (const link of next) {
    const url = new URL(link.href);
    if (url.origin !== origin || url.pathname !== path || !/^\?page=[1-9]\d{0,3}$/.test(url.search) || (nextPage && nextPage !== url.search)) return { error: true };
    nextPage = url.search;
  }
  if (!courseId) {
    const table = main.querySelector("#my_courses_table");
    if (!shown(table)) {
      return /You are not enrolled in any courses\.|你[尚未没有並無]*注册任何课程|未註冊任何課程/i.test(main.innerText) ? { rows: [], account, userId, nextPage } : false;
    }
    const listing = visible(table, 'tbody tr');
    if (!listing.length) return false;
    const courses = new Map();
    for (const tr of listing) {
      // Canvas versions use either th or td for the title. The ordinary course
      // hyperlink is stable across layouts. Exclude invitation and settings links.
      const links = visible(tr, 'a[href]').map(link => ({ link, url:new URL(link.href) })).filter(({link,url}) =>
        url.origin === origin && !url.search && !url.hash && /^\/courses\/\d+\/?$/.test(url.pathname) && text(link));
      const ids = new Set(links.map(({url}) => url.pathname.split('/')[2]));
      if (ids.size > 1) return {error:true};
      if (!links.length) {
        if (!tr.children?.length || visible(tr, 'a[href]').some(link => /\/courses\/\d+/.test(link.href) && !new URL(link.href).search)) return {error:true};
        continue;
      }
      const id = links[0].url.pathname.split('/')[2];
      const name = text(links[0].link).slice(0,160);
      if (courses.has(id) && courses.get(id).name !== name) return {error:true};
      courses.set(id,{id,name});
    }
    const rows = [...courses.values()];
    return { rows, account, userId, nextPage };
  }
  const toggles = visible(main, 'button.element_toggler[aria-expanded="false"][aria-controls^="assignment_group_"]');
  if (toggles.length) return { collapsed: true };
  const groups = visible(main, '.assignment-list, .assignment_group');
  const nodes = visible(main, '.ig-row[id^="assignment_"]');
  const empty = visible(main, '.ig-empty-msg,.ig-row-empty').some(el => text(el));
  if (!nodes.length && !empty) return false;
  if (nodes.length > 3000 || (nodes.length && !groups.length)) return { error: true };
  const rows = [];
  for (const row of nodes) {
    const link = visible(row, 'a.ig-title[href]')[0];
    if (!link) return false;
    const url = new URL(link.href);
    const parts = /^\/courses\/(\d+)\/(assignments|quizzes|discussion_topics)\/(\d+)\/?$/.exec(url.pathname);
    const aid = /^assignment_(\d+)$/.exec(row.id)?.[1];
    if (!parts || parts[1] !== courseId || url.origin !== origin || !aid || !text(link)) return { error: true };
    const dueCell = visible(row, '.assignment-date-due')[0];
    const isTodo = /^(?:to do|待办|待辦)/i.test(text(dueCell));
    const dates = dueCell && !isTodo ? visible(dueCell, 'time[datetime]') : [];
    const due = dates[0]?.getAttribute('datetime') || '';
    if (dates.some(date => date.getAttribute('datetime') !== due)) return { error: true };
    const statusNode = visible(row, '.submission-status,.submission-missing-pill,.submission-late-pill,[data-testid="submission-status"]')[0];
    rows.push({ assignmentId: aid, resource: parts[2], resourceId: parts[3], title: text(link).slice(0,240),
      due, dueLabel: !due && !isTodo ? text(dueCell).slice(0,120) : '', status: text(statusNode).slice(0,80) });
  }
  return { rows, account, userId, nextPage };
}

// This runs on the assignments page or on the course home after a disabled-tab redirect.
function courseNavigation({ origin, courseId, path, account }) {
  if (location.origin !== origin || location.pathname.replace(/\/$/, '') !== path ||
      (document.querySelector('#global_nav_profile_link img[alt]')?.getAttribute('alt') || '') !== account) return null;
  const home = '/courses/' + courseId;
  const links = new Set();
  for (const el of document.querySelectorAll('#section-tabs a[href]')) {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || el.closest('[hidden],[inert],[aria-hidden="true"]')) continue;
    if (!URL.canParse(el.href)) continue;
    const url = new URL(el.href);
    if (url.origin === origin && !url.username && !url.password && !url.search && !url.hash) links.add(url.pathname.replace(/\/$/, ''));
  }
  return {
    syllabus: links.has(home + '/assignments/syllabus'), grades: links.has(home + '/grades'),
    modules: links.has(home + '/modules'), files: links.has(home + '/files'),
    modulesHome: path === home && !!document.querySelector('#context_modules')?.checkVisibility()
  };
}

// Read the visible grade status. A numeric score establishes grading, but the
// score itself never leaves the page. Hidden Assignments tabs can also use the
// grade/syllabus table to recover assignment titles and dates.
function readCourseTable({ origin, courseId, path, account, includeRows }) {
  const address = location.pathname.replace(/\/$/, '');
  const home = '/courses/' + courseId;
  const grades = path === home + '/grades';
  const ownGrades = grades && new RegExp('^' + home + '/grades/[0-9]+$').test(address);
  if (location.origin !== origin || (!ownGrades && address !== path) ||
      (document.querySelector('#global_nav_profile_link img[alt]')?.getAttribute('alt') || '') !== account) return { error: true };
  const table = document.querySelector(grades ? '#grades_summary' : '#syllabus');
  const rows = [], labels = {};
  if (!table?.checkVisibility()) return { rows, labels };
  const shown = el => el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && !el.closest('[hidden],[inert],[aria-hidden="true"]');
  const visibleText = el => shown(el) ? el.innerText.trim() : '';
  for (const row of table.querySelectorAll(includeRows ? 'tr' : 'tr[id^="submission_"]')) {
    if (!row.checkVisibility({ checkVisibilityCSS: true }) || row.closest('[hidden],[inert],[aria-hidden="true"]')) continue;
    let state = '';
    if (grades) {
      const score = visibleText(row.querySelector('td.score .grade'));
      const submitted = visibleText(row.querySelector('td.submitted'));
      const status = visibleText(row.querySelector('td.status'));
      if (/^[-+−]?(?:\d+(?:[.,]\d+)*|[.,]\d+)\s*%?(?:\s*(?:\/|of)\s*\d+(?:[.,]\d+)*)?$/i.test(score)) state = 'graded';
      else if (/\d/.test(submitted)) state = 'submitted';
      else if (!submitted && (/^(?:missing|缺交)$/i.test(status) ||
          shown(row.querySelector('.submission-missing-pill,.submission-status-missing,[aria-label="Missing" i]')))) state = 'missing';
      else if (/^(?:submitted|graded|unsubmitted|not submitted|已提交|已繳交|已评分|已評分|未提交)$/i.test(status)) state = status;
      const aid = /^submission_(\d+)$/.exec(row.id)?.[1];
      if (aid && state) labels[aid] = state;
    }
    if (!includeRows) continue;
    for (const link of row.querySelectorAll(grades ? 'th.title a[href]' : 'td a[href]')) {
      const title = visibleText(link).replace(/\s+/g, ' ').slice(0,240);
      if (!title) continue;
      const url = new URL(link.href);
      const match = /^\/courses\/(\d+)\/assignments\/(\d+)(?:\/submissions\/\d+)?\/?$/.exec(url.pathname);
      if (!match || match[1] !== courseId || url.origin !== origin) continue;
      const dueNode = row.querySelector(grades ? 'td.due' : 'td.dates,td.due,td span.end_date');
      const time = dueNode?.querySelector('time[datetime]');
      const due = time?.checkVisibility() ? time.getAttribute('datetime') : '';
      const dueLabel = !due ? visibleText(dueNode).slice(0,120) : '';
      rows.push({ assignmentId: match[2], resource: 'assignments', resourceId: match[2], title, due, dueLabel, status: state });
      if (rows.length > 3000) return { error: true };
    }
  }
  return { rows, labels };
}

function readMaterials({ origin, courseId, path, account, files, expandedPanels }) {
  if (location.origin !== origin || location.pathname.replace(/\/$/, '') !== path ||
      (document.querySelector('#global_nav_profile_link img[alt]')?.getAttribute('alt') || '') !== account) return { error: true };
  const shown = el => el && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]') && el.getClientRects().length > 0;
  const visible = (root, selector) => [...root.querySelectorAll(selector)].filter(shown);
  const text = (el, limit) => shown(el) ? el.innerText.trim().replace(/\s+/g, ' ').slice(0, limit) : '';
  const root = document.querySelector(files ? '#content, main, [role=main]' : '#context_modules');
  if (!shown(root) || visible(root, '.loadingIndicator,[aria-busy="true"],[role="progressbar"]').length) return false;

  const rows = new Map();
  function add(link, module, row) {
    const rawPath = (link.getAttribute('href') || '').split(/[?#]/, 1)[0];
    // Check the original attribute as well. Browsers normalize dot segments and backslashes in .href.
    if (/\\|[\u0000-\u001f\u007f]|%(?![\da-f]{2})|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath) || !URL.canParse(link.href)) return;
    const url = new URL(link.href);
    if (url.origin !== origin || url.username || url.password || url.href.split(/[?#]/, 1)[0].length > 4000) return;
    const match = /^\/courses\/([1-9]\d{0,19})\/(modules\/items\/[1-9]\d{0,19}|files\/[1-9]\d{0,19}(?:\/download)?|pages\/([^/?#]+)|external_tools\/[1-9]\d{0,19})\/?$/.exec(url.pathname);
    if (!match || match[1] !== courseId || (files && !match[2].startsWith('files/'))) return;
    if (match[3]) {
      let slug = match[3];
      for (let depth = 0; ; depth++) {
        if (depth >= 5 || slug === '.' || slug === '..' || /[\/\\?#\u0000-\u001f\u007f]/.test(slug)) return;
        if (!/%[\da-f]{2}/i.test(slug)) break;
        try { slug = decodeURIComponent(slug); } catch { return; }
      }
    }
    const title = text(link, 240);
    if (!title) return;
    const hints = (row?.getAttribute('class') || '').toLowerCase();
    const has = selector => !!row?.querySelector(selector);
    const attachment = /attachment|wiki_?page/.test(hints) || /^(?:files|pages)\//.test(match[2]) || has('.icon-paperclip,.icon-document,.icon-page');
    if (!attachment && (/assignment|quiz|discussion/.test(hints) || has('.icon-assignment,.icon-quiz,.icon-discussion'))) return;
    let type = 'FILE';
    if (/\.pdf$/i.test(title)) type = 'PDF';
    else if (/\.(?:pptx?|key)$/i.test(title)) type = 'SLIDES';
    else if (/\.(?:docx?|rtf|odt|txt|md|csv|xlsx?)$/i.test(title)) type = 'FILE';
    else if (/\.(?:zip|rar|7z|tar|gz)$/i.test(title)) type = 'ZIP';
    else if (/\.(?:mp4|mov|mkv)$|recording|panopto|video/i.test(title)) type = 'VIDEO';
    else if (/wiki_?page/.test(hints) || match[2].startsWith('pages/') || has('.icon-page')) type = 'PAGE';
    else if (/external_?tool/.test(hints) || match[2].startsWith('external_tools/')) type = 'TOOL';
    else if (/external_?url/.test(hints) || has('.icon-link')) type = 'LINK';
    else if (!/attachment/.test(hints) && !match[2].startsWith('files/') && has('.icon-document')) type = 'PAGE';
    let safePath = url.pathname.replace(/\/$/, '');
    if (files) safePath = safePath.replace(/\/download$/, '');
    if (!rows.has(safePath)) rows.set(safePath, { path: safePath, title, module, type });
  }
  if (files) {
    for (const link of visible(root, 'a[href]')) add(link, '课程文件', null);
    // An empty React mount briefly precedes both the file list and its empty state.
    if (!rows.size && !visible(root, 'tbody tr td,[role="gridcell"],.ef-directory .ef-item-row').length &&
        !/no files|folder is empty|没有文件|沒有檔案|文件夹为空|資料夾為空/i.test(root.innerText)) return false;
  } else {
    const toggles = visible(root, 'button.expand_module_link[aria-expanded="false"], [aria-controls^="context_module_content_"][aria-expanded="false"]');
    if (toggles.length) {
      if (expandedPanels) return false;
      const panels = new Set();
      for (const toggle of toggles) {
        const href = toggle.getAttribute('href');
        if (href) {
          if (!URL.canParse(href, location.href)) return { unavailable: true };
          const dest = new URL(href, location.href);
          if (dest.username || dest.password || dest.origin !== origin || dest.pathname.replace(/\/$/, '') !== path || dest.search !== location.search) return { unavailable: true };
        }
        const panel = toggle.getAttribute('aria-controls');
        if (panel && /^context_module_content_[\w-]+$/.test(panel)) panels.add(panel);
      }
      for (const toggle of toggles) toggle.click();
      return { expandedPanels: [...panels] };
    }
    const rowSelector = '.context_module_item, .ig-row';
    function hasEmptyMessage(scope) {
      if (visible(scope, '.ig-empty-msg,.ig-row-empty,#no_context_modules_message').some(el => text(el, 240))) return true;
      const empty = /^(?:(?:this (?:course|module) (?:has no|does not have any)|no) (?:modules?|(?:module )?items?|content)(?: yet| available| to (?:show|display))?|(?:this )?module is empty|没有(?:课程模块|模块|内容)|沒有(?:課程模組|模組|內容))[.!。]?$/i;
      return [scope, ...visible(scope, '.empty_state_holder,[role="status"]')].some(el => empty.test(el.innerText.trim()));
    }
    for (const id of expandedPanels || []) {
      const panel = root.querySelector('#' + id);
      if (!shown(panel) || (!visible(panel, rowSelector).length && !hasEmptyMessage(panel))) return false;
    }
    let itemCount = 0;
    for (const group of visible(root, '.context_module')) {
      const module = text(visible(group, '.ig-header-title, .header .name')[0], 120) || '课程模块';
      const items = visible(group, rowSelector);
      itemCount += items.length;
      for (const row of items) {
        if (row.parentElement?.closest('.context_module_item, .ig-row') || /sub_?header/i.test(row.getAttribute('class') || '')) continue;
        for (const link of visible(row, 'a.ig-title[href], a.item_link[href], .ig-info a[href]')) add(link, module, row);
      }
    }
    // Canvas may mount an empty root first, or update aria-expanded before its
    // controlled panel receives the items. Only a rendered list or a visible
    // empty state can authoritatively replace a course's previous materials.
    const main = document.querySelector('#content, main, [role=main]');
    if (!itemCount && !hasEmptyMessage(root) && !(main && hasEmptyMessage(main))) return false;
  }
  return rows.size > 3000 ? { unavailable: true } : { rows: [...rows.values()] };
}

async function project(origin, courses, unavailableMaterialCourseIds) {
  const input = JSON.stringify({ origin, courses, unavailableMaterialCourseIds });
  if (Buffer.byteLength(input) > 12 * 1024 * 1024) throw incomplete();
  return new Promise((resolve, reject) => {
    const worker = execFile("python3", ["-I", parser], { timeout: 8000, maxBuffer: 12 * 1024 * 1024 }, (err, output) => {
      if (err) return reject(incomplete());
      try { resolve(JSON.parse(output)); } catch { reject(incomplete()); }
    });
    worker.stdin.on("error", () => reject(incomplete()));
    worker.stdin.end(input);
  });
}

export async function readCanvasCourses(browser, canvasOrigin, authOrigin = process.env.CANVAS_AUTH_ORIGIN || "") {
  const origin = new URL(canvasOrigin).origin;
  if (origin !== canvasOrigin || !origin.startsWith("https://")) throw incomplete();
  const finishBy = Date.now() + 130_000;
  const budget = (limit) => {
    const remaining = finishBy - Date.now();
    if (remaining <= 0) throw incomplete();
    return Math.min(remaining, limit);
  };
  const page = await browser.defaultBrowserContext().newPage({ background: true });
  let keepLogin = false;
  let accountLabel;
  let rosterUserId;
  const unavailableMaterialCourseIds = new Set();
  async function navigate(target, courseId = null) {
    const res = await page.goto(target, { waitUntil: "domcontentloaded", timeout: budget(14000) });
    // The institution can complete its normal multi-hop SSO redirect in this same browser profile.
    if (signInPage(page.url(), origin, authOrigin)) {
      const ssoDeadline = Date.now() + budget(6000);
      while (Date.now() < ssoDeadline && signInPage(page.url(), origin, authOrigin)) {
        const remain = Math.max(200, ssoDeadline - Date.now());
        let timedOut = false;
        await page.waitForFunction(
          (campus) => location.origin === campus && !/^\/(login|saml2)(\/|$)/.test(location.pathname),
          { timeout: remain, polling: 160 },
          origin
        ).then(handle => handle.dispose()).catch(err => {
          if (err?.name === "TimeoutError") timedOut = true;
        });
        if (timedOut || !signInPage(page.url(), origin, authOrigin)) break;
        await delay(150);
      }
      if (signInPage(page.url(), origin, authOrigin)) throw loginRequired();
    }
    const current = new URL(page.url());
    if (current.origin !== origin) throw incomplete();
    const status = res?.url() === page.url() ? res.status() : 200;
    if (courseId && (current.pathname.replace(/\/$/, '') === '/courses/' + courseId || [401, 403, 404].includes(status))) throw new CoursePageDisabled();
    if (status >= 400) throw incomplete();
  }
  async function readPages(path, courseId) {
    let search = "";
    const visited = new Set(), rows = [];
    do {
      if (visited.has(search) || visited.size >= 15) throw incomplete();
      visited.add(search);
      const target = origin + path + search;
      await navigate(target, courseId);
      // Some SSO providers return to the dashboard after refreshing a session.
      if (new URL(page.url()).pathname === "/") await navigate(target, courseId);
      const read = async () => {
        const handle = await page.waitForFunction(readList, { timeout: budget(8000), polling: 150 }, { origin, path, courseId });
        try { return await handle.jsonValue(); } finally { await handle.dispose(); }
      };
      let result = await read();
      if (result.collapsed) {
        // Open only Canvas's assignment-group disclosure controls on our own scratch tab.
        await page.$$eval('button.element_toggler[aria-expanded="false"][aria-controls^="assignment_group_"]', (buttons, campus, pathname) => {
          if (location.origin !== campus || location.pathname.replace(/\/$/, "") !== pathname) return;
          for (const button of buttons) if (button.checkVisibility() && /^assignment_group_[\w-]+_assignments$/.test(button.getAttribute("aria-controls"))) button.click();
        }, origin, path);
        result = await read();
      }
      if (!Array.isArray(result.rows) || (accountLabel !== undefined && accountLabel !== result.account)) throw incomplete();
      accountLabel = result.account;
      if (!courseId) {
        if (rosterUserId !== undefined && (result.userId || '') !== rosterUserId) throw incomplete();
        rosterUserId = result.userId || '';
      }
      rows.push(...result.rows);
      if (rows.length > (courseId ? 3000 : 40)) throw incomplete();
      search = result.nextPage;
    } while (search);
    return rows;
  }
  async function readMaterialsPage(args, files, alreadyOnPage) {
    try {
      if (!alreadyOnPage) await navigate(origin + args.path, args.courseId);
      const wait = async expandedPanels => {
        const handle = await page.waitForFunction(readMaterials, { timeout: budget(4500), polling: 120 }, { ...args, files, expandedPanels });
        try { return await handle.jsonValue(); } finally { await handle.dispose(); }
      };
      let result = await wait(null);
      if (result.expandedPanels) result = await wait(result.expandedPanels);
      if (result.error) throw incomplete();
      if (!result.unavailable) return result.rows;
    } catch (error) {
      // A disabled tab or an unrecognized material list affects only this course.
      if (!(error instanceof CoursePageDisabled) && error.name !== 'TimeoutError') throw error;
    }
    unavailableMaterialCourseIds.add(args.courseId);
    return [];
  }
  try {
    const roster = await readPages("/courses");
    const courses = [];
    const unavailableCourseIds = [];
    for (const course of roster) {
      if (!/^[1-9]\d{0,19}$/.test(course.id)) throw incomplete();
      const home = '/courses/' + course.id;
      const args = { origin, courseId: course.id, account: accountLabel };
      let items, path = home + '/assignments';
      try {
        items = await readPages(path, course.id);
      } catch (error) {
        if (!(error instanceof CoursePageDisabled)) throw error;
        unavailableCourseIds.push(course.id);
        path = home;
        if (new URL(page.url()).pathname.replace(/\/$/, '') !== home) await navigate(origin + home);
        items = [];
      }
      const tabs = await page.evaluate(courseNavigation, { ...args, path });
      if (!tabs) throw incomplete();
      let materials = [];
      if (!tabs.modulesHome && !tabs.modules && !tabs.files) unavailableMaterialCourseIds.add(course.id);
      if (tabs.modulesHome || tabs.modules) {
        materials = await readMaterialsPage({ ...args, path: tabs.modulesHome ? home : home + '/modules' }, false, tabs.modulesHome);
      }
      if (!materials.length && tabs.files) {
        materials = await readMaterialsPage({ ...args, path: home + '/files' }, true, false);
      }
      const readTable = async (tablePath, includeRows) => {
        try { await navigate(origin + tablePath, course.id); }
        catch (error) { if (error instanceof CoursePageDisabled) return { rows: [], labels: {} }; throw error; }
        const result = await page.evaluate(readCourseTable, { ...args, path: tablePath, includeRows });
        if (result.error) throw incomplete();
        return result;
      };
      if (path === home && tabs.syllabus) {
        items = (await readTable(home + '/assignments/syllabus', true)).rows;
      }
      if (tabs.grades && (items.length || path === home)) {
        const result = await readTable(home + '/grades', !items.length);
        if (!items.length) items = result.rows;
        else for (const item of items) if (result.labels[item.assignmentId]) item.status = result.labels[item.assignmentId];
      }
      courses.push({ ...course, items, materials });
    }
    // A sign-out or an enrollment change halfway through invalidates the whole read.
    const after = await readPages("/courses");
    if (JSON.stringify(roster) !== JSON.stringify(after)) throw incomplete();
    if (courses.length && unavailableCourseIds.length === courses.length && courses.every(course => !course.items.length && !course.materials.length)) throw incomplete();
    const data = await project(origin, courses, [...unavailableMaterialCourseIds]);
    data.unavailableCourseIds = unavailableCourseIds;
    if (rosterUserId) data.sourceAccountKey = createHash('sha256').update(origin + '\n' + rosterUserId).digest('hex');
    return data;
  } catch (error) {
    if (error?.code === "CANVAS_BROWSER_LOGIN_REQUIRED" || signInPage(page.url(), origin, authOrigin)) {
      // Keep one interactive challenge available. Never navigate, type into or close
      // the user's existing Canvas, Outlook or MFA tabs, even on scheduled retries.
      const prior = challenges.get(browser);
      const existing = (await browser.pages()).some(other => other !== page && signInPage(other.url(), origin, authOrigin) &&
        (other === prior || new URL(other.url()).origin === authOrigin));
      if (!existing) { challenges.set(browser, page); keepLogin = true; }
      throw loginRequired();
    }
    throw incomplete();
  } finally {
    if (!keepLogin) await page.close().catch(() => {});
  }
}
