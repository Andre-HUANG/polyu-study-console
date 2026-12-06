"""Build and smoke-test a source-only PolyFlow release locally (Python 3.9+).

--publish atomically copies the verified archive to .runtime/releases.
--existing verifies a previously built archive; --archive selects its path.
"""

import argparse
import base64
import gzip
import hashlib
import http.client
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import select
import shutil
import subprocess
import tarfile
import tempfile


DEFAULT_PROJECT = Path(__file__).resolve().parents[2]
DEFAULT_ARCHIVE = None  # Use the project's local build directory.
PREFIX = "polyflow-server/"
STATIC_FILES = frozenset("""
.dockerignore .env.example Dockerfile compose.yaml LICENSE README.md SECURITY.md package.json
server.mjs index.html app.js styles.css sw.js manifest.webmanifest
assets/app-icon.svg assets/polyu-favicon.ico assets/icon-192.png assets/icon-512.png
bridge/canvas_bridge.py bridge/outlook_bridge.py bridge/requirements.txt bridge/server_canvas_reader.py bridge/material_reader.py bridge/canvas_saml_login.py
web/assets/app-icon.svg web/assets/polyu-favicon.ico web/assets/SOURCES.txt web/assets/icon-192.png web/assets/icon-512.png web/assets/polyu-campus.json
web/assets/campus-hero.webp web/styles/dashboard.css web/styles/courses.css web/styles/grades.css web/styles/account.css web/styles/copilot.css web/styles/polish.css
server/owner-login.html
web/index.html web/manifest.webmanifest web/styles/app.css web/sw.js web/src/main.js
web/vendor/VUE-LICENSE web/vendor/vue.esm-browser.prod.js web/vendor/THREE-LICENSE web/vendor/three.module.min.js
deploy/private-browser/browser-session.mjs deploy/private-browser/package.json deploy/private-browser/package-lock.json
deploy/private-browser/openbox.xml deploy/private-browser/polyflow-browser.service deploy/private-browser/desktop.nginx.conf
deploy/private-browser/start-session.sh deploy/private-browser/http-display.js deploy/private-browser/build-viewer.py
deploy/private-browser/stop-session.sh
""".split())
SOURCE_TREES = {"server": ".mjs", "web/src": ".js"}
EXCLUDED_DIRS = {"node_modules", "__pycache__", "coverage", "dist"}


def allowed_path(name):
    path = PurePosixPath(name)
    if (name != path.as_posix() or path.is_absolute() or "\\" in name
            or any(ord(char) < 32 for char in name)):
        return False
    if name in STATIC_FILES:
        return True
    if any(part.startswith(".") or part in EXCLUDED_DIRS for part in path.parts):
        return False
    return any(path.is_relative_to(root) and path.suffix == extension
               for root, extension in SOURCE_TREES.items())


def source_files(project):
    names = set(STATIC_FILES)
    for root, extension in SOURCE_TREES.items():
        for directory, folders, files in os.walk(project / root):
            folders[:] = [name for name in folders if not name.startswith(".") and name not in EXCLUDED_DIRS]
            for name in files:
                relative = (Path(directory) / name).relative_to(project).as_posix()
                if name.endswith(extension) and allowed_path(relative):
                    names.add(relative)
    contents = {}
    for name in sorted(names):
        source = project / name
        if not source.is_file() or source.resolve() != source:
            raise ValueError(f"Expected a regular project file: {name}")
        contents[name] = source.read_bytes()
    return contents


def check_example(contents):
    for line in contents[".env.example"].decode().splitlines():
        key, sep, value = line.strip().partition("=")
        if sep and not key.startswith("#") and re.search("KEY|SECRET|PASSWORD|TOKEN|CLIENT_ID|TENANT_ID", key):
            if value.strip():
                raise ValueError("The example environment contains a non-empty credential")


def write_archive(archive, contents):
    archive.parent.mkdir(parents=True, exist_ok=True)
    with archive.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as zipped:
        with tarfile.open(mode="w", fileobj=zipped, format=tarfile.USTAR_FORMAT) as tar:
            for name, content in contents.items():
                item = tarfile.TarInfo(PREFIX + name)
                item.mode = 0o644
                item.size = len(content)
                tar.addfile(item, io.BytesIO(content))


def read_archive(archive):
    contents = {}
    with tarfile.open(archive, "r:gz") as tar:
        for item in tar:
            name = item.name.removeprefix(PREFIX)
            if (not item.name.startswith(PREFIX) or not item.isfile() or not allowed_path(name)
                    or name in contents):
                raise ValueError(f"Invalid release archive member: {item.name!r}")
            contents[name] = tar.extractfile(item).read()
    if not STATIC_FILES.issubset(contents):
        raise ValueError("Release archive is missing required files")
    check_example(contents)
    return contents


