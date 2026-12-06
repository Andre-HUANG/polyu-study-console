#!/usr/bin/env python3
"""Pure-Python SAML / ADFS authenticator and Canvas material fetcher for PolyFlow.

Reads JSON configuration and decrypted credentials from stdin (never argv) so
secrets never appear in process listings. Caches session cookies in a 0600 JSON
jar and transparently re-authenticates whenever the school session expires.
"""

from __future__ import annotations

import html as html_mod
import http.cookiejar
import json
import os
import re
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

MAX_DEFAULT_BYTES = 35 * 1024 * 1024
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 PolyFlow/1.0"


class SchoolLoginError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _allowed_scheme(url: str) -> bool:
    u = urllib.parse.urlsplit(url)
    if u.username or u.password:
        return False
    if u.scheme == "https" and bool(u.hostname):
        return True
    if os.environ.get("POLYFLOW_ALLOW_LOOPBACK_IDP") == "1" and u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost"):
        return True
    return False


def _origin_of(url: str) -> str:
    u = urllib.parse.urlsplit(url)
    port = f":{u.port}" if u.port and not ((u.scheme == "https" and u.port == 443) or (u.scheme == "http" and u.port == 80)) else ""
    return f"{u.scheme}://{u.hostname}{port}"


def _is_login_url(url: str, canvas_origin: str) -> bool:
    if not url:
        return True
    u = urllib.parse.urlsplit(url)
    origin = _origin_of(url)
    if origin == canvas_origin:
        return bool(re.match(r"^/(login|saml2|adfs|idp|cas)(/|$)", u.path, re.I))
    host = (u.hostname or "").lower()
    return bool(re.search(r"login\.microsoftonline\.com|login\.windows\.net|duosecurity\.com|shibboleth|adfs|idp\.|connect\.polyu\.edu\.hk|/idp/|/adfs/|/cas/", host + u.path, re.I))


def _load_cookies(cj: http.cookiejar.CookieJar, jar_path: str) -> None:
    if not jar_path or not os.path.isfile(jar_path):
        return
    try:
        with open(jar_path, "r", encoding="utf-8") as fh:
            items = json.load(fh)
        now = time.time()
        for item in items if isinstance(items, list) else []:
            expires = item.get("expires")
            if expires is not None and expires <= now:
                continue
            cookie = http.cookiejar.Cookie(
                version=0,
                name=str(item["name"]),
                value=str(item["value"]),
                port=None,
                port_specified=False,
                domain=str(item["domain"]),
                domain_specified=bool(item.get("domain_specified", True)),
                domain_initial_dot=str(item["domain"]).startswith("."),
                path=str(item.get("path") or "/"),
                path_specified=True,
                secure=bool(item.get("secure", True)),
                expires=int(expires) if expires is not None else None,
                discard=expires is None,
                comment=None,
                comment_url=None,
                rest={},
                rfc2109=False,
            )
            cj.set_cookie(cookie)
    except Exception:
        pass


def _save_cookies(cj: http.cookiejar.CookieJar, jar_path: str) -> None:
    if not jar_path:
        return
    parent = os.path.dirname(jar_path)
    if parent:
        os.makedirs(parent, mode=0o700, exist_ok=True)
    serialized = []
    for c in cj:
        serialized.append({
            "name": c.name,
            "value": c.value,
            "domain": c.domain,
            "domain_specified": c.domain_specified,
            "path": c.path,
            "secure": c.secure,
            "expires": c.expires,
        })
    fd, tmp_path = tempfile.mkstemp(prefix=".cookies-", dir=parent or ".")
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(serialized, fh)
        os.replace(tmp_path, jar_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        if not _allowed_scheme(resolved):
            raise SchoolLoginError("UNSAFE_REDIRECT", "学校认证跳转地址不安全。")
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def _build_opener(cj: http.cookiejar.CookieJar) -> urllib.request.OpenerDirector:
    ctx = ssl.create_default_context()
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=ctx),
        _SafeRedirectHandler(),
        urllib.request.HTTPCookieProcessor(cj),
    )
    opener.addheaders = [
        ("User-Agent", USER_AGENT),
        ("Accept", "text/html,application/xhtml+xml,application/json,*/*;q=0.9"),
        ("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8"),
    ]
    return opener


def _extract_inputs(form_inner_html: str) -> list[tuple[str, str, str]]:
    """Return list of (name, type_lower, value) for <input> elements inside a form."""
    fields: list[tuple[str, str, str]] = []
    for inp in re.finditer(r"<input\b[^>]*>", form_inner_html, re.I | re.S):
        tag = inp.group(0)
        nm_m = re.search(r"""\bname\s*=\s*(?:["']([^"']+)["']|([^\s>]+))""", tag, re.I)
        if not nm_m:
            continue
        name = html_mod.unescape(nm_m.group(1) or nm_m.group(2) or "")
        tp_m = re.search(r"""\btype\s*=\s*(?:["']([^"']+)["']|([^\s>]+))""", tag, re.I)
        inp_type = (tp_m.group(1) or tp_m.group(2) or "text").lower() if tp_m else "text"
        vl_m = re.search(r"""\bvalue\s*=\s*(?:["']([^"']*)["']|([^\s>]+))""", tag, re.I)
        val = html_mod.unescape((vl_m.group(1) if vl_m.group(1) is not None else vl_m.group(2)) or "") if vl_m else ""
        fields.append((name, inp_type, val))
    return fields


