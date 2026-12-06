export function shortCourseCode(code, name, fallback = "Canvas") {
  const value = typeof code === "string" ? code.trim() : "";
  return value && value.length <= 24 && !String(name || "").trim().startsWith(value) ? value : fallback;
}

// Some Canvas sources include a course ID; older snapshots only carry the course name.
export function courseOptions(roster, records) {
  const options = new Map();
  const byName = new Map();
  for (const item of roster) {
    const id = String(item.id ?? item.name);
    const option = { id, name: item.name || item.code || id, code: item.code || "", count: 0 };
    options.set(id, option);
    byName.set(option.name, option);
    if (option.code) byName.set(option.code, option);
  }
  for (const record of records) {
    const key = String(record.courseId || record.course || record.code || "");
    if (!key) continue;
    let option = options.get(key);
    if (!option && !record.courseId) option = byName.get(record.course) || byName.get(record.code);
    if (!option) {
      option = { id: key, name: record.course || record.code || key, code: record.code || "", count: 0 };
      options.set(key, option);
      byName.set(option.name, option);
    }
    option.count++;
  }
  return [...options.values()];
}

export function matchesCourse(record, selected, options) {
  if (!selected) return true;
  const course = options.find(c => c.id === selected) || options.find(c => c.name === selected || c.code === selected);
  if (!course) return false;
  if (record.courseId) return String(record.courseId) === course.id;
  return [record.course, record.code].some(value => value && (value === course.name || value === course.code));
}

export function materialCourseId(item, courses) {
  if (item.courseId) return String(item.courseId);
  const match = courses.find(c => item.course === c.name || (item.code && item.code === c.code));
  return match?.id || item.course || "";
}

export function courseModulesLink(baseUrl, id) {
  if (!/^[1-9]\d*$/.test(id)) return null;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return new URL("/courses/" + id + "/modules", url.origin).href;
  } catch {
    return null;
  }
}
