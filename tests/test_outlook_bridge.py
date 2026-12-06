# Offline tests for bridge/outlook_bridge.py: a fake Outlook web page returns canned JSON.
# Run: python3 tests/test_outlook_bridge.py  (Playwright is not needed)
import json, sys, importlib.util
from datetime import datetime, timedelta, timezone
spec = importlib.util.spec_from_file_location("ob", str(__import__("pathlib").Path(__file__).resolve().parent.parent / "bridge" / "outlook_bridge.py"))
ob = importlib.util.module_from_spec(spec); spec.loader.exec_module(ob)

BASE = "https://outlook.cloud.microsoft"
AUTH = {"authorization": "Bearer TOKEN", "x-anchormailbox": "PUID:1@t"}
ITEMS = [
  {"ItemId": {"Id": "AAMk+abc/1=="}, "Subject": "Final project checklist", "DateTimeReceived": "2026-11-02T01:42:00Z",
   "Preview": "Before submitting, please verify...", "From": {"Mailbox": {"Name": "Course Instructor", "EmailAddress": "instructor@campus.example.org"}},
   "IsRead": False, "HasAttachments": True, "Importance": "High"},
  {"ItemId": {"Id": "AAMk+def/2=="}, "Subject": "", "DateTimeReceived": "2026-11-01T08:00:00Z",
   "Preview": "Maintenance", "From": {"Mailbox": {"EmailAddress": "its@campus.example.org"}}, "IsRead": True,
   "Flag": {"FlagStatus": "Complete"}},
]
OLD_FLAG = {"ItemId": {"Id": "older-flag"}, "Subject": "Read before enrollment", "DateTimeReceived": "2025-08-10T01:00:00Z",
            "Flag": {"FlagStatus": "Flagged"}, "IsRead": True}
class Page:
    def __init__(s, calendar_mode): s.calls=[]; s.calendar_mode=calendar_mode
    def evaluate(s, script, arg):
        a = arg["action"]; s.calls.append(a)
        assert arg["auth"] == AUTH, arg["auth"]; assert arg["url"].startswith(BASE + "/owa/service.svc?action=")
        if a == "FindItem" and arg["payload"]["Body"]["ParentFolderIds"][0]["Id"] == "inbox":
            body = arg["payload"]["Body"]
            assert {"item:Flag", "item:Importance"} <= {p["FieldURI"] for p in body["ItemShape"]["AdditionalProperties"]}
            items = ITEMS
            if "QueryString" in body:
                assert body["QueryString"]["Value"] == "isflagged:true OR importance:high"
                items = [ITEMS[0], OLD_FLAG]
            return {"status": 200, "text": json.dumps({"Body": {"ResponseMessages": {"Items": [{"ResponseClass": "Success", "RootFolder": {"Items": items, "IncludesLastItemInRange": True, "TotalItemsInView": len(items)}}]}}})}
        if a == "GetItem":
            ids = [i["Id"] for i in arg["payload"]["Body"]["ItemIds"]]
            assert len(ids) == len(set(ids))
            items = [{"ResponseClass":"Success","Items":[{"ItemId":{"Id":i["Id"]},"Body":{"Value":"Dear students,\r\n\r\n\r\nPlease   check.\r\nThanks"}}]} for i in arg["payload"]["Body"]["ItemIds"]]
            return {"status": 200, "text": json.dumps({"Body": {"ResponseMessages": {"Items": items}}})}
        if a == "GetCalendarView":
            if s.calendar_mode == "view":
                return {"status": 200, "text": json.dumps({"Body": {"Items": [{"ItemId":{"Id":"ev1"},"Subject":"CS202 Lecture","Start":"2026-11-03T01:30:00Z","End":"2026-11-03T04:20:00Z","Location":{"DisplayName":"Y302"},"IsAllDayEvent":False}]}})}
            return {"status": 500, "text": "<html>error</html>"}
        if a == "FindItem":  # calendar fallback
            return {"status": 200, "text": json.dumps({"Body": {"ResponseMessages": {"Items": [{"ResponseClass":"Error","MessageText":"bad request"}]}}})}
        if a == "GetOwaUserConfiguration":
            return {"status": 200, "text": json.dumps({"SessionSettings": {"UserDisplayName": "Alex", "UserEmailAddress": "student@campus.example.org"}})}
        raise AssertionError(a)