def _find_login_form(page_html: str, base_url: str):
    # Prefer ADFS #loginForm, otherwise the first form containing a password input.
    forms = list(re.finditer(r"<form\b([^>]*)>(.*?)</form>", page_html, re.I | re.S))
    chosen = None
    for m in forms:
        attrs, inner = m.group(1), m.group(2)
        if re.search(r"""\bid\s*=\s*["']loginForm["']""", attrs, re.I):
            chosen = (attrs, inner)
            break
        if re.search(r"""\btype\s*=\s*["']password["']""", inner, re.I):
            chosen = (attrs, inner)
            break
    if not chosen:
        return None
    attrs, inner = chosen
    act_m = re.search(r"""\baction\s*=\s*["']([^"']*)["']""", attrs, re.I)
    action_url = urllib.parse.urljoin(base_url, html_mod.unescape(act_m.group(1))) if act_m and act_m.group(1) else base_url
    return action_url, _extract_inputs(inner)


def _find_saml_post_form(page_html: str, base_url: str):
    for m in re.finditer(r"<form\b([^>]*)>(.*?)</form>", page_html, re.I | re.S):
        attrs, inner = m.group(1), m.group(2)
        inputs = _extract_inputs(inner)
        names = {n for n, _, _ in inputs}
        if names & {"SAMLResponse", "wresult", "SAMLRequest"}:
            act_m = re.search(r"""\baction\s*=\s*["']([^"']+)["']""", attrs, re.I)
            if not act_m:
                continue
            action_url = urllib.parse.urljoin(base_url, html_mod.unescape(act_m.group(1)))
            payload = {n: v for n, t, v in inputs if t != "submit" or n}
            return action_url, payload
    return None


def _api_get_json(opener: urllib.request.OpenerDirector, url: str, timeout: int = 15):
    if not _allowed_scheme(url):
        return None, 0
    req = urllib.request.Request(url, headers={"Accept": "application/json", "X-Requested-With": "XMLHttpRequest"})
    try:
        with opener.open(req, timeout=timeout) as resp:
            final_url = resp.geturl()
            raw = resp.read(4 * 1024 * 1024).decode("utf-8", errors="replace").lstrip()
            if raw.startswith("while(1);"):
                raw = raw[9:]
            return json.loads(raw), resp.status if hasattr(resp, "status") else 200, final_url
    except urllib.error.HTTPError as e:
        return None, e.code, e.geturl()
    except Exception:
        return None, 0, ""


def perform_saml_login(opener: urllib.request.OpenerDirector, canvas_origin: str, username: str, password: str) -> dict:
    if not username or not password:
        raise SchoolLoginError("SCHOOL_LOGIN_UNCONFIGURED", "尚未配置学校账号与密码，请先在设置或弹窗中填写。")

    entry_url = f"{canvas_origin}/login/saml"
    try:
        resp = opener.open(entry_url, timeout=20)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            resp = opener.open(f"{canvas_origin}/login", timeout=20)
        else:
            raise SchoolLoginError("SCHOOL_IDP_UNREACHABLE", f"无法连接学校统一身份认证页面（HTTP {e.code}）。")
    except Exception:
        raise SchoolLoginError("SCHOOL_IDP_UNREACHABLE", "无法连接学校统一身份认证服务器，请稍后重试。")

    current_url = resp.geturl()
    page_html = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")

    if not _is_login_url(current_url, canvas_origin):
        return {"alreadySignedIn": True}

    login_form = _find_login_form(page_html, current_url)
    if not login_form:
        # Maybe SSO already returned a SAML auto-post form
        saml_form = _find_saml_post_form(page_html, current_url)
        if not saml_form:
            raise SchoolLoginError("SCHOOL_LOGIN_FORM_UNRECOGNIZED", "未能识别学校统一身份认证表单。")
        post_html = page_html
        post_url = current_url
    else:
        action_url, fields = login_form
        if not _allowed_scheme(action_url):
            raise SchoolLoginError("UNSAFE_REDIRECT", "学校认证表单提交地址不安全。")

        # Detect ADFS onload.js automatic domain prefix (e.g., 'hh\\' + userName.value)
        prefix_m = re.search(r"""['"]([A-Za-z0-9_.-]+\\+)['"]\s*\+\s*userName\.value""", page_html)
        domain_prefix = prefix_m.group(1).replace("\\\\", "\\") if prefix_m else ""
        effective_user = username.strip()
        if domain_prefix and "@" not in effective_user and "\\" not in effective_user:
            effective_user = domain_prefix + effective_user

        form_data: dict[str, str] = {}
        user_key = None
        pass_key = None
        has_kmsi = False

        for name, inp_type, val in fields:
            low = name.lower()
            if inp_type == "password" or low in ("password", "j_password", "passwd"):
                pass_key = name
            elif user_key is None and inp_type in ("text", "email") and any(k in low for k in ("user", "login", "netid", "uid", "account", "email")):
                user_key = name
            elif low == "kmsi":
                has_kmsi = True
            elif inp_type == "hidden":
                # Keep the first non-empty hidden value (e.g., AuthMethod=FormsAuthentication)
                if name not in form_data or (not form_data[name] and val):
                    form_data[name] = val

        user_key = user_key or "UserName"
        pass_key = pass_key or "Password"
        form_data[user_key] = effective_user
        form_data[pass_key] = password
        if has_kmsi:
            form_data["Kmsi"] = "true"

        encoded = urllib.parse.urlencode(form_data).encode("utf-8")
        req = urllib.request.Request(
            action_url,
            data=encoded,
            headers={
                "Content-Type": "application/x-www-form-urlencoded",
                "Referer": current_url,
            },
        )
        try:
            resp2 = opener.open(req, timeout=22)
            post_url = resp2.geturl()
            post_html = resp2.read(3 * 1024 * 1024).decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403):
                raise SchoolLoginError("INVALID_SCHOOL_CREDENTIALS", "学校账号或密码不正确，请核对后重新保存。")
            raise SchoolLoginError("SCHOOL_IDP_ERROR", f"学校统一身份认证返回错误（HTTP {e.code}）。")

    # Follow up to 3 SAML / WS-Fed auto-submit POST forms
    for _ in range(3):
        saml_step = _find_saml_post_form(post_html, post_url)
        if not saml_step:
            break
        saml_action, saml_payload = saml_step
        if not _allowed_scheme(saml_action):
            raise SchoolLoginError("UNSAFE_REDIRECT", "SAML 回调地址不安全。")
        sreq = urllib.request.Request(
            saml_action,
            data=urllib.parse.urlencode(saml_payload).encode("utf-8"),
            headers={"Content-Type": "application/x-www-form-urlencoded", "Referer": post_url},
        )
        try:
            sresp = opener.open(sreq, timeout=22)
            post_url = sresp.geturl()
            post_html = sresp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            raise SchoolLoginError("SAML_CALLBACK_FAILED", f"Canvas 登录回调失败（HTTP {e.code}）。")

    if _is_login_url(post_url, canvas_origin):
        err_m = re.search(r"""id=["'](?:errorText|loginError|error)["'][^>]*>\s*([^<]+?)\s*<""", post_html, re.I)
        if err_m and err_m.group(1).strip():
            raise SchoolLoginError("INVALID_SCHOOL_CREDENTIALS", "学校账号或密码不正确，请核对 NetID 与密码。")
        if re.search(r"duosecurity|two-factor|multi-factor|mfa|verification code|approve sign in", post_html, re.I):
            raise SchoolLoginError("SCHOOL_MFA_REQUIRED", "学校此次登录要求双重验证（MFA），请在服务器 Chrome 完成一次验证。")
        raise SchoolLoginError("INVALID_SCHOOL_CREDENTIALS", "未能完成学校统一身份认证，请检查账号与密码是否正确。")

    return {"alreadySignedIn": False}


