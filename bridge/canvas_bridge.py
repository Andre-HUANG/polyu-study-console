#!/usr/bin/env python3
"""Local-only Canvas session bridge.

The first login is completed by the user in a real Chrome window, including any
MFA challenge. Passwords are never accepted as command-line arguments or saved
by this script. Later syncs reuse Playwright's local browser profile.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urljoin, urlparse

if TYPE_CHECKING:
    from playwright.sync_api import BrowserContext, Page


ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ["POLYFLOW_DATA_DIR"]) if os.environ.get("POLYFLOW_DATA_DIR") else ROOT / ".data"
PROFILE_DIR = DATA_DIR / "canvas-profile"
MARKER_FILE = DATA_DIR / "canvas-bridge.json"
DEFAULT_BASE_URL = "https://canvas.example.edu"


def emit(payload: dict[str, Any], code: int = 0) -> None:
    print(json.dumps(payload, ensure_ascii=False))
    raise SystemExit(code)


def clean_text(value: Any, limit: int = 500) -> str:
    if not isinstance(value, str):
        return ""
    return re.sub(r"\s+", " ", value).strip()[:limit]


def description_text(value: Any) -> str:
    if not isinstance(value, str) or not value:
        return ""
    text = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    text = re.sub(r"</(?:p|li|div|h[1-6])>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()[:8_000]


def submission_type_label(types: Any) -> str:
    labels = {
        "online_upload": "文件上传",
        "online_text_entry": "文字提交",
        "online_url": "链接提交",
        "online_quiz": "在线测验",
        "discussion_topic": "讨论回复",
        "media_recording": "媒体录制",
        "student_annotation": "文档批注",
        "external_tool": "外部工具",
    }
    if not isinstance(types, list) or not types:
        return "在线提交"
    return " · ".join(labels.get(item, str(item)) for item in types)


def submission_state(submission: Any) -> str:
    if not isinstance(submission, dict):
        return "unknown"
    workflow = clean_text(submission.get("workflow_state"), 60)
    attempt = int(submission.get("attempt") or 0)
    if workflow in {"submitted", "graded", "pending_review"} or submission.get("submitted_at") or attempt > 0:
        return "graded" if workflow == "graded" else "submitted"
    return workflow or "unsubmitted"


class CanvasError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def fetch_page(page: Page, path: str) -> tuple[Any, str]:
    result = page.evaluate(
        """
        async (path) => {
          const response = await fetch(path, {
            credentials: "same-origin",
            mode: "same-origin",
            signal: AbortSignal.timeout(15000),
            headers: { accept: "application/json" }
          });
          const text = await response.text();
          const loginRedirect = response.redirected && new URL(response.url).pathname.split("/")[1] === "login";
          return { status: response.status, loginRedirect, text, link: response.headers.get("link") || "" };
        }
        """,
        path,
    )
    status = result["status"]
    if status == 401 or result.get("loginRedirect"):
        raise CanvasError("CANVAS_UNAUTHORIZED", "Canvas 要求重新验证身份。")
    if status == 403:
        raise CanvasError("CANVAS_FORBIDDEN", "Canvas 拒绝了这次读取（HTTP 403）。请在学校 Canvas 检查当前账号的访问权限。")
    if status == 429:
        raise CanvasError("CANVAS_RATE_LIMITED", "Canvas 请求过于频繁（HTTP 429），请稍后再同步。")
    if status >= 400:
        raise CanvasError("CANVAS_HTTP_ERROR", f"Canvas 暂时无法完成读取（HTTP {status}），请稍后再同步。")
    # Canvas can prefix session-authenticated JSON with a fixed anti-script guard.
    text = result["text"].lstrip().removeprefix("while(1);")
    try:
        return json.loads(text), result["link"]
    except json.JSONDecodeError as error:
        raise CanvasError("CANVAS_RESPONSE_INVALID", "Canvas 返回的内容无法解析，请稍后再同步。") from error


def fetch_json(page: Page, path: str) -> Any:
    data, _ = fetch_page(page, path)
    return data


def fetch_list(page: Page, path: str) -> list[Any]:
    url = urljoin(page.url, path)
    origin = urlparse(url)
    seen = set()
    items = []
    while url:
        parsed = urlparse(url)
        if (parsed.scheme, parsed.netloc) != (origin.scheme, origin.netloc) or url in seen:
            raise RuntimeError("Canvas 返回的分页地址无效。")
        seen.add(url)
        data, link = fetch_page(page, url)
        if not isinstance(data, list):
            raise RuntimeError("Canvas 没有返回有效的列表。")
        items.extend(data)
        next_page = re.search(r'<([^>]+)>\s*;\s*rel="next"', link, re.I)
        url = urljoin(url, next_page.group(1)) if next_page else ""
    return items


def probe_account(page: Page, base_url: str) -> dict[str, Any]:
    target, campus = urlparse(page.url), urlparse(base_url)
    same_origin = (target.scheme, target.netloc) == ("https", campus.netloc)
    if same_origin and not re.match(r"^/login(?:/|$)", target.path):
        try:
            account = fetch_json(page, "/api/v1/users/self")
        except CanvasError:
            raise
        except Exception as error:
            # Navigation or a network failure can interrupt the browser's fetch.
            raise CanvasError("CANVAS_UNREACHABLE", "暂时无法读取 Canvas 账号。请检查网络后再同步。") from error
        if isinstance(account, dict) and account.get("id"):
            return account
        raise CanvasError("CANVAS_RESPONSE_INVALID", "Canvas 返回的账号信息不完整，请稍后再同步。")

    host = target.hostname or ""
    if target.scheme == "https" and (same_origin or host.startswith("adfs.") or host == "login.microsoftonline.com"):
        raise CanvasError("CANVAS_UNAUTHORIZED", "Canvas 已转到学校登录页。")
    raise CanvasError("CANVAS_PAGE_UNAVAILABLE", "浏览器尚未返回此学校的 Canvas 页面。请检查 Canvas 地址和网络连接。")


def wait_for_account(page: Page, base_url: str, *, interactive: bool, timeout_seconds: int) -> tuple[Page, dict[str, Any]]:
    deadline = time.monotonic() + timeout_seconds
    while True:
        # Some school login flows return to Canvas in a new tab in the same login window.
        candidates = list(reversed(page.context.pages)) if interactive else [page]
        errors = []
        waiting_page = None
        for candidate in candidates:
            if candidate.is_closed():
                continue
            waiting_page = candidate
            try:
                return candidate, probe_account(candidate, base_url)
            except CanvasError as error:
                errors.append(error)
        if not errors:
            raise CanvasError("CANVAS_WINDOW_CLOSED", "Canvas 登录窗口已关闭，请重新打开并等待同步完成。")
        # If a Canvas tab responded with an error, a second tab still at SSO
        # does not make that error proof of an expired session.
        last = next((e for e in errors if e.code != "CANVAS_UNAUTHORIZED"), errors[0])
        if last.code in {"CANVAS_FORBIDDEN", "CANVAS_RATE_LIMITED", "CANVAS_HTTP_ERROR"}:
            raise last
        if time.monotonic() >= deadline:
            if last.code != "CANVAS_UNAUTHORIZED":
                raise last
            if interactive:
                raise CanvasError("LOGIN_REQUIRED", "浏览器登录尚未完成，请在 PolyU 控制台 打开的窗口中完成学校登录和 MFA。")
            raise CanvasError("AUTH_EXPIRED", "PolyU 控制台 的 Canvas 会话需要学校重新验证，请在 PolyU 控制台 打开的窗口中登录。")
        try:
            waiting_page.wait_for_timeout(1000)
        except Exception:
            if not waiting_page.is_closed():
                raise


def open_dashboard(context: BrowserContext, base_url: str) -> Page:
    from playwright.sync_api import Error as PlaywrightError, TimeoutError as PlaywrightTimeout

    page = context.pages[0] if context.pages else context.new_page()
    try:
        page.goto(f"{base_url}/dashboard", wait_until="domcontentloaded", timeout=45_000)
    except PlaywrightTimeout:
        pass
    except PlaywrightError as error:
        raise CanvasError("CANVAS_UNREACHABLE", "浏览器未能打开学校 Canvas。请检查网络后再同步。") from error
    return page


def launch_context(playwright: Any, base_url: str, headless: bool) -> BrowserContext:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        PROFILE_DIR.chmod(0o700)
    except OSError:
        pass
    options: dict[str, Any] = {
        "user_data_dir": str(PROFILE_DIR),
        "headless": headless,
        "viewport": {"width": 1280, "height": 900},
        "locale": "zh-CN",
    }
    # The persistent profile avoids asking the user to sign in on every sync.
    try:
        return playwright.chromium.launch_persistent_context(channel="chrome", **options)
    except Exception:
        return playwright.chromium.launch_persistent_context(**options)


def extract_data(page: Page, base_url: str, account: dict[str, Any]) -> dict[str, Any]:
    courses_raw = fetch_list(page, "/api/v1/courses?enrollment_state=active&per_page=100")
    courses = [
        {
            "id": str(course["id"]),
            "name": clean_text(course.get("name"), 160),
            "code": clean_text(course.get("course_code"), 80),
        }
        for course in courses_raw
        if isinstance(course, dict) and course.get("id") and not course.get("access_restricted_by_date")
    ]

    assignments: list[dict[str, Any]] = []
    materials: list[dict[str, Any]] = []
    unavailable: dict[str, list[str]] = {"assignments": [], "materials": []}
    missing_modules: list[dict[str, str]] = []
    type_map = {
        "File": ("FILE", "file"),
        "Page": ("PAGE", "book"),
        "ExternalUrl": ("LINK", "link"),
        "ExternalTool": ("TOOL", "link"),
        "Assignment": ("TASK", "task"),
        "Quiz": ("QUIZ", "task"),
        "Discussion": ("DISCUSSION", "book"),
    }
    colors = ["", "teal", "gold", "blue", "ink"]

    for course in courses:
        course_id = course["id"]
        try:
            assignment_items = fetch_list(
                page,
                f"/api/v1/courses/{course_id}/assignments"
                "?per_page=100&order_by=due_at&include[]=submission",
            )
        except Exception:
            unavailable["assignments"].append(course_id)
            assignment_items = []
        for item in assignment_items if isinstance(assignment_items, list) else []:
            if not isinstance(item, dict) or not item.get("id") or not item.get("name"):
                continue
            if item.get("published") is False:
                continue
            submission = item.get("submission")
            if not isinstance(submission, dict):
                try:
                    submission = fetch_json(
                        page,
                        f"/api/v1/courses/{course_id}/assignments/{item['id']}/submissions/self",
                    )
                except Exception:
                    submission = None
            state = submission_state(submission)
            description = description_text(item.get("description"))
            label = submission_type_label(item.get("submission_types"))
            requirements = [
                line.strip()
                for line in description.splitlines()
                if len(line.strip()) >= 12
            ][:4]
            if not requirements:
                requirements = ["打开 Canvas 作业页查看完整要求"]
            requirements.append(f"提交方式：{label}")
            assignments.append(
                {
                    "id": f"canvas-bridge-{course_id}-{item['id']}",
                    "courseId": course_id,
                    "assignmentId": str(item["id"]),
                    "course": course["name"],
                    "code": course["code"],
                    "title": clean_text(item.get("name"), 240),
                    "titleEn": clean_text(item.get("name"), 240),
                    "due": item.get("due_at") or "",
                    "points": "未设置分值"
                    if item.get("points_possible") is None
                    else f"{item.get('points_possible')} 分",
                    "submission": label,
                    "format": label,
                    "priority": "已提交" if state in {"submitted", "graded"} else "待提交",
                    "summary": (description.splitlines()[0][:180] if description else "打开 Canvas 查看完整作业说明。"),
                    "description": description or "请打开 Canvas 查看详情。",
                    "requirements": requirements,
                    "source": item.get("html_url")
                    or f"{base_url}/courses/{course_id}/assignments/{item['id']}",
                    "submissionState": state,
                    "submittedAt": submission.get("submitted_at") if isinstance(submission, dict) else None,
                    "attempt": int(submission.get("attempt") or 0) if isinstance(submission, dict) else 0,
                    "isSubmitted": state in {"submitted", "graded"},
                    "category": "attendance"
                    if re.search(r"class[\s_-]*attendance", str(item.get("name") or ""), re.I)
                    else "assignment",
                    "live": True,
                    "sourceMode": "browser-session",
                }
            )

        try:
            modules = fetch_list(
                page,
                f"/api/v1/courses/{course_id}/modules?per_page=100&include[]=items",
            )
            for module in modules:
                if not isinstance(module.get("items"), list):
                    try:
                        module["items"] = fetch_list(
                            page,
                            f"/api/v1/courses/{course_id}/modules/{module['id']}/items?per_page=100",
                        )
                    except Exception:
                        module["items"] = []
                        missing_modules.append({"courseId": course_id, "moduleId": str(module["id"])})
        except Exception:
            unavailable["materials"].append(course_id)
            modules = []
        for module in modules if isinstance(modules, list) else []:
            for item in module.get("items", []):
                if not isinstance(item, dict) or not item.get("title") or item.get("type") == "SubHeader":
                    continue
                display_type, icon = type_map.get(
                    item.get("type"), (clean_text(item.get("type"), 30).upper(), "book")
                )
                materials.append(
                    {
                        "id": f"canvas-bridge-material-{course_id}-{item.get('id')}",
                        "courseId": course_id,
                        "moduleId": str(module["id"]),
                        "course": course["name"],
                        "title": clean_text(item.get("title"), 240),
                        "type": display_type,
                        "icon": icon,
                        "color": colors[len(materials) % len(colors)],
                        "meta": f"{clean_text(module.get('name'), 100)} · Canvas",
                        "updated": "来自浏览器会话",
                        "source": item.get("html_url")
                        or f"{base_url}/courses/{course_id}/modules/items/{item.get('id')}",
                        "live": True,
                    }
                )

    fetched_at = datetime.now(timezone.utc).isoformat()
    marker = {
        "account": account,
        "baseUrl": base_url,
        "connectedAt": marker_account_connected_at(),
        "lastSync": fetched_at,
    }
    MARKER_FILE.write_text(json.dumps(marker, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        MARKER_FILE.chmod(0o600)
    except OSError:
        pass
    return {
        "fetchedAt": fetched_at,
        "account": account,
        "courses": courses,
        "assignments": assignments,
        "materials": materials,
        "unavailable": {**unavailable, "modules": missing_modules},
        "counts": {
            "courses": len(courses),
            "assignments": len(assignments),
            "materials": len(materials),
        },
        "sourceMode": "browser-session",
    }


def marker_account_connected_at() -> str:
    try:
        existing = json.loads(MARKER_FILE.read_text(encoding="utf-8"))
        return existing.get("connectedAt") or datetime.now(timezone.utc).isoformat()
    except Exception:
        return datetime.now(timezone.utc).isoformat()


def run_browser_sync(base_url: str, *, interactive: bool) -> None:
    from playwright.sync_api import sync_playwright

    if not interactive and not PROFILE_DIR.exists():
        raise CanvasError("LOGIN_REQUIRED", "需要先打开一次 PolyU 控制台 的 Canvas 登录窗口。")
    with sync_playwright() as playwright:
        context = launch_context(playwright, base_url, headless=not interactive)
        try:
            page = open_dashboard(context, base_url)
            page, account = wait_for_account(page, base_url, interactive=interactive, timeout_seconds=180 if interactive else 15)
            data = extract_data(
                page,
                base_url,
                {"id": str(account["id"]), "name": clean_text(account.get("name"), 160)},
            )
        finally:
            context.close()
        emit(data)


def run_logout() -> None:
    shutil.rmtree(PROFILE_DIR, ignore_errors=True)
    try:
        MARKER_FILE.unlink()
    except FileNotFoundError:
        pass
    emit({"ok": True})


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["login", "sync", "logout"])
    parser.add_argument("--base-url", default=os.environ.get("CANVAS_BASE_URL") or DEFAULT_BASE_URL)
    args = parser.parse_args()
    base_url = args.base_url.rstrip("/")
    try:
        if args.command == "login":
            run_browser_sync(base_url, interactive=True)
        elif args.command == "sync":
            run_browser_sync(base_url, interactive=False)
        else:
            run_logout()
    except CanvasError as error:
        emit({"code": error.code, "message": str(error)}, 3)
    except Exception as error:
        emit(
            {
                "code": "BRIDGE_ERROR",
                "message": clean_text(str(error), 500) or "本机 Canvas 桥接失败。",
            },
            2,
        )


if __name__ == "__main__":
    main()
