import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { readCanvasCourses } from '../server/browser-canvas.mjs';

const campus = 'https://canvas.example.test';
const authOrigin = 'https://sso.example.edu';
const challenge = authOrigin + '/adfs/ls/';
const profile = '#global_nav_profile_link img[alt]';
const content = '#content, main, [role=main]';
const errorCode = code => e => e.status === 409 && e.code === code;

// Render fixtures expose only the DOM fields that the browser reader is permitted to use.
function node(innerText = '', attrs = {}, elements = {}) {
  return { ...attrs, innerText, getAttribute: name => attrs[name], checkVisibility: () => true,
    closest: () => null, getClientRects: () => [{}], matches: () => false,
    querySelector: name => elements[name]?.[0], querySelectorAll: name => elements[name] || [] };
}
function roster(name = 'My Course', next) {
  const cell = node('', {}, { 'a[href]': [node(name, { href: campus+'/courses/24' })] });
  return node('', {}, { [content]: [node('', {}, {
    '#my_courses_table': [node('', {}, { 'tbody tr': [cell] })],
    'a[rel="next"],.pagination a.next_page': next ? [node('Next', {href:next})] : []
  })], [profile]: [node('', {alt:'My Account'})] });
}
function assignments({ source = campus+'/courses/24/assignments/35', date = '2026-12-01T23:59:00+08:00', grades = false, tabs = [] } = {}) {
  const row = node('', {id:'assignment_35'}, {
    'a.ig-title[href]': [node('Case study', {href:source})],
    '.assignment-date-due': [node('Due 1 Dec', {}, { 'time[datetime]': [node('1 Dec', {datetime:date})] })]
  });
  return node('', {}, { [content]: [node('', {}, {
    '.assignment-list, .assignment_group': [node()], '.ig-row[id^="assignment_"]': [row]
  })], [profile]: [node('', { alt: 'My Account' })],
  '#section-tabs a[href]': [...tabs, ...(grades ? [node('Grades', {href:campus+'/courses/24/grades'})] : [])] });
}
function grades() {
  const row = node('', { id:'submission_35' }, { 'td.submitted': [node('1 Dec at 22:30')] });
  return node('', {}, { '#grades_summary':[node('',{}, {'tr[id^="submission_"]':[row]})], [profile]: [node('',{alt:'My Account'})] });
}
function browserFor(open, { autoReturn = '', initialTabs = [], onPoll } = {}) {
  const pages = [...initialTabs], visited = [];
  const browser = { pages: async () => pages.filter(p=>!p.closed), defaultBrowserContext() {return this;},
    async newPage(options) {
      assert.deepEqual(options,{background:true});
      let location = new URL('about:blank'), document;
      const page = { closed: false, url: () => location.href, async close() {this.closed=true;},
        async goto(target) {
          visited.push(target);
          const result = open(new URL(target),visited.length);
          location = new URL(result.redirect || target);
          document = result.doc;
          const address = location.href;
          return {url:()=>address, status:()=>result.status || 200};
        },
        async evaluate(fn, arg) {return runInNewContext('('+fn+')(arg)',{ document, location, URL, arg });},
        async waitForFunction(fn, options, arg) {
          if (typeof arg === 'string' && autoReturn) {location = new URL(autoReturn);}
          let value = await this.evaluate(fn,arg);
          for (let n = 0; !value && onPoll && n < 3; n++) {
            onPoll(location, n);
            value = await this.evaluate(fn, arg);
          }
          if (!value) throw Object.assign(new Error('fixture timed out'), { name: 'TimeoutError' });
          return {jsonValue: ()=>JSON.parse(JSON.stringify(value)), dispose: async()=>{}};
        }
      };
      pages.push(page); return page;
    }
  };
  return { browser, pages, visited };
}

test('reads visible current courses, due timestamps and submitted indicators through Python', async () => {
  const existing = {url:()=>campus+'/dashboard', closed:false};
  const f = browserFor(url => ({ doc: url.pathname.endsWith('/assignments') ? assignments({grades:true}) :
    url.pathname.endsWith('/grades') ? grades() : roster() }),{initialTabs:[existing]});
  const result = await readCanvasCourses(f.browser,campus);
  assert.deepEqual(result.counts, {courses:1,assignments:1,materials:0});
  assert.equal(result.assignments[0].id,'canvas-24-35');
  assert.equal(result.assignments[0].due,'2026-12-01T15:59:00.000Z');
  assert.equal(result.assignments[0].submissionState,'submitted');
  assert.equal(result.assignments[0].isSubmitted,true);
  assert.equal(existing.closed,false);
  assert.equal(f.pages[1].closed,true);
  assert.deepEqual(f.visited.map(href=>new URL(href).pathname),['/courses','/courses/24/assignments','/courses/24/grades','/courses']);
});

