import io
from pathlib import Path
import tarfile
import tempfile
import unittest

from deploy.systemd import package_browser as package


class ReleaseAllowlistTests(unittest.TestCase):
    def test_new_modules_and_nested_vue_views_are_included_without_private_or_generated_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            added = {"web/src/views/课程/Week.view.js", "web/src/components/new/Week.js", "server/workspace-state.mjs"}
            excluded = {".data/tasks.json", ".env.local", ".runtime/archive.js", "web/src/.drafts/Private.js",
                        "web/src/node_modules/demo/index.js", "web/src/views/notes.txt", "server/local.json",
                        "deploy/systemd/install.sh"}
            for name in package.STATIC_FILES | added | excluded:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("")
            contents = package.source_files(root)
            archive = root / "release.tar.gz"
            package.write_archive(archive, contents)
            self.assertEqual(set(package.read_archive(archive)), package.STATIC_FILES | added)
            (root / "web/src/leak.js").symlink_to(root / ".env.local")
            with self.assertRaisesRegex(ValueError, "regular project file"):
                package.source_files(root)

    def test_existing_archives_reject_traversal_foreign_prefixes_links_and_duplicates(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / "release.tar.gz"
            for name, kind in [
                ("polyflow-server/web/src/../.data/private.js", "file"),
                ("web/src/views/Future.js", "file"),
                ("polyflow-server/.env.local", "file"),
                ("polyflow-server/web/src/view.js", "link"),
                ("polyflow-server/web/src/view.js", "duplicate"),
            ]:
                with self.subTest(name=name, kind=kind):
                    with tarfile.open(archive, "w:gz") as tar:
                        member = tarfile.TarInfo(name)
                        if kind == "link":
                            member.type = tarfile.SYMTYPE
                            member.linkname = "/outside"
                        tar.addfile(member, io.BytesIO())
                        if kind == "duplicate":
                            tar.addfile(member, io.BytesIO())
                    with self.assertRaisesRegex(ValueError, "Invalid release archive member"):
                        package.read_archive(archive)

    def test_example_credentials_must_be_empty(self):
        with self.assertRaisesRegex(ValueError, "non-empty credential"):
            package.check_example({".env.example": b"  POLYFLOW_OWNER_PASSWORD=sample\n"})


if __name__ == "__main__":
    unittest.main()