for mode in ["view", "broken"]:
    p = ob.read_everything(Page(mode), BASE, AUTH)
    print(mode, json.dumps({"counts": p["counts"], "warnings": p["warnings"], "account": p["account"]}, ensure_ascii=False))
m = p["mails"]
assert m[0]["sender"] == "Course Instructor" and m[0]["unread"] and m[0]["important"] and m[0]["body"] == "Dear students,\n\nPlease check.\nThanks", m[0]
assert m[0]["link"] == BASE + "/mail/inbox/id/AAMk%2Babc%2F1%3D%3D"
assert m[1]["subject"] == "（无主题）" and m[1]["sender"] == "its@campus.example.org" and not m[1]["unread"]
assert m[0]["id"].startswith("owa-") and len(m[0]["id"]) == 20
assert not m[0]["flagged"] and not m[1]["flagged"] and not m[1]["important"]
assert len(m) == 2 and p["inboxComplete"] and p["inboxTotal"] == 2

class Paged(Page):
    def __init__(self, fail_priority=False, repeat=False):
        super().__init__("view")
        self.requests = []
        self.fail_priority = fail_priority
        self.repeat = repeat
        start = datetime(2026, 12, 6, 8, tzinfo=timezone.utc)
        self.rows = [
            {"ItemId": {"Id": f"example-{n}"}, "Subject": f"Fixture mail {n}",
             "DateTimeReceived": (start - timedelta(minutes=n)).isoformat(),
             "IsRead": n % 3 == 0, "Preview": "Body preview"}
            for n in range(237)
        ]
        self.rows[201]["Flag"] = {"FlagStatus": "Flagged"}

    def evaluate(self, script, arg):
        a = arg["action"]
        body = arg["payload"]["Body"] if "Body" in arg["payload"] else {}
        if a != "FindItem" or body["ParentFolderIds"][0]["Id"] != "inbox":
            return super().evaluate(script, arg)
        paging = body["Paging"]
        offset = paging["Offset"]
        if "QueryString" in body:
            if self.fail_priority:
                return {"status": 500, "text": ""}
            rows = [self.rows[201]]
        else:
            self.requests.append(offset)
            rows = self.rows
            if self.repeat:
                offset = 0
        # Outlook may return fewer records than requested even with another page.
        items = rows[offset:offset + min(37, paging["MaxEntriesReturned"])]
        end = offset + len(items)
        folder = {"Items": items, "IndexedPagingOffset": end,
                  "IncludesLastItemInRange": end >= len(rows), "TotalItemsInView": len(rows)}
        return {"status": 200, "text": json.dumps({"Body": {"ResponseMessages": {"Items": [{"RootFolder": folder}]}}})}

for scope, expected in [("50", 50), ("100", 100), ("200", 200), ("all", 237)]:
    page = Paged()
    report = ob.read_everything(page, BASE, AUTH, scope)
    assert report["counts"]["mails"] == expected and report["inboxTotal"] == 237
    assert len(report["mails"]) == expected
    assert len({m["id"] for m in report["mails"]}) == expected
    assert report["inboxComplete"] == (scope == "all")
    assert page.requests[0:2] == [0, 37]
    assert report["mails"][-1]["subject"] == f"Fixture mail {expected - 1}"

relay = ob.read_everything(Paged(), BASE, AUTH, "50", relay_priority=True)
assert len(relay["mails"]) == 50 and len(relay["relayMails"]) == 1
assert relay["relayMails"][0]["subject"] == "Fixture mail 201"

partial = ob.read_everything(Paged(fail_priority=True), BASE, AUTH, relay_priority=True)
assert len(partial["mails"]) == 50 and all(not m["flagged"] for m in partial["mails"])
assert any("重点邮件检索失败" in w for w in partial["warnings"])
assert partial["priorityComplete"] is False and relay["priorityComplete"] is True

page = Paged()
since = datetime.fromisoformat(page.rows[51]["DateTimeReceived"])
brief = ob.read_for_brief(page, BASE, AUTH, since)
assert len(brief["mails"]) == 52 and page.requests == [0, 37]
assert all("Please check" in mail["body"] for mail in brief["mails"])

try:
    ob.read_everything(Paged(repeat=True), BASE, AUTH, "all")
    raise AssertionError("a repeated page should not be reported as a complete inbox")