test('normal SSO automatically returns to Canvas without touching the interactive tab', async () => {
  const f = browserFor((url, i) => i===1 ? {redirect:challenge} : {doc: url.pathname==='/courses' ? roster() : assignments()}, {autoReturn:campus+'/'});
  const result = await readCanvasCourses(f.browser,campus,authOrigin);
  assert.equal(result.assignments[0].submissionState,'unknown');
  assert.deepEqual(f.visited.slice(0,2),[campus+'/courses',campus+'/courses']);
});

test('manual SSO waits in one school tab across retries without navigating other tabs', async () => {
  const f = browserFor(() => ({redirect:challenge}));
  for(let n=0;n<2;n++) await assert.rejects(readCanvasCourses(f.browser,campus,authOrigin),errorCode('CANVAS_BROWSER_LOGIN_REQUIRED'));
  assert.deepEqual(f.pages.map(p=>p.closed),[false,true]);
  assert.deepEqual(f.visited,[campus+'/courses',campus+'/courses']);
});

test('login at an unexpected origin, conflicting roster, unsafe pagination and ambiguous timestamps do not replace a snapshot', async () => {
  for (const open of [
    () => ({redirect:'https://different.example.test/login'}),
    (url, i) => ({doc: url.pathname==='/courses' ? roster(i===1?'A':'Changed') : assignments()}),
    () => ({doc:roster('A','https://different.example.test/courses?page=2')}),
    url => ({doc:url.pathname==='/courses'?roster():assignments({date:'Dec 1 at midnight'})}),
    url => ({doc:url.pathname==='/courses'?roster():assignments({source:campus+'/courses/777/assignments/35'})}),
    url => ({doc:url.pathname==='/courses'?roster():assignments(), status:url.pathname==='/courses'?200:403})
  ]) {
    const f=browserFor(open);
    await assert.rejects(readCanvasCourses(f.browser,campus),errorCode('BROWSER_CANVAS_INCOMPLETE'));
    assert.ok(f.pages.every(p=>p.closed));
    assert.ok(f.visited.every(url=>url.startsWith(campus+'/courses')));
  }
});

test('a disabled course tab yields partial course records without discarding accessible coursework', async () => {
  function twoCourses() {
    const rows = ['24','96'].map(id => node('', {}, {'a[href]':[node('Course '+id,{href:campus+'/courses/'+id})]}));
    return node('',{}, { [content]:[node('', {}, {'#my_courses_table':[node('',{}, {'tbody tr':rows})]})],
      [profile]:[node('',{alt:'My Account'})], 'a#global_nav_profile_link[href]':[node('Own account',{href:campus+'/users/42'})] });
  }
  const gradePath = '/courses/96/grades';
  const grades = node('',{}, { [profile]:[node('',{alt:'My Account'})], '#grades_summary':[node('',{}, {'tr':[node('',{}, {
    'th.title a[href]':[node('Team presentation',{href:campus+'/courses/96/assignments/123/submissions/42'})],
    'td.submitted':[node('3 Dec at 8:45 PM')]
  })]})] });
  const f = browserFor(url => {
    if (url.pathname === '/courses') return {doc:twoCourses()};
    if (url.pathname === gradePath) return {doc:grades};
    if (url.pathname === '/courses/96/assignments') {
      return {redirect:campus+'/courses/96', doc:node('',{}, {[profile]:[node('',{alt:'My Account'})],
        '#section-tabs a[href]':[node('Grades',{href:campus+gradePath})]})};
    }
    return {doc:assignments()};
  });
  const snapshot = await readCanvasCourses(f.browser,campus);
  assert.deepEqual(snapshot.counts,{courses:2,assignments:2,materials:0});
  assert.deepEqual(snapshot.unavailableCourseIds,['96']);
  assert.match(snapshot.sourceAccountKey,/^[0-9a-f]{64}$/);
  const alternate = snapshot.assignments.find(a=>a.courseId==='96');
  assert.equal(alternate.source,campus+'/courses/96/assignments/123');
  assert.equal(alternate.submissionState,'submitted');
});

