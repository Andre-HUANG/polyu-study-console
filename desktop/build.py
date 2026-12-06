"""Build and verify the Apple Silicon drag-to-Applications installer.

Uses the packaging flow from clpBlog/PolyFlow-Apps v1.4.0 (MIT).
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
NAME = "PolyU 控制台"
BUNDLE_ID = "io.github.clpblog.polyu-console"
ELECTRON = "45.6.0"
ELECTRON_ARCHIVE = f"electron-v{ELECTRON}-darwin-arm64.zip"
ELECTRON_URL = f"https://github.com/electron/electron/releases/download/v{ELECTRON}/{ELECTRON_ARCHIVE}"
ELECTRON_SHA256 = "991f1fd0f39a7583f5699db441b706972b9dc8a7bfebf729f0ce1de8e4f49a41"
PYTHON = "3.12.15"
PYTHON_LIB = "lib/python3.12"
REQUIRED = (
    "LICENSE", "server.mjs", "desktop/main.mjs", "server/owner-login.html",
    "bridge/canvas_bridge.py", "bridge/canvas_saml_login.py", "bridge/material_reader.py",
    "bridge/outlook_bridge.py", "bridge/server_canvas_reader.py",
    "web/index.html", "web/manifest.webmanifest", "web/sw.js",
    "web/assets/app-icon.svg", "web/assets/icon-192.png", "web/assets/icon-512.png",
    "web/assets/polyu-favicon.ico", "web/assets/SOURCES.txt", "web/assets/campus-hero.webp",
    "web/assets/polyu-campus.json", "web/vendor/VUE-LICENSE", "web/vendor/THREE-LICENSE",
    "web/vendor/vue.esm-browser.prod.js", "web/vendor/three.module.min.js",
)
CODE = (
    "server/*.mjs", "web/src/*.js", "web/src/components/*.js", "web/src/campus/*.js",
    "web/src/views/*.js", "web/styles/*.css",
)
MACHO = {bytes.fromhex(header) for header in ("feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "cafebabf")}


def run(*args, **options):
    return subprocess.run(args, check=True, **options)


def sha256(file):
    value = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            value.update(chunk)
    return value.hexdigest()


def electron_runtime(cache, offline):
    archive = cache / ELECTRON_ARCHIVE
    if not archive.exists():
        if offline:
            raise FileNotFoundError(archive)
        with TemporaryDirectory(dir=cache) as stage:
            partial = Path(stage) / ELECTRON_ARCHIVE
            print(f"Downloading {ELECTRON_ARCHIVE}", flush=True)
            with urlopen(ELECTRON_URL, timeout=90) as response, partial.open("wb") as stream:
                shutil.copyfileobj(response, stream)
            if sha256(partial) != ELECTRON_SHA256:
                raise ValueError("The Electron download failed its SHA-256 check.")
            partial.replace(archive)
    return archive


def copy_app(resources, version):
    (resources / "default_app.asar").unlink()
    app_source = resources / "app"
    files = {ROOT / entry for entry in REQUIRED}
    for pattern in CODE:
        files.update(path for path in ROOT.glob(pattern) if not path.name.startswith("."))
    for source in sorted(files):
        if not source.is_file() or source.resolve() != source:
            raise ValueError(f"Expected a regular application file: {source}")
        destination = app_source / source.relative_to(ROOT)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
    manifest = {
        "name": "polyu-console", "productName": NAME, "version": version,
        "type": "module", "main": "desktop/main.mjs", "private": True
    }
    (app_source / "package.json").write_text(json.dumps(manifest), encoding="utf-8")


def install_python(resources, cache, scratch, offline):
    print("Preparing bundled Python and Playwright", flush=True)
    uv_env = {
        **os.environ, "UV_CACHE_DIR": str(cache / "uv-cache"),
        "UV_PYTHON_INSTALL_DIR": str(cache / "managed-python")
    }
    uv = ["uv", "--no-config", *(["--offline"] if offline else [])]
    run(*uv, "python", "install", "--no-bin", PYTHON, env=uv_env)
    interpreter = Path(run(*uv, "python", "find", "--managed-python", PYTHON,
                           env=uv_env, capture_output=True, text=True).stdout.strip())
    python_root = resources / "python"
    no_cache = shutil.ignore_patterns("__pycache__", "*.pyc", "tests")
    shutil.copytree(interpreter.parent.parent, python_root, symlinks=True, ignore=no_cache)
    wheels = scratch / "wheels"
    run(*uv, "pip", "install", "--python", interpreter, "--target", wheels,
        "--default-index", "https://pypi.org/simple", "--only-binary", ":all:",
        "--require-hashes", "-r", ROOT / "desktop/python-requirements.txt", env=uv_env)
    site_packages = python_root / PYTHON_LIB / "site-packages"
    for name in ("greenlet", "playwright"):
        module = wheels / name
        metadata, = wheels.glob(f"{name}-*.dist-info")
        shutil.copytree(module, site_packages / module.name, ignore=no_cache)
        shutil.copytree(metadata, site_packages / metadata.name)
    for program in sorted(python_root.rglob("*")):
        if program.is_symlink() or not program.is_file():
            continue
        if program.suffix not in {".dylib", ".so"} and not program.stat().st_mode & 0o111:
            continue
        with program.open("rb") as stream:
            if stream.read(4) not in MACHO:
                continue
        architectures = run("/usr/bin/lipo", "-archs", program, capture_output=True, text=True).stdout.split()
        if "arm64" not in architectures:
            raise ValueError(f"Expected Apple Silicon code: {program}")
        if len(architectures) > 1:
            slim = program.with_name(program.name + ".arm64")
            run("/usr/bin/lipo", program, "-thin", "arm64", "-output", slim)
            slim.chmod(program.stat().st_mode & 0o777)
            slim.replace(program)
        sign(program)
    run(python_root / "bin/python3", "-I", "-B", "-c",
        "import ssl, greenlet; from playwright.sync_api import sync_playwright; "
        "browser = sync_playwright().start(); assert browser.chromium.name == 'chromium'; browser.stop()")


def rename_bundle(bundle, version, identifier, primary=False):
    name = bundle.stem.replace("Electron", NAME, 1)
    contents = bundle / "Contents"
    plist = contents / "Info.plist"
    info = plistlib.loads(plist.read_bytes())
    executable = contents / "MacOS" / info.get("CFBundleExecutable", bundle.stem)
    executable.rename(executable.with_name(name))
    info.update(CFBundleIdentifier=identifier, CFBundleExecutable=name, CFBundleDisplayName=name,
                CFBundleName=name, CFBundleVersion=version, CFBundleShortVersionString=version)
    if primary:
        info["LSApplicationCategoryType"] = "public.app-category.education"
        info["NSAppleEventsUsageDescription"] = "在你选择本机同步时读取 Outlook 或 Apple 日历。"
        info.pop("ElectronAsarIntegrity", None)
    plist.write_bytes(plistlib.dumps(info))
    return bundle.rename(bundle.with_name(name + ".app"))


def sign(path):
    run("/usr/bin/codesign", "--force", "--sign", "-", path)


def make_bundle(stage, scratch, cache, version, offline):
    bundle = rename_bundle(stage / "Electron.app", version, BUNDLE_ID, primary=True)
    frameworks = bundle / "Contents/Frameworks"
    for helper in sorted(frameworks.glob("Electron Helper*.app")):
        role = re.search(r"\((\w+)\)", helper.name)
        suffix = "." + role[1].lower() if role else ""
        rename_bundle(helper, version, BUNDLE_ID + ".helper" + suffix)
    resources = bundle / "Contents/Resources"
    copy_app(resources, version)
    install_python(resources, cache, scratch, offline)
    (stage / "LICENSE").rename(resources / "LICENSE.electron")
    (stage / "LICENSES.chromium.html").rename(resources / "LICENSES.chromium.html")
    png = (resources / "app/web/assets/icon-512.png").read_bytes()
    (resources / "electron.icns").write_bytes(
        struct.pack(">4sI4sI", b"icns", len(png) + 16, b"ic09", len(png) + 8) + png
    )
    # Finder metadata is outside the sealed resources accepted by codesign.
    for attribute in ("com.apple.ResourceFork", "com.apple.FinderInfo"):
        subprocess.run(["/usr/bin/xattr", "-r", "-d", attribute, bundle],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for pattern in ("*.framework/Versions/A/Libraries/*.dylib", "*.framework/Versions/A/Helpers/*",
                    "*.framework/Versions/A/Resources/ShipIt", "*.framework", "*.app"):
        for component in sorted(frameworks.glob(pattern)):
            sign(component)
    sign(bundle)
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", bundle)
    return bundle


def build(cache, output, offline):
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("The desktop installer requires a numeric three-part version.")
    for directory in (cache, output):
        directory.mkdir(parents=True, exist_ok=True)
    archive = electron_runtime(cache, offline)
    destination = output / f"{NAME}-{version}-macOS-Apple-Silicon.dmg"
    with TemporaryDirectory(dir=cache) as temporary:
        scratch = Path(temporary)
        pinned = scratch / ELECTRON_ARCHIVE
        shutil.copyfile(archive, pinned)
        if sha256(pinned) != ELECTRON_SHA256:
            raise ValueError("The cached Electron runtime failed its SHA-256 check.")
        stage = scratch / "electron"
        run("/usr/bin/ditto", "--norsrc", "--noextattr", "-x", "-k", pinned, stage)
        bundle = make_bundle(stage, scratch, cache, version, offline)
        image_folder = scratch / "image"
        image_folder.mkdir()
        bundle.rename(image_folder / bundle.name)
        (image_folder / "Applications").symlink_to("/Applications", target_is_directory=True)
        result = scratch / "installer.dmg"
        print("Creating the macOS disk image", flush=True)
        run("/usr/bin/hdiutil", "create", "-quiet", "-format", "UDZO",
            "-volname", NAME, "-srcfolder", image_folder, result)
        run("/usr/bin/hdiutil", "verify", "-quiet", result)
        checksum = sha256(result)
        with TemporaryDirectory(dir=output) as publication:
            complete = Path(publication) / destination.name
            shutil.copyfile(result, complete)
            complete.replace(destination)
    destination.with_suffix(".dmg.sha256").write_text(f"{checksum}  {destination.name}\n", encoding="utf-8")
    print(destination, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument("--cache", type=Path, default=ROOT / ".runtime" / "desktop")
    parser.add_argument("--offline", action="store_true", help="Use already cached build dependencies")
    args = parser.parse_args()
    if sys.platform != "darwin" or platform.machine() != "arm64":
        parser.error("Build this installer using an arm64 Python interpreter on Apple Silicon macOS.")
    build(args.cache.resolve(), args.output.resolve(), args.offline)


if __name__ == "__main__":
    main()