except ob.BridgeError as error:
    assert error.code == "OUTLOOK_PAGING_FAILED"

# auth expiry maps to AUTH_EXPIRED
class Expired(Page):
    def evaluate(s, script, arg): return {"status": 440, "text": ""}
try:
    ob.read_everything(Expired("view"), BASE, AUTH); raise SystemExit("should fail")
except ob.BridgeError as e:
    assert e.code == "AUTH_EXPIRED"; print("440 ->", e.code)
# HTML instead of JSON -> OWA_API_CHANGED
class Html(Page):
    def evaluate(s, script, arg): return {"status": 200, "text": "<html>"}
try:
    ob.read_everything(Html("view"), BASE, AUTH)
except ob.BridgeError as e:
    print("html ->", e.code)

# Distinguish rejected reads and temporary service failures from verified expiry.
class HttpFailure:
    def __init__(self, status): self.status = status
    def evaluate(self, script, arg): return {"status": self.status, "text": ""}

for http, expected in [(401, "LOGIN_REQUIRED"), (403, "OUTLOOK_ACCESS_DENIED"), (429, "OUTLOOK_TEMPORARY_ERROR"), (503, "OUTLOOK_TEMPORARY_ERROR")]:
    try:
        ob.owa_call(HttpFailure(http), BASE, {}, "FindItem", {})
        raise AssertionError(f"expected HTTP {http} error")
    except ob.BridgeError as error:
        assert error.code == expected, (http, error.code)

# --- sign-in detection -------------------------------------------------------
class Req:
    def __init__(s, url, headers): s.url = url; s.headers = headers
class LoginPage:
    """Simulates: Microsoft login -> redirect to new Outlook -> page fires its own service call."""
    def __init__(s, steps): s.steps = steps; s.i = 0; s.url = steps[0][0]
    def is_closed(s): return False
    def reload(s, **k): pass
    def wait_for_timeout(s, ms):
        s.i = min(s.i + 1, len(s.steps) - 1); s.url, fire = s.steps[s.i]
        if fire: watcher.on_request(fire)
class NoCookies:
    def cookies(s, urls): return []
class CanaryCookies:
    def cookies(s, urls): return [{"name": "X-OWA-CANARY", "value": "C1"}]

for url, expected in [
    (BASE + "/mail/", "OUTLOOK_NOT_READY"),
    ("https://login.microsoftonline.com/", "LOGIN_REQUIRED"),
    ("chrome-error://chromewebdata/", "OUTLOOK_START_TIMEOUT"),
    ("about:blank", "OUTLOOK_START_TIMEOUT"),
]:
    error = ob.mailbox_start_error(LoginPage([(url, None)]), BASE)
    assert error.code == expected, (url, error.code)

class ClosedPage:
    def is_closed(self): return True
assert ob.mailbox_start_error(ClosedPage(), BASE).code == "OUTLOOK_WINDOW_CLOSED"

watcher = ob.AuthWatcher()
steps = [("https://login.microsoftonline.com/common/oauth2/v2.0/authorize", None),
         ("https://outlook.cloud.microsoft/mail/", None),
         ("https://outlook.cloud.microsoft/mail/", Req("https://outlook.cloud.microsoft/owa/service.svc?action=GetAccessTokenforResource",
              {"authorization": "Bearer abc", "x-anchormailbox": "PUID:1@t", "cookie": "secret", "action": "X"}))]
got = ob.wait_signed_in(LoginPage(steps), NoCookies(), "https://outlook.office.com", watcher, 5)
assert got == ("https://outlook.cloud.microsoft", {"authorization": "Bearer abc", "x-anchormailbox": "PUID:1@t"}), got
print("new Outlook bearer ->", got[0], sorted(got[1]))

watcher = ob.AuthWatcher()
got = ob.wait_signed_in(LoginPage([("https://outlook.office.com/mail/", None)]), CanaryCookies(), "https://outlook.office.com", watcher, 3)
assert got == ("https://outlook.office.com", {"x-owa-canary": "C1"}), got
print("classic canary ->", got)

watcher = ob.AuthWatcher()
got = ob.wait_signed_in(LoginPage([("https://login.microsoftonline.com/x", None)]), NoCookies(), "https://outlook.office.com", watcher, 2)
assert got is None
print("still on login page -> None")
print("python bridge OK")
