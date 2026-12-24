"""Find v1 at the pinned commit. Its source and data are never copied here."""

import atexit
import os
import re
import shutil
import subprocess
import tempfile

DEPLOY = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

with open(os.path.join(DEPLOY, "setup.sh"), encoding="utf-8") as _handle:
    _SETUP = _handle.read()
REPO = re.search(r"^V1_REPO=(\S+)$", _SETUP, re.M).group(1)
COMMIT = re.search(r"^V1_COMMIT=([0-9a-f]{40})$", _SETUP, re.M).group(1)


def v1_dir():
    """V1_DIR if set (a checkout, no network), else a fresh shallow fetch."""
    given = os.environ.get("V1_DIR")
    if given:
        return os.path.abspath(given)
    path = tempfile.mkdtemp(prefix="v1-")
    atexit.register(shutil.rmtree, path, ignore_errors=True)
    for args in (
        ["init", "--quiet"],
        ["fetch", "--quiet", "--depth", "1", REPO, COMMIT],
        ["checkout", "--quiet", "--detach", COMMIT],
    ):
        subprocess.run(["git", "-C", path, *args], check=True)
    os.environ["V1_DIR"] = path
    return path
