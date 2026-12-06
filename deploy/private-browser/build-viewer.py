"""Connect the installed noVNC viewer to PolyFlow's authenticated HTTPS display."""

from pathlib import Path
import re
import sys


def build_viewer(source, output):
    original = source.read_text(encoding="utf-8")
    anchor = r"""(new RFB\(\s*document\.getElementById\(['"]noVNC_container['"]\)\s*,\s*)url\.href(?=\s*,)"""
    adapted, replacements = re.subn(anchor, r"\g<1>new HttpDisplay()", original)
    if replacements != 1:
        raise ValueError("Installed noVNC UI has an unsupported RFB constructor")
    output.write_text('import { HttpDisplay } from "../http-display.js";\n' + adapted, encoding="utf-8")


if __name__ == "__main__":
    build_viewer(Path(sys.argv[1]), Path(sys.argv[2]))