const home = campus + '/courses/24';
const tabLink = name => node(name, { href: home + '/' + name });
function modulesPage(rows, { collapsed = false } = {}) {
  const elements = { '.context_module': [node('', {}, {
    '.ig-header-title, .header .name': [node('Week 1')],
    '.context_module_item, .ig-row': rows.map(([title, path, kind]) => node('', { class: kind }, {
      'a.ig-title[href], a.item_link[href], .ig-info a[href]': [node(title, { href: new URL(path, home + '/').href })]
    }))
  })] };
  if (!rows.length) elements['.ig-empty-msg,.ig-row-empty,#no_context_modules_message'] = [node('No modules')];
  const selector = 'button.expand_module_link[aria-expanded="false"], [aria-controls^="context_module_content_"][aria-expanded="false"]';
  let clicks = 0;
  if (collapsed) elements[selector] = [node('', { href: '#', click: () => { clicks++; elements[selector] = []; } })];
  const doc = node('', {}, { [profile]: [node('', { alt: 'My Account' })], '#context_modules': [node('', {}, elements)] });
  return { doc, elements, clicks: () => clicks };
}

test('follows advertised Modules once, expands rendered groups, types materials and strips link secrets', async () => {
  const modules = modulesPage([
    ['Lecture.pdf', 'files/11/download?verifier=unused#view', 'attachment'],
    ['Lecture.pptx', 'modules/items/2', 'attachment'],
    ['Schedule', 'pages/week-1', 'wiki_page'],
    ['References', 'modules/items/4', 'external_url'],
    ['Code.7z', 'files/12', 'attachment'],
    ['Recording 1', 'modules/items/6', 'external_tool'],
    ['Practice lab', 'external_tools/7', 'external_tool'],
    ['Draft.pdf.docx', 'files/13', 'attachment'],
    ['Hidden quiz', 'modules/items/8', 'quiz'],
    ['Subheading', 'modules/items/9', 'context_module_item_sub_header'],
    ['Discussion', 'discussion_topics/10', 'discussion'],
    ['External.pdf', 'https://other.example.test/courses/24/files/15', 'attachment'],
    ['Another course.pdf', '/courses/99/files/16', 'attachment'],
    ['Invalid', 'pages/folder%252fchild', 'wiki_page'],
    ['Invalid', 'pages/invalid%zz', 'wiki_page'],
    ['Invalid', 'pages/bad%5Cslug', 'wiki_page'],
    ['Invalid', 'files/0', 'attachment'],
    ['Invalid', 'modules/items/123456789012345678901', 'attachment'],
    ['Duplicate.pdf', 'files/11/download?different', 'attachment']
  ], { collapsed: true });
  const f = browserFor(url => {
    if (url.pathname === '/courses') return { doc: roster() };
    if (url.href === home + '/assignments') return { doc: assignments({ tabs: [tabLink('modules'), tabLink('files')] }) };
    assert.equal(url.href, home + '/modules');
    return { doc: modules.doc };
  });
  const result = await readCanvasCourses(f.browser, campus);
  assert.equal(modules.clicks(), 1);
  assert.deepEqual(f.visited, [campus + '/courses', home + '/assignments', home + '/modules', campus + '/courses']);
  assert.equal(result.counts.materials, 8);
  assert.deepEqual(result.materials.map(m => m.type), ['PDF','SLIDES','PAGE','LINK','ZIP','VIDEO','TOOL','FILE']);
  for (const material of result.materials) {
    assert.equal(material.courseId, '24');
    assert.equal(material.course, 'My Course');
    assert.equal(material.live, true);
    assert.match(material.meta, /Week 1/);
    assert.equal(new URL(material.source).search, '');
    assert.equal(new URL(material.source).hash, '');
  }
  assert.equal(result.materials[0].source, home + '/files/11/download');
});

test('skips hidden, external and query-bearing navigation links without extra requests', async () => {
  const tabs = [node('Modules', { href: home + '/modules?preview=true' }),
    node('Foreign', { href: 'https://other.example.test/courses/24/files' }),
    { ...tabLink('files'), checkVisibility: () => false }];
  const f = browserFor(url => ({ doc: url.pathname === '/courses' ? roster() : assignments({ tabs }) }));
  const result = await readCanvasCourses(f.browser, campus);
  assert.equal(result.counts.materials, 0);
  assert.deepEqual(result.unavailableMaterialCourseIds, ['24']);
  assert.deepEqual(f.visited, [campus + '/courses', home + '/assignments', campus + '/courses']);
});

test('reads module-based course homes with no Assignments tab or module navigation link', async () => {
  const materials = modulesPage([['Reading.pdf', 'files/11', 'attachment']]);
  const f = browserFor(url => url.pathname === '/courses' ? { doc: roster() } : { redirect: home, doc: materials.doc });
  const result = await readCanvasCourses(f.browser, campus);
  assert.deepEqual(result.unavailableCourseIds, ['24']);
  assert.deepEqual(result.counts, { courses: 1, assignments: 0, materials: 1 });
  assert.deepEqual(f.visited, [campus + '/courses', home + '/assignments', campus + '/courses']);
});