def verify_session(opener: urllib.request.OpenerDirector, canvas_origin: str) -> dict:
    user_info, status, final_url = _api_get_json(opener, f"{canvas_origin}/api/v1/users/self")
    if status != 200 or not isinstance(user_info, dict) or _is_login_url(final_url, canvas_origin):
        courses, c_status, c_url = _api_get_json(opener, f"{canvas_origin}/api/v1/courses?enrollment_state=active&per_page=10")
        if c_status != 200 or not isinstance(courses, list) or _is_login_url(c_url, canvas_origin):
            return {"valid": False}
        return {"valid": True, "accountName": "", "courseCount": len(courses)}
    courses, c_status, _ = _api_get_json(opener, f"{canvas_origin}/api/v1/courses?enrollment_state=active&per_page=50")
    return {
        "valid": True,
        "accountName": str(user_info.get("name") or user_info.get("short_name") or "").strip(),
        "courseCount": len(courses) if c_status == 200 and isinstance(courses, list) else 0,
    }


def _parse_content_disposition(header_val: str) -> str:
    if not header_val:
        return ""
    m_utf8 = re.search(r"filename\*=UTF-8''([^;\r\n]+)", header_val, re.I)
    if m_utf8:
        try:
            return urllib.parse.unquote(m_utf8.group(1)).strip()
        except Exception:
            pass
    m_plain = re.search(r'filename="?([^";\r\n]+)"?', header_val, re.I)
    if m_plain:
        return m_plain.group(1).strip()
    return ""


