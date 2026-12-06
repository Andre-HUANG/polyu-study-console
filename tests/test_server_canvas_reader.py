import unittest

from bridge.server_canvas_reader import make_snapshot


class MaterialProjectionTest(unittest.TestCase):
    origin = "https://school.example.test"

    def snapshot(self, materials, **extra):
        course = {"id": "24", "name": "Course", "items": [], "materials": materials}
        return make_snapshot({"origin": self.origin, "courses": [course], **extra})

    def item(self, **changes):
        return {"path": "/courses/24/modules/items/35", "module": "Week 1",
                "type": "PDF", "title": "Lecture.pdf", **changes}

    def test_course_codes_are_short_and_missing_codes_are_empty(self):
        for name, expected in [("Design Studio COMP 5123A", "COMP 5123A"),
                               ("SUSTAINABLE TECHNOLOGY AND INTERDISCIPLINARY DESIGN", "")]:
            result = make_snapshot({"origin": self.origin, "courses": [
                {"id": "24", "name": name, "items": [], "materials": []}
            ]})
            self.assertEqual(result["courses"][0]["code"], expected)

    def test_allowlisted_fields_stable_ids_and_counts(self):
        page = self.item(path="/courses/24/pages/%E8%AC%9B%E7%BE%A9", type="PAGE")
        first = self.item(body="private field", signed_url="private field")
        data = self.snapshot([first, self.item(module="Week 2"), page], unavailableMaterialCourseIds=["24"])
        self.assertEqual(data["counts"]["materials"], 2)
        self.assertEqual(data["unavailableMaterialCourseIds"], ["24"])
        self.assertEqual(data["materials"][0], {"id": "canvas-material-24-35", "courseId": "24",
                         "course": "Course", "title": "Lecture.pdf", "type": "PDF", "meta": "Week 1 · Canvas",
                         "updated": "来自浏览器会话", "source": self.origin + first["path"], "live": True})
        self.assertEqual(data["materials"][1]["id"], self.snapshot([{**page, "title": "New title"}])["materials"][0]["id"])
        self.assertNotEqual(data["materials"][0]["id"], data["materials"][1]["id"])

    def test_reject_untrusted_paths_types_and_partial_read_metadata(self):
        for path in ["https://other.example.test/courses/24/pages/item", "/courses/25/files/1",
                     "/courses/24/files/1?token=value", "/courses/24/files/1#value", "/courses/24/pages/%252e%252e",
                     "/courses/24/pages/lesson%2fother", "/courses/24/pages/lesson%5Cother", "/courses/24/pages/%FF",
                     "/courses/24/pages/invalid%XX", "/courses/24/assignments/35"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.snapshot([self.item(path=path)])
        for rows in [None, {}, [self.item(type="HTML")], [self.item(title=" ")], [self.item(module=42)]]:
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                self.snapshot(rows)
        for ids in [None, "24", ["25"], [24]]:
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                self.snapshot([], unavailableMaterialCourseIds=ids)
