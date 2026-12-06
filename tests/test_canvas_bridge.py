"""Canvas browser-session sync against fixture responses, without a browser."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
import canvas_bridge as canvas


class CanvasPage:
    url = "https://canvas.example.edu/dashboard"

    def evaluate(self, script, url):
        parsed = urlparse(url)
        path = parsed.path
        if path == "/api/v1/courses":
            rows = [{"id": 7, "name": "Biology"}]
        elif path.endswith("/assignments"):
            if "cursor=next" in parsed.query:
                rows = [{"id": 4, "name": "Lab", "submission": {"workflow_state": "graded"}}]
            else:
                return {"status": 200, "text": "[]", "link": f'<{path}?cursor=next>; rel="next"'}
        elif path.endswith("/modules"):
            rows = [{"id": 9, "items": None}]
        elif path.endswith("/modules/9/items"):
            rows = [{"id": 12, "type": "File", "title": "Slides"}]
        else:
            raise AssertionError(path)
        return {"status": 200, "text": json.dumps(rows), "link": ""}


class BridgeTests(unittest.TestCase):
    campus = "https://canvas.example.edu"

    def identity_page(self, *, url=None, status=200, body='{"id":"42"}'):
        page = Mock()
        page.url = url or self.campus + "/dashboard"
        page.is_closed.return_value = False
        page.context.pages = [page]
        page.evaluate.return_value = {"status": status, "text": body, "link": ""}
        return page

    def test_authenticated_account_with_canvas_json_prefix(self):
        page = self.identity_page(body='while(1);{"id":"42"}')
        matched, user = canvas.wait_for_account(page, self.campus, interactive=False, timeout_seconds=0)
        self.assertIs(matched, page)
        self.assertEqual(user["id"], "42")
        self.assertEqual(page.evaluate.call_count, 1)

    def test_reports_verification_failure_instead_of_expiry(self):
        for status, body, expected in [
            (401, "", "AUTH_EXPIRED"), (403, "", "CANVAS_FORBIDDEN"),
            (429, "", "CANVAS_RATE_LIMITED"), (503, "", "CANVAS_HTTP_ERROR"),
            (200, "<html></html>", "CANVAS_RESPONSE_INVALID"), (200, "{}", "CANVAS_RESPONSE_INVALID")
        ]:
            with self.subTest(status=status, body=body):
                with self.assertRaises(canvas.CanvasError) as caught:
                    canvas.wait_for_account(self.identity_page(status=status, body=body), self.campus, interactive=False, timeout_seconds=0)
                self.assertEqual(caught.exception.code, expected)

    def test_login_evidence_and_unreachable_canvas_are_distinct(self):
        for url, expected in [
            (self.campus + "/login/saml", "AUTH_EXPIRED"),
            ("https://adfs.example.edu/adfs/ls/", "AUTH_EXPIRED"),
            ("chrome-error://chromewebdata/", "CANVAS_PAGE_UNAVAILABLE")
        ]:
            page = self.identity_page(url=url)
            with self.subTest(url=url), self.assertRaises(canvas.CanvasError) as caught:
                canvas.wait_for_account(page, self.campus, interactive=False, timeout_seconds=0)
            self.assertEqual(caught.exception.code, expected)
            page.evaluate.assert_not_called()
        broken = self.identity_page()
        broken.evaluate.side_effect = RuntimeError("Page navigation interrupted")
        with self.assertRaises(canvas.CanvasError) as caught:
            canvas.wait_for_account(broken, self.campus, interactive=False, timeout_seconds=0)
        self.assertEqual(caught.exception.code, "CANVAS_UNREACHABLE")

    def test_login_can_finish_in_another_canvas_tab(self):
        portal = self.identity_page(url="https://adfs.example.edu/login")
        canvas_tab = self.identity_page()
        portal.context.pages = [portal, canvas_tab]
        matched, account = canvas.wait_for_account(portal, self.campus, interactive=True, timeout_seconds=0)
        self.assertIs(matched, canvas_tab)
        self.assertEqual(account["id"], "42")
        portal.evaluate.assert_not_called()

    def test_api_redirect_to_sign_in_is_expiry_evidence(self):
        page = self.identity_page(body="<html></html>")
        page.evaluate.return_value["loginRedirect"] = True
        with self.assertRaises(canvas.CanvasError) as caught:
            canvas.wait_for_account(page, self.campus, interactive=False, timeout_seconds=0)
        self.assertEqual(caught.exception.code, "AUTH_EXPIRED")

    def test_fetches_later_assignments_and_module_items(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(canvas, "MARKER_FILE", Path(tmp) / "marker.json"):
            data = canvas.extract_data(CanvasPage(), "https://canvas.example.edu", {"id": "student"})
        self.assertEqual(data["counts"], {"courses": 1, "assignments": 1, "materials": 1})
        self.assertEqual(data["assignments"][0]["assignmentId"], "4")
        self.assertEqual(data["assignments"][0]["priority"], "已提交")
        self.assertEqual(data["materials"][0]["courseId"], "7")
        self.assertTrue(data["materials"][0]["source"].endswith("/modules/items/12"))

    def test_rejects_cross_origin_or_repeated_next_page(self):
        for target in ("https://another.example/api/courses", "/api/courses"):
            with self.subTest(target=target):
                page = CanvasPage()
                with patch.object(page, "evaluate", return_value={"status": 200, "text": "[]", "link": f'<{target}>; rel="next"'}) as fetch:
                    with self.assertRaises(RuntimeError):
                        canvas.fetch_list(page, "/api/courses")
                    self.assertEqual(fetch.call_count, 1)


if __name__ == "__main__":
    unittest.main()