def _download_binary(opener: urllib.request.OpenerDirector, download_url: str, canvas_origin: str, out_path: str, max_bytes: int) -> dict:
    if not _allowed_scheme(download_url):
        raise SchoolLoginError("MATERIAL_DOWNLOAD_FAILED", "文件下载地址无效。")
    try:
        resp = opener.open(download_url, timeout=35)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise SchoolLoginError("MATERIAL_NOT_ACCESSIBLE", "Canvas 暂时未开放这份资料的访问权限，或需要先完成前置模块。")
        raise SchoolLoginError("MATERIAL_DOWNLOAD_FAILED", f"无法从 Canvas 下载该文件（HTTP {e.code}）。")
    except Exception:
        raise SchoolLoginError("MATERIAL_DOWNLOAD_FAILED", "下载课件文件超时或网络中断，请重试。")

    final_url = resp.geturl()
    if _is_login_url(final_url, canvas_origin):
        raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")

    declared_len = int(resp.headers.get("Content-Length") or 0)
    if declared_len > max_bytes:
        resp.close()
        return {"kind": "too_large", "size": declared_len}

    content_type = (resp.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip().lower()
    disp_name = _parse_content_disposition(resp.headers.get("Content-Disposition") or "")

    parent = os.path.dirname(out_path)
    if parent:
        os.makedirs(parent, mode=0o700, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mat-", dir=parent or ".")
    total = 0
    head_bytes = b""
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "wb") as fh:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                if len(head_bytes) < 2048:
                    head_bytes += chunk[: 2048 - len(head_bytes)]
                total += len(chunk)
                if total > max_bytes:
                    resp.close()
                    return {"kind": "too_large", "size": total}
                fh.write(chunk)
        if content_type == "text/html" and b"<form" in head_bytes.lower() and re.search(rb"login|saml|password", head_bytes, re.I):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
        os.replace(tmp_path, out_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    return {
        "kind": "file",
        "filename": disp_name,
        "mime": content_type,
        "size": total,
    }


def _resolve_and_fetch_once(opener: urllib.request.OpenerDirector, canvas_origin: str, source_url: str, out_path: str, max_bytes: int) -> dict:
    parsed = urllib.parse.urlsplit(source_url)
    if _origin_of(source_url) != canvas_origin:
        raise SchoolLoginError("MATERIAL_UNSUPPORTED_ROUTE", "该资料链接不属于当前学校 Canvas。")

    m = re.match(
        r"^/courses/([1-9]\d{0,19})/(?:modules/items/([1-9]\d{0,19})|files/([1-9]\d{0,19})(?:/download)?|pages/([^/?#]+)|external_tools/([1-9]\d{0,19}))/?$",
        parsed.path,
    )
    if not m:
        raise SchoolLoginError("MATERIAL_UNSUPPORTED_ROUTE", "该资料链接格式暂不支持直接抓取。")

    course_id, item_id, file_id, raw_slug, tool_id = m.groups()
    page_slug = urllib.parse.unquote(raw_slug) if raw_slug else ""
    fallback_title = ""
    fallback_dl_url = ""

    if tool_id:
        return {"kind": "external", "externalUrl": source_url, "title": ""}

    if item_id:
        item_json, status, api_final = _api_get_json(opener, f"{canvas_origin}/api/v1/courses/{course_id}/module_items/{item_id}")
        if status == 401 or _is_login_url(api_final, canvas_origin):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
        if status == 200 and isinstance(item_json, dict):
            fallback_title = str(item_json.get("title") or "")
            itype = item_json.get("type")
            if itype == "File" and item_json.get("content_id"):
                file_id = str(item_json["content_id"])
            elif itype == "Page" and item_json.get("page_url"):
                page_slug = str(item_json["page_url"])
            elif itype in ("ExternalUrl", "ExternalTool"):
                return {
                    "kind": "external",
                    "title": fallback_title,
                    "externalUrl": str(item_json.get("external_url") or item_json.get("html_url") or source_url),
                }

        # Fallback when Modules REST API is disabled for students: open the HTML module item URL
        if not file_id and not page_slug:
            try:
                resp = opener.open(source_url, timeout=20)
                final_u = resp.geturl()
            except urllib.error.HTTPError as e:
                if e.code == 401:
                    raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
                if e.code == 403:
                    raise SchoolLoginError("MATERIAL_NOT_ACCESSIBLE", "Canvas 暂时未开放这份资料的访问权限。")
                raise SchoolLoginError("MATERIAL_DOWNLOAD_FAILED", f"读取课程模块条目失败（HTTP {e.code}）。")

            if _is_login_url(final_u, canvas_origin):
                raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
            if _origin_of(final_u) != canvas_origin:
                return {"kind": "external", "externalUrl": final_u, "title": fallback_title}

            ct = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if ct and ct != "text/html":
                # Direct binary stream response
                resp.close()
                dl = _download_binary(opener, final_u, canvas_origin, out_path, max_bytes)
                if dl["kind"] == "too_large":
                    return {"kind": "too_large", "filename": fallback_title, "size": dl["size"], "externalUrl": source_url}
                return {
                    "kind": "file",
                    "filename": dl["filename"] or fallback_title or "material",
                    "mime": dl["mime"],
                    "size": dl["size"],
                }

            html_body = resp.read(3 * 1024 * 1024).decode("utf-8", errors="replace")
            final_path = urllib.parse.urlsplit(final_u).path
            fm = re.match(r"^/courses/\d+/files/([1-9]\d{0,19})\b", final_path)
            pm = re.match(r"^/courses/\d+/pages/([^/?#]+)", final_path)
            if fm:
                file_id = fm.group(1)
            elif pm:
                page_slug = urllib.parse.unquote(pm.group(1))

            dl_m = re.search(r"""href=["']([^"']*/files/([1-9]\d{0,19})/download[^"']*)["']""", html_body, re.I)
            if dl_m:
                if not file_id:
                    file_id = dl_m.group(2)
                fallback_dl_url = urllib.parse.urljoin(final_u, html_mod.unescape(dl_m.group(1)))
                if "download_frd=" not in fallback_dl_url:
                    fallback_dl_url += ("&" if "?" in fallback_dl_url else "?") + "download_frd=1"

            if not file_id and not page_slug:
                wiki_m = re.search(r"""<div[^>]*class=["'][^"']*user_content[^"']*["'][^>]*>(.*?)</div>\s*</div>""", html_body, re.I | re.S)
                if wiki_m and wiki_m.group(1).strip():
                    return {"kind": "html", "title": fallback_title, "html": wiki_m.group(1)[: 3 * 1024 * 1024]}
                ext_m = re.search(r"""(?:<iframe[^>]+id=["']tool_content["'][^>]+src=["'](https://[^"']+)["']|<a[^>]+class=["'][^"']*external[^"']*["'][^>]+href=["'](https://[^"']+)["'])""", html_body, re.I)
                if ext_m:
                    return {"kind": "external", "title": fallback_title, "externalUrl": html_mod.unescape(ext_m.group(1) or ext_m.group(2))}
                raise SchoolLoginError("MATERIAL_NOT_ACCESSIBLE", "无法在当前页面定位可下载的课件文件。")

    if page_slug:
        enc_slug = urllib.parse.quote(page_slug, safe="")
        page_json, status, api_final = _api_get_json(opener, f"{canvas_origin}/api/v1/courses/{course_id}/pages/{enc_slug}")
        if status == 401 or _is_login_url(api_final, canvas_origin):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
        if status == 200 and isinstance(page_json, dict) and isinstance(page_json.get("body"), str):
            return {
                "kind": "html",
                "title": str(page_json.get("title") or fallback_title),
                "html": page_json["body"][: 3 * 1024 * 1024],
            }
        # HTML fallback for page
        resp = opener.open(f"{canvas_origin}/courses/{course_id}/pages/{enc_slug}", timeout=20)
        if _is_login_url(resp.geturl(), canvas_origin):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
        p_html = resp.read(3 * 1024 * 1024).decode("utf-8", errors="replace")
        return {"kind": "html", "title": fallback_title or page_slug, "html": p_html}

    # Resolve file metadata and download
    file_meta = None
    for api_path in (f"/api/v1/courses/{course_id}/files/{file_id}", f"/api/v1/files/{file_id}"):
        info, status, api_final = _api_get_json(opener, f"{canvas_origin}{api_path}")
        if status == 401 or _is_login_url(api_final, canvas_origin):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
        if status == 200 and isinstance(info, dict) and info.get("url"):
            file_meta = info
            break

    filename = str((file_meta or {}).get("display_name") or (file_meta or {}).get("filename") or fallback_title or f"file-{file_id}")
    mime = str((file_meta or {}).get("content-type") or "application/octet-stream")
    declared_size = int((file_meta or {}).get("size") or 0)
    if declared_size > max_bytes:
        return {"kind": "too_large", "filename": filename, "size": declared_size, "externalUrl": source_url}

    download_url = (
        urllib.parse.urljoin(canvas_origin, str(file_meta["url"]))
        if file_meta and file_meta.get("url")
        else (fallback_dl_url or f"{canvas_origin}/courses/{course_id}/files/{file_id}/download?download_frd=1")
    )
    dl = _download_binary(opener, download_url, canvas_origin, out_path, max_bytes)
    if dl["kind"] == "too_large":
        return {"kind": "too_large", "filename": filename, "size": dl["size"], "externalUrl": source_url}
    return {
        "kind": "file",
        "filename": dl["filename"] or filename,
        "mime": dl["mime"] if dl["mime"] != "application/octet-stream" else mime,
        "size": dl["size"],
    }


def _fetch_grades_once(opener: urllib.request.OpenerDirector, canvas_origin: str) -> dict:
    courses, status, final_url = _api_get_json(
        opener,
        f"{canvas_origin}/api/v1/courses?enrollment_state=active&include[]=total_scores&per_page=50",
        timeout=20,
    )
    if status == 401 or _is_login_url(final_url, canvas_origin):
        raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
    if status != 200 or not isinstance(courses, list):
        raise SchoolLoginError("GRADES_FETCH_FAILED", "暂时无法从 Canvas 读取课程成绩列表。")

    out_courses = []
    graded_items_total = 0

    for c in courses:
        if not isinstance(c, dict) or not c.get("id") or not c.get("name"):
            continue
        cid = str(c["id"])
        cname = str(c.get("name") or "").strip()
        ccode = str(c.get("course_code") or "").strip()
        apply_weights = bool(c.get("apply_assignment_group_weights"))
        enr_list = c.get("enrollments")
        enr = enr_list[0] if isinstance(enr_list, list) and enr_list and isinstance(enr_list[0], dict) else {}
        cur_score = enr.get("computed_current_score")
        canvas_score = round(float(cur_score), 2) if isinstance(cur_score, (int, float)) and not isinstance(cur_score, bool) else None

        groups, g_status, g_final = _api_get_json(
            opener,
            f"{canvas_origin}/api/v1/courses/{cid}/assignment_groups?include[]=assignments&include[]=submission&per_page=100",
            timeout=20,
        )
        if g_status == 401 or _is_login_url(g_final, canvas_origin):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")

        parsed_groups = []
        flat_items = []
        if g_status == 200 and isinstance(groups, list):
            for g in groups:
                if not isinstance(g, dict):
                    continue
                gw = float(g.get("group_weight") or 0.0)
                g_items = []
                for a in g.get("assignments") or []:
                    if not isinstance(a, dict) or not a.get("id") or not a.get("name"):
                        continue
                    if a.get("published") is False or a.get("omit_from_final_grade") is True:
                        continue
                    aname = str(a["name"]).strip()
                    pts = float(a.get("points_possible") or 0.0)
                    if pts <= 1.0 and re.search(r"class[-_\s]*attendance", aname, re.I):
                        continue
                    sub = a.get("submission") if isinstance(a.get("submission"), dict) else {}
                    raw_score = sub.get("score")
                    score = round(float(raw_score), 3) if isinstance(raw_score, (int, float)) and not isinstance(raw_score, bool) else None
                    wf = str(sub.get("workflow_state") or "unsubmitted").lower()
                    if score is not None:
                        st = "graded"
                        graded_items_total += 1
                    elif wf in ("submitted", "pending_review"):
                        st = "submitted"
                    elif wf == "graded":
                        st = "graded"
                    else:
                        st = "unsubmitted"
                    entry = {
                        "id": f"ca-{a['id']}",
                        "title": aname[:200],
                        "pts": max(0.0, pts),
                        "maxScore": round(pts, 2) if pts > 0 else 100,
                        "score": score,
                        "status": st,
                        "weight": 0.0,
                    }
                    g_items.append(entry)
                    flat_items.append(entry)
                if g_items:
                    parsed_groups.append((gw, g_items))

        total_group_weight = sum(max(0.0, gw) for gw, _ in parsed_groups)
        if apply_weights and total_group_weight > 0:
            for gw, g_items in parsed_groups:
                if gw <= 0:
                    continue
                g_pts = sum(it["pts"] for it in g_items)
                if g_pts > 0:
                    running = 0.0
                    pos = [it for it in g_items if it["pts"] > 0]
                    for idx_p, it in enumerate(pos):
                        if idx_p == len(pos) - 1:
                            it["weight"] = round(max(0.0, gw - running), 1)
                        else:
                            w = round((it["pts"] / g_pts) * gw, 1)
                            it["weight"] = w
                            running += w
                else:
                    share = round(gw / len(g_items), 1)
                    for idx_p, it in enumerate(g_items):
                        it["weight"] = round(max(0.0, gw - share * (len(g_items) - 1)), 1) if idx_p == len(g_items) - 1 else share
        elif flat_items:
            flat_items = flat_items[:60]
            pos = [it for it in flat_items if it["pts"] > 0]
            total_pts = sum(it["pts"] for it in pos)
            if total_pts > 0:
                running = 0.0
                for idx_p, it in enumerate(pos):
                    if idx_p == len(pos) - 1:
                        it["weight"] = round(max(0.0, 100.0 - running), 1)
                    else:
                        w = round((it["pts"] / total_pts) * 100.0, 1)
                        it["weight"] = w
                        running += w
            else:
                share = round(100.0 / len(flat_items), 1)
                for idx_p, it in enumerate(flat_items):
                    it["weight"] = round(max(0.0, 100.0 - share * (len(flat_items) - 1)), 1) if idx_p == len(flat_items) - 1 else share

        clean_items = [
            {
                "id": it["id"],
                "title": it["title"],
                "weight": it["weight"],
                "score": it["score"],
                "maxScore": it["maxScore"],
                "status": it["status"],
            }
            for it in flat_items[:60]
        ]

        out_courses.append({
            "courseKey": cid,
            "name": cname[:200],
            "code": ccode[:60],
            "canvasCurrentScore": canvas_score,
            "items": clean_items,
        })

    return {
        "courses": out_courses,
        "gradedItemsCount": graded_items_total,
    }


def _strip_html_summary(raw_html: str, limit: int = 280) -> str:
    if not raw_html or not isinstance(raw_html, str):
        return ""
    cleaned = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", " ", raw_html, flags=re.I | re.S)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = html_mod.unescape(cleaned)
    return " ".join(cleaned.split())[:limit]


def _classify_material_type(title: str, item_type: str = "", path: str = "") -> str:
    low = title.lower()
    if low.endswith(".pdf"):
        return "PDF"
    if re.search(r"\.(pptx?|key)$", low):
        return "SLIDES"
    if re.search(r"\.(zip|rar|7z|tar|gz)$", low):
        return "ZIP"
    if re.search(r"\.(mp4|mov|mkv)$|recording|panopto|video", low):
        return "VIDEO"
    it = (item_type or "").lower()
    if it == "page" or "/pages/" in path:
        return "PAGE"
    if it == "externaltool" or "/external_tools/" in path:
        return "TOOL"
    if it == "externalurl":
        return "LINK"
    return "FILE"


def _normalize_iso_due(raw_val) -> str:
    if not raw_val or not isinstance(raw_val, str):
        return ""
    s = raw_val.strip()
    if not re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d", s):
        return ""
    return s


def _sync_workspace_once(opener: urllib.request.OpenerDirector, canvas_origin: str) -> dict:
    user_info, u_st, u_url = _api_get_json(opener, f"{canvas_origin}/api/v1/users/self", timeout=15)
    if u_st == 401 or _is_login_url(u_url, canvas_origin):
        raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
    user_id = str((user_info or {}).get("id") or "")

    courses_raw, status, final_url = _api_get_json(
        opener,
        f"{canvas_origin}/api/v1/courses?enrollment_state=active&per_page=40",
        timeout=20,
    )
    if status == 401 or _is_login_url(final_url, canvas_origin):
        raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
    if status != 200 or not isinstance(courses_raw, list):
        raise SchoolLoginError("CANVAS_SYNC_FAILED", "暂时无法从 Canvas 读取课程列表。")

    import datetime as dt_mod
    import hashlib

    courses_out = []
    assignments_out = []
    materials_out = {}
    unavailable_mat_ids = []

    for c in courses_raw[:40]:
        if not isinstance(c, dict) or not c.get("id") or not c.get("name"):
            continue
        cid = str(c["id"])
        cname = " ".join(str(c["name"]).split())[:160]
        raw_code = str(c.get("course_code") or "")
        code_m = re.search(r"\b[A-Z]{2,6}\s?\d{3,5}[A-Z]?\b", f"{raw_code} {cname}", re.ASCII)
        code = code_m.group(0) if code_m else raw_code[:32]
        courses_out.append({"id": cid, "name": cname, "code": code})

        # 1. Fetch assignments + submission states
        assigns, a_st, a_url = _api_get_json(
            opener,
            f"{canvas_origin}/api/v1/courses/{cid}/assignments?include[]=submission&per_page=100",
            timeout=20,
        )
        if a_st == 401 or _is_login_url(a_url, canvas_origin):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")
        if a_st == 200 and isinstance(assigns, list):
            for a in assigns:
                if not isinstance(a, dict) or not a.get("id") or not a.get("name"):
                    continue
                if a.get("published") is False:
                    continue
                aid = str(a["id"])
                atitle = " ".join(str(a["name"]).split())[:240]
                sub = a.get("submission") if isinstance(a.get("submission"), dict) else {}
                wf = str(sub.get("workflow_state") or "").lower()
                missing = bool(sub.get("missing"))
                has_score = sub.get("score") is not None and not isinstance(sub.get("score"), bool)
                if has_score or wf == "graded":
                    sub_state = "graded"
                elif wf in ("submitted", "pending_review") or sub.get("submitted_at"):
                    sub_state = "submitted"
                elif missing:
                    sub_state = "missing"
                else:
                    sub_state = "unsubmitted"

                is_quiz = bool(a.get("quiz_id") or "online_quiz" in (a.get("submission_types") or []))
                is_disc = "discussion_topic" in (a.get("submission_types") or [])
                category = "quiz" if is_quiz else ("discussion" if is_disc else "assignment")
                html_url = str(a.get("html_url") or f"{canvas_origin}/courses/{cid}/assignments/{aid}")
                if not html_url.startswith(canvas_origin):
                    html_url = f"{canvas_origin}/courses/{cid}/assignments/{aid}"

                pts = a.get("points_possible")
                pts_label = f"{pts:g} 分" if isinstance(pts, (int, float)) and pts > 0 else ""
                desc = _strip_html_summary(a.get("description") or "")

                row = {
                    "id": f"canvas-{cid}-{aid}",
                    "courseId": cid,
                    "assignmentId": aid,
                    "course": cname,
                    "code": code,
                    "title": atitle,
                    "category": category,
                    "live": True,
                    "source": html_url,
                    "due": _normalize_iso_due(a.get("due_at")),
                    "submissionState": sub_state,
                    "isSubmitted": sub_state in ("graded", "submitted"),
                    "submission": "在线提交" if a.get("submission_types") else "请在 Canvas 查看",
                    "format": "Canvas 作业",
                }
                if pts_label:
                    row["points"] = pts_label
                if desc:
                    row["summary"] = desc
                if sub.get("submitted_at"):
                    row["submittedAt"] = _normalize_iso_due(sub.get("submitted_at"))
                assignments_out.append(row)

        # 2. Fetch course materials (Modules REST API -> HTML Modules fallback -> Files REST fallback)
        course_mat_count = 0
        mods, m_st, m_url = _api_get_json(
            opener,
            f"{canvas_origin}/api/v1/courses/{cid}/modules?include[]=items&per_page=100",
            timeout=20,
        )
        if m_st == 401 or _is_login_url(m_url, canvas_origin):
            raise SchoolLoginError("SESSION_EXPIRED", "会话已过期")

        if m_st == 200 and isinstance(mods, list) and mods:
            for mod in mods:
                if not isinstance(mod, dict):
                    continue
                mod_name = " ".join(str(mod.get("name") or "课程模块").split())[:120]
                items = mod.get("items")
                expected_count = mod.get("items_count")
                if (
                    not isinstance(items, list)
                    or (isinstance(expected_count, int) and len(items) < expected_count)
                ) and mod.get("id"):
                    full_items, i_st, _ = _api_get_json(
                        opener,
                        f"{canvas_origin}/api/v1/courses/{cid}/modules/{mod['id']}/items?per_page=100",
                        timeout=15,
                    )
                    if i_st == 200 and isinstance(full_items, list):
                        items = full_items
                for it in items if isinstance(items, list) else []:
                    if not isinstance(it, dict) or not it.get("id") or not it.get("title"):
                        continue
                    itype = str(it.get("type") or "")
                    if itype in ("Assignment", "Quiz", "Discussion", "SubHeader"):
                        continue
                    item_id = str(it["id"])
                    mtitle = " ".join(str(it["title"]).split())[:240]
                    source_path = f"/courses/{cid}/modules/items/{item_id}"
                    mkind = _classify_material_type(mtitle, itype, source_path)
                    mid = f"canvas-material-{cid}-{item_id}"
                    materials_out.setdefault(mid, {
                        "id": mid,
                        "courseId": cid,
                        "course": cname,
                        "title": mtitle,
                        "type": mkind,
                        "meta": f"{mod_name} · Canvas",
                        "updated": "Python 直连同步",
                        "source": f"{canvas_origin}{source_path}",
                        "live": True,
                    })
                    course_mat_count += 1

        if course_mat_count == 0:
            # Try HTML modules page (some courses restrict Modules REST API for students)
            try:
                resp = opener.open(f"{canvas_origin}/courses/{cid}/modules", timeout=15)
                if not _is_login_url(resp.geturl(), canvas_origin) and _origin_of(resp.geturl()) == canvas_origin:
                    m_html = resp.read(3 * 1024 * 1024).decode("utf-8", errors="replace")
                    for grp in re.finditer(r"""<div[^>]+class=["'][^"']*context_module\b[^"']*["'][^>]*>(.*?)</div>\s*(?=<div[^>]+class=["'][^"']*context_module|\Z)""", m_html, re.I | re.S):
                        chunk = grp.group(1)
                        hm = re.search(r"""class=["'][^"']*(?:ig-header-title|name)[^"']*["'][^>]*>\s*([^<]+?)\s*<""", chunk, re.I)
                        mod_name = " ".join(html_mod.unescape(hm.group(1) if hm else "课程模块").split())[:120]
                        for lm in re.finditer(r"""<a[^>]+class=["'][^"']*(?:ig-title|item_link)[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>""", chunk, re.I | re.S):
                            href_raw = html_mod.unescape(lm.group(1)).split("?")[0].split("#")[0]
                            title_raw = " ".join(re.sub(r"<[^>]+>", " ", html_mod.unescape(lm.group(2))).split())[:240]
                            pm = re.match(rf"^(?:{re.escape(canvas_origin)})?(/courses/{cid}/(?:modules/items/([1-9]\d{{0,19}})|files/[1-9]\d{{0,19}}|pages/[^/?#]+))/?$", href_raw)
                            if not pm or not title_raw:
                                continue
                            rel_path = pm.group(1).rstrip("/")
                            key = pm.group(2) or hashlib.sha256(rel_path.removeprefix(f"/courses/{cid}/").encode()).hexdigest()
                            mid = f"canvas-material-{cid}-{key}"
                            materials_out.setdefault(mid, {
                                "id": mid,
                                "courseId": cid,
                                "course": cname,
                                "title": title_raw,
                                "type": _classify_material_type(title_raw, "", rel_path),
                                "meta": f"{mod_name} · Canvas",
                                "updated": "Python 直连同步",
                                "source": f"{canvas_origin}{rel_path}",
                                "live": True,
                            })
                            course_mat_count += 1
            except Exception:
                pass

        if course_mat_count == 0:
            files_raw, f_st, _ = _api_get_json(opener, f"{canvas_origin}/api/v1/courses/{cid}/files?per_page=100", timeout=15)
            if f_st == 200 and isinstance(files_raw, list):
                for fobj in files_raw:
                    if not isinstance(fobj, dict) or not fobj.get("id"):
                        continue
                    fid = str(fobj["id"])
                    ftitle = " ".join(str(fobj.get("display_name") or fobj.get("filename") or f"file-{fid}").split())[:240]
                    rel_path = f"/courses/{cid}/files/{fid}"
                    key = hashlib.sha256(f"files/{fid}".encode()).hexdigest()
                    mid = f"canvas-material-{cid}-{key}"
                    materials_out.setdefault(mid, {
                        "id": mid,
                        "courseId": cid,
                        "course": cname,
                        "title": ftitle,
                        "type": _classify_material_type(ftitle, "File", rel_path),
                        "meta": "课程文件 · Canvas",
                        "updated": "Python 直连同步",
                        "source": f"{canvas_origin}{rel_path}",
                        "live": True,
                    })
                    course_mat_count += 1
            elif m_st in (401, 403):
                unavailable_mat_ids.append(cid)

    account_key = hashlib.sha256(f"{canvas_origin}\n{user_id}".encode()).hexdigest() if user_id else ""
    now_iso = dt_mod.datetime.now(dt_mod.timezone.utc).isoformat().replace("+00:00", "Z")
    return {
        "sourceMode": "browser",
        "fetchedAt": now_iso,
        "courses": courses_out,
        "assignments": assignments_out[:3000],
        "materials": list(materials_out.values())[:3000],
        "counts": {
            "courses": len(courses_out),
            "assignments": min(3000, len(assignments_out)),
            "materials": min(3000, len(materials_out)),
        },
        "unavailableCourseIds": [],
        "unavailableMaterialCourseIds": unavailable_mat_ids,
        **({"sourceAccountKey": account_key} if account_key else {}),
    }


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception:
        print(json.dumps({"ok": False, "code": "INVALID_INPUT", "message": "Python 登录模块参数格式错误。"}))
        return 0

    canvas_origin = _origin_of(str(payload.get("canvasOrigin") or ""))
    if not _allowed_scheme(canvas_origin):
        print(json.dumps({"ok": False, "code": "INVALID_CANVAS_ORIGIN", "message": "学校 Canvas 地址无效。"}))
        return 0

    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")
    jar_path = str(payload.get("cookieJarPath") or "")

    cj = http.cookiejar.CookieJar()
    _load_cookies(cj, jar_path)
    opener = _build_opener(cj)

    try:
        if mode == "verify":
            perform_saml_login(opener, canvas_origin, username, password)
            check = verify_session(opener, canvas_origin)
            if not check.get("valid"):
                raise SchoolLoginError("INVALID_SCHOOL_CREDENTIALS", "登录未生效，请检查学校账号与密码。")
            _save_cookies(cj, jar_path)
            print(json.dumps({
                "ok": True,
                "accountName": check.get("accountName") or "",
                "courseCount": check.get("courseCount") or 0,
            }))
            return 0

        if mode == "material":
            source_url = str(payload.get("url") or "")
            out_path = str(payload.get("outPath") or "")
            max_bytes = int(payload.get("maxBytes") or MAX_DEFAULT_BYTES)
            if not source_url or not out_path:
                raise SchoolLoginError("INVALID_INPUT", "缺少资料链接或缓存路径。")
            try:
                result = _resolve_and_fetch_once(opener, canvas_origin, source_url, out_path, max_bytes)
                _save_cookies(cj, jar_path)
                print(json.dumps({"ok": True, **result}))
                return 0
            except SchoolLoginError as first_err:
                if first_err.code != "SESSION_EXPIRED":
                    raise
                # Transparent automatic re-login with stored school credentials!
                perform_saml_login(opener, canvas_origin, username, password)
                _save_cookies(cj, jar_path)
                result = _resolve_and_fetch_once(opener, canvas_origin, source_url, out_path, max_bytes)
                _save_cookies(cj, jar_path)
                print(json.dumps({"ok": True, **result, "reauthenticated": True}))
                return 0

        if mode == "grades":
            try:
                result = _fetch_grades_once(opener, canvas_origin)
                _save_cookies(cj, jar_path)
                print(json.dumps({"ok": True, **result}))
                return 0
            except SchoolLoginError as first_err:
                if first_err.code != "SESSION_EXPIRED":
                    raise
                perform_saml_login(opener, canvas_origin, username, password)
                _save_cookies(cj, jar_path)
                result = _fetch_grades_once(opener, canvas_origin)
                _save_cookies(cj, jar_path)
                print(json.dumps({"ok": True, **result, "reauthenticated": True}))
                return 0

        if mode == "sync":
            try:
                result = _sync_workspace_once(opener, canvas_origin)
                _save_cookies(cj, jar_path)
                print(json.dumps({"ok": True, **result}))
                return 0
            except SchoolLoginError as first_err:
                if first_err.code != "SESSION_EXPIRED":
                    raise
                perform_saml_login(opener, canvas_origin, username, password)
                _save_cookies(cj, jar_path)
                result = _sync_workspace_once(opener, canvas_origin)
                _save_cookies(cj, jar_path)
                print(json.dumps({"ok": True, **result, "reauthenticated": True}))
                return 0

        print(json.dumps({"ok": False, "code": "UNKNOWN_MODE", "message": "不支持的运行模式。"}))
        return 0
    except SchoolLoginError as err:
        print(json.dumps({"ok": False, "code": err.code, "message": err.message}))
        return 0
    except Exception:
        print(json.dumps({"ok": False, "code": "SCHOOL_PYTHON_ERROR", "message": "Python 自动登录或抓取过程中出现异常，请重试。"}))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
