"""Find the archived v1 at one commit. Its source and data are never copied here."""

import atexit
import os
import shutil
import subprocess
import tempfile

DEPLOY = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# The archived v1 is only the test subject. The server runs the backup's code.
REPO = "https://github.com/bettercallzaal/fractalbotapril2026.git"
COMMIT = "2b6ef75de61a7aadcc38a0aa234ccdf9b46c4997"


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