test('falls back to visible Files for empty or disabled Modules and skips unavailable material lists', async () => {
  for (const [moduleStatus, fileStatus] of [[200, 200], [403, 200], [403, 403]]) {
    const tabs = [tabLink('modules'), tabLink('files')];
    const f = browserFor(url => {
      if (url.pathname === '/courses') return { doc: roster() };
      if (url.href === home + '/assignments') return { doc: assignments({ tabs }) };
      if (url.href === home + '/modules') return { doc: modulesPage([]).doc, status: moduleStatus };
      assert.equal(url.href, home + '/files');
      return { status: fileStatus, doc: node('', {}, { [content]: [node('', {}, { 'a[href]': [
        node('Examples.zip', { href: home + '/files/50/download?verifier=test' }),
        node('Other course.zip', { href: campus + '/courses/70/files/51' })
      ] })], [profile]: [node('', { alt: 'My Account' })] }) };
    });
    const result = await readCanvasCourses(f.browser, campus);
    assert.equal(result.counts.assignments, 1);
    assert.deepEqual(result.unavailableMaterialCourseIds || [], moduleStatus === 403 ? ['24'] : []);
    assert.deepEqual(result.materials.map(m => m.source), fileStatus === 200 ? [home + '/files/50'] : []);
    if (fileStatus === 200) assert.match(result.materials[0].meta, /课程文件/);
  }
});

test('grades use actual numeric scores, explicit missing labels and conservative unknown states', async () => {
  for (const [score, status, expected] of [['0', '', 'graded'], ['9.5 / 10', '', 'graded'], ['-', 'Missing', 'missing'],
    ['N/A', '', 'unknown'], ['- / 100', '', 'unknown']]) {
    const row = node('', { id: 'submission_35' }, {
      'td.score .grade': [node(score)], 'td.submitted': [node('')], 'td.status': [node(status)]
    });
    const gradePage = node('', {}, { '#grades_summary': [node('', {}, { 'tr[id^="submission_"]': [row] })],
      [profile]: [node('', { alt: 'My Account' })] });
    const f = browserFor(url => ({ doc: url.pathname === '/courses' ? roster() :
      url.href === home + '/grades' ? gradePage : assignments({ grades: true }) }));
    const result = await readCanvasCourses(f.browser, campus);
    assert.equal(result.assignments[0].submissionState, expected);
  }
});

test('waits for an expanded module panel to mount and render before replacing the course material list', async () => {
  const modules = modulesPage([['Notes.pdf', 'files/11', 'attachment']]);
  const toggleSelector = 'button.expand_module_link[aria-expanded="false"], [aria-controls^="context_module_content_"][aria-expanded="false"]';
  const itemSelector = '.context_module_item, .ig-row';
  const group = modules.elements['.context_module'][0];
  const elements = {};
  const panelId = 'context_module_content_6';
  modules.elements[toggleSelector] = [node('', { 'aria-controls': panelId, click: () => {
    modules.elements[toggleSelector] = [];
  } })];
  const polled = [];
  const f = browserFor(url => {
    if (url.pathname === '/courses') return { doc: roster() };
    if (url.href === home + '/assignments') return { doc: assignments({ tabs: [tabLink('modules')] }) };
    return { doc: modules.doc };
  }, { onPoll(location, n) {
    assert.equal(location.href, home + '/modules');
    polled.push(n);
    if (n === 0) modules.elements['#' + panelId] = [node('', {}, elements)];
    if (n === 1) elements[itemSelector] = group.querySelectorAll(itemSelector);
  } });
  assert.equal((await readCanvasCourses(f.browser, campus)).counts.materials, 1);
  assert.deepEqual(polled, [0, 1]);
});

test('an unrendered Modules shell marks only course materials as unavailable', async () => {
  const doc = node('', {}, { [profile]: [node('', { alt: 'My Account' })], '#context_modules': [node()] });
  const f = browserFor(url => ({ doc: url.pathname === '/courses' ? roster() :
    url.href === home + '/assignments' ? assignments({ tabs: [tabLink('modules')] }) : doc }));
  const result = await readCanvasCourses(f.browser, campus);
  assert.deepEqual(result.unavailableMaterialCourseIds, ['24']);
  assert.equal(result.counts.assignments, 1);
});