def smoke_test(app, node):
    password = secrets.token_hex(24)
    process = subprocess.Popen([node, "server.mjs"], cwd=app, env={
        "HOST": "127.0.0.1", "PORT": "0", "POLYFLOW_PRIVATE_SERVER": "1",
        "POLYFLOW_PUBLIC_ORIGIN": "https://planner.example.test", "POLYFLOW_OWNER_PASSWORD": password,
    }, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        if not select.select([process.stdout], [], [], 8)[0]:
            raise RuntimeError("Private server did not announce its loopback port")
        match = re.search(rb"http://127\.0\.0\.1:(\d+)", process.stdout.readline())
        if not match:
            raise RuntimeError("Could not start the unpacked private server")
        port = int(match[1])
        credentials = base64.b64encode(("polyflow:" + password).encode()).decode()

        def get(path, authenticated=False):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("GET", path, headers={"Authorization": " ".join(("Basic", credentials))} if authenticated else {})
                response = conn.getresponse()
                return response.status, response.read()
            finally:
                conn.close()

        status, body = get("/healthz")
        if status != 200 or json.loads(body).get("ok") is not True:
            raise RuntimeError("Unpacked server failed its health check")
        status, _ = get("/api/personal-tasks")
        authed, body = get("/api/personal-tasks", True)
        if status != 401 or authed != 200 or json.loads(body) != {"revision": 0, "tasks": []}:
            raise RuntimeError("Unpacked server failed its private tasks check")
        status, body = get("/", True)
        if status != 200 or b'data-deployment="private"' not in body:
            raise RuntimeError("Unpacked server did not return its private workspace")
        for endpoint, field in (("/api/translations", "items"), ("/api/integrations/status", "ai"), ("/api/copilot/state", "revision"), ("/api/personal-schedule", "items"), ("/api/gradebook", "revision")):
            status, body = get(endpoint, True)
            if status != 200 or field not in json.loads(body) or get(endpoint)[0] != 401:
                raise RuntimeError(f"Unpacked private API failed: {endpoint}")
        status, body = get("/login")
        if status != 200 or b"<form" not in body:
            raise RuntimeError("Unpacked server did not return its sign-in form")
        for path in ("/src/main.js", "/vendor/vue.esm-browser.prod.js", "/assets/icon-192.png",
                     "/src/components/AiSettings.js", "/src/views/GradesView.js", "/src/components/MaterialReaderModal.js", "/src/components/WorkspaceCopilot.js", "/src/workspaceCopilot.js", "/src/personalSchedule.js", "/src/gradebook.js", "/styles/grades.css", "/styles/copilot.css", "/src/i18n.js", "/styles/account.css",
                     "/styles/polish.css", "/src/motion.js", "/src/components/LiveWidgets.js", "/src/components/CampusHero.js",
                     "/src/campus/campusScene.js", "/src/campus/campusLandmarks.js", "/vendor/three.module.min.js", "/assets/polyu-campus.json"):
            if get(path, True)[0] != 200:
                raise RuntimeError(f"Unpacked workspace is missing {path}")
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=3)
        process.stdout.close()


def install_local(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        temporary = Path(tmp.name)
    try:
        shutil.copyfile(source, temporary)
        temporary.chmod(0o644)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, default=DEFAULT_PROJECT)
    parser.add_argument("--archive", type=Path, default=DEFAULT_ARCHIVE)
    parser.add_argument("--existing", action="store_true")
    parser.add_argument("--publish", action="store_true", help="install the verified tarball in local .runtime/releases")
    args = parser.parse_args()
    project = args.project.resolve()
    archive = args.archive or project / ".runtime/build/polyflow-server.tar.gz"
    with tempfile.TemporaryDirectory(prefix="polyflow-package-") as directory:
        working = Path(directory)
        candidate = archive if args.existing else working / "app.tar.gz"
        if not args.existing:
            sources = source_files(project)
            check_example(sources)
            write_archive(candidate, sources)
        contents = read_archive(candidate)
        if not args.existing and sources != contents:
            raise ValueError("Archive bytes differ from the selected source files")
        app = working / "app"
        for name, content in contents.items():
            path = app / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        smoke_test(app, shutil.which("node") or str(project / ".runtime/node/bin/node"))
        if args.publish and source_files(project) != contents:
            raise ValueError("Current sources differ from the verified archive; rebuild it")
        if not args.existing:
            install_local(candidate, archive)
        target = archive
        if args.publish:
            target = project / ".runtime/releases/polyflow-server.tar.gz"
            install_local(candidate, target)
        digest = hashlib.sha256(candidate.read_bytes()).hexdigest()
        print(f"{target}\n{len(contents)} allowlisted regular files; {candidate.stat().st_size} bytes; SHA256 {digest}")
        print("Verified fresh extraction, private Node startup, health, owner authentication and Vue assets.")


if __name__ == "__main__":
    main()
