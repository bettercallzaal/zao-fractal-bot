"""Start guard for the v1 bot. Run by setup.sh and, with --start, by systemd.

usage: guard.py HOME_DIR [--start]

Prints one plain line and exits 1 on the first problem. Never prints a value
from bot.env.
"""

import json
import os
import subprocess
import sys

from dotenv import dotenv_values

DATA_FILES = (
    "events.json",
    "history.json",
    "intros.json",
    "names_to_wallets.json",
    "proposals.json",
    "wallets.json",
)
# Each entry is a set of names the bot accepts for one setting.
NEEDED_SETTINGS = (
    ("DISCORD_TOKEN",),
    ("SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"),
    ("SUPABASE_SERVICE_KEY", "SUPABASE_SERVICE_ROLE_KEY"),
)
MARKER = "OLD-BOT-STOPPED"
ACCEPT_REPO_DATA = "ACCEPT-REPO-DATA"


def git(code, *args):
    done = subprocess.run(
        ["git", "-C", code, *args], capture_output=True, text=True
    )
    if done.returncode:
        refuse(f"cannot read the code folder {code}. Run setup.sh again.")
    return done.stdout.strip()


def refuse(reason):
    print(f"zao-fractal-v1: REFUSED: {reason}", file=sys.stderr)
    sys.exit(1)


def check_marker(home):
    path = os.path.join(home, MARKER)
    if not os.path.isfile(path):
        refuse(
            "the old bot may still be running, and two copies count every vote "
            "twice. Press Stop on the old panel, check the bot shows offline in "
            f"Discord, then create the marker: touch {path}"
        )


def check_env(home):
    path = os.path.join(home, "bot.env")
    if not os.path.isfile(path):
        refuse(f"the settings file is missing: {path}")
    info = os.stat(path)
    if info.st_uid != os.getuid():
        refuse(f"{path} is owned by another user.")
    if info.st_mode & 0o077:
        refuse(f"others can read or change {path}. Run: chmod 600 {path}")
    values = dotenv_values(path)
    for names in NEEDED_SETTINGS:
        found = [(values.get(n) or "").strip() for n in names]
        if not any(v and not v.startswith("your_") for v in found):
            refuse(f"bot.env has no value for {' or '.join(names)}.")


def check_data(home):
    data = os.path.join(home, "data")
    for name in DATA_FILES:
        path = os.path.join(data, name)
        if not os.path.isfile(path):
            refuse(f"live data is missing: {path} (copy it from your backup).")
        try:
            with open(path, encoding="utf-8") as handle:
                json.load(handle)
        except (OSError, ValueError):
            refuse(f"{path} is not readable JSON. Copy it from the backup again.")

    if os.path.isfile(os.path.join(home, ACCEPT_REPO_DATA)):
        return
    code = os.path.join(home, "code")
    for name in DATA_FILES:
        in_repo = git(code, "rev-parse", f"HEAD:data/{name}")
        mine = git(code, "hash-object", "--no-filters", os.path.join(data, name))
        if in_repo != mine:
            return
    refuse(
        "every data file is identical to the old copy on GitHub, not a backup "
        "from the panel. If your backup really is identical, say so: touch "
        f"{os.path.join(home, ACCEPT_REPO_DATA)}"
    )


def main(argv):
    if len(argv) not in (2, 3) or (len(argv) == 3 and argv[2] != "--start"):
        refuse("usage: guard.py HOME_DIR [--start]")
    home = os.path.abspath(argv[1])
    if len(argv) == 3:
        check_marker(home)
    check_env(home)
    check_data(home)
    print("zao-fractal-v1: checks passed")


if __name__ == "__main__":
    main(sys.argv)
