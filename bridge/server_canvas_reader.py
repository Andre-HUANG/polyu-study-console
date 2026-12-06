"""Project the owner's rendered Canvas courses, assignments and materials into PolyFlow records."""

import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from urllib.parse import unquote, urlsplit


ID = re.compile(r"[1-9][0-9]{0,19}")
KINDS = {"assignments": "assignment", "quizzes": "quiz", "discussion_topics": "discussion"}
MATERIAL_TYPES = {"PDF", "SLIDES", "ZIP", "VIDEO", "PAGE", "LINK", "TOOL", "FILE"}
MATERIAL_PATH = re.compile(
    r"/courses/([1-9][0-9]{0,19})/(modules/items/([1-9][0-9]{0,19})|"
    r"files/[1-9][0-9]{0,19}(?:/download)?|external_tools/[1-9][0-9]{0,19}|pages/([^/?#]+))/?"
)
LIMIT = 12 * 1024 * 1024


def text(value, limit):
    if not isinstance(value, str):
        raise ValueError("Expected text")
    return " ".join(value.split())[:limit]


def numeric_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("Invalid identifier")
    return value


def due_time(value):
    if not value:
        return ""
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)", value):
        raise ValueError("Ambiguous date")
    date = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return date.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def material_record(item, origin, course_id, course):
    path = item["path"]
    match = MATERIAL_PATH.fullmatch(path)
    if not match or match[1] != course_id or len(origin + path) > 4000:
        raise ValueError("Invalid material path")
    if match[4]:
        slug = match[4]
        if re.search(r"%(?![A-Fa-f0-9]{2})", slug):
            raise ValueError("Invalid page encoding")
        # Reject encoded separators and traversal even if the server decodes again.
        for _ in range(5):
            if slug in {".", ".."} or re.search(r"[/\\?#\x00-\x1f\x7f]", slug):
                raise ValueError("Invalid page slug")
            decoded = unquote(slug, errors="strict")
            if decoded == slug:
                break
            slug = decoded
        else:
            raise ValueError("Invalid page encoding")
    title = text(item["title"], 240)
    module = text(item["module"], 120)
    kind = item["type"]
    if not title or not module or kind not in MATERIAL_TYPES:
        raise ValueError("Invalid material metadata")
    resource = match[2].removesuffix("/download")
    # Match the existing API ID for module items. Other paths get a bounded key
    # that remains stable across title edits, module moves and repeated syncs.
    key = match[3] or hashlib.sha256(resource.encode()).hexdigest()
    return {"id": f"canvas-material-{course_id}-{key}", "courseId": course_id, "course": course,
            "title": title, "type": kind, "meta": f"{module} · Canvas", "updated": "来自浏览器会话",
            "source": origin + path.rstrip("/"), "live": True}


def make_snapshot(batch):
    origin = batch["origin"]
    site = urlsplit(origin)
    if (site.scheme != "https" or not site.hostname or site.username or site.password
            or origin != "https://" + site.netloc):
        raise ValueError("Invalid school")
    courses, assignments, materials = {}, {}, {}
    if len(batch["courses"]) > 40:
        raise ValueError("Course limit exceeded")
    for group in batch["courses"]:
        course_id = numeric_id(group["id"])
        course = text(group["name"], 160)
        if not course or course_id in courses:
            raise ValueError("Ambiguous course")
        match = re.search(r"\b[A-Z]{2,6}\s?\d{3,5}[A-Z]?\b", course, re.ASCII)
        code = match.group() if match else ""
        courses[course_id] = {"id": course_id, "name": course, "code": code}
        rows = group.get("materials", [])
        if not isinstance(rows, list):
            raise ValueError("Expected material list")
        for item in rows:
            material = material_record(item, origin, course_id, course)
            materials.setdefault(material["id"], material)
        for item in group["items"]:
            aid = numeric_id(item["assignmentId"])
            resource_id = numeric_id(item["resourceId"])
            kind = KINDS[item["resource"]]
            title = text(item["title"], 240)
            if not title:
                raise ValueError("Missing title")
            identifier = f"canvas-{course_id}-{aid}"
            state_label = text(item.get("status", ""), 80).casefold()
            state = {"submitted": "submitted", "graded": "graded", "missing": "missing",
                     "已提交": "submitted", "已繳交": "submitted", "已评分": "graded",
                     "已評分": "graded", "未提交": "unsubmitted", "缺交": "missing",
                     "not submitted": "unsubmitted", "unsubmitted": "unsubmitted"}.get(state_label, "unknown")
            row = {"id": identifier, "courseId": course_id, "assignmentId": aid, "course": course,
                   "code": code, "title": title, "category": kind, "live": True,
                   "source": f"{origin}/courses/{course_id}/{item['resource']}/{resource_id}",
                   "due": due_time(item["due"]),
                   "submissionState": state, "isSubmitted": state in ("graded", "submitted"),
                   "submission": "请在 Canvas 查看", "format": "请在 Canvas 查看"}
            if item.get("dueLabel") and not row["due"]:
                row["summary"] = "Canvas 显示的期限为「" + text(item["dueLabel"], 120) + "」。请在作业页面确认具体时间。"
            if identifier in assignments and row != assignments[identifier]:
                raise ValueError("Conflicting assignment rows")
            assignments[identifier] = row
            if len(assignments) > 3000:
                raise ValueError("Assignment limit exceeded")
    result = {"sourceMode": "browser", "fetchedAt": datetime.now(timezone.utc).isoformat(),
              "courses": list(courses.values()), "assignments": list(assignments.values()),
              "materials": list(materials.values()),
              "counts": {"courses": len(courses), "assignments": len(assignments), "materials": len(materials)}}
    if "unavailableMaterialCourseIds" in batch:
        ids = batch["unavailableMaterialCourseIds"]
        if not isinstance(ids, list) or any(numeric_id(i) not in courses for i in ids):
            raise ValueError("Invalid unavailable material course IDs")
        result["unavailableMaterialCourseIds"] = list(dict.fromkeys(ids))
    return result


if __name__ == "__main__":
    try:
        body = sys.stdin.buffer.read(LIMIT + 1)
        if len(body) > LIMIT:
            raise ValueError("Input limit exceeded")
        json.dump(make_snapshot(json.loads(body)), sys.stdout, ensure_ascii=False, separators=(",", ":"))
    except (ValueError, TypeError, KeyError, OverflowError):
        sys.exit(1)
