"""Start guard for the v1 bot. Run by setup.sh and, with --start, by systemd.

usage: guard.py HOME_DIR [--start]

Prints one plain line and exits 1 on the first problem. Never prints a value
from bot.env.
"""

import hashlib
import json
import os
import sys

from dotenv import dotenv_values

# Git blob ids of the out-of-date data files in the archived GitHub repo, so
# that copy is never taken for live data by accident.
REPO_DATA = {
    "events.json": "dd3bd15a160f66fd48a88a892dbae580b843c89d",
    "history.json": "33d190ea6a693b14f9431053e8c739f42202c8d5",
    "intros.json": "26856febbdbaf0b7efaa20d8e2977cfd34599a82",
    "names_to_wallets.json": "4478454831f883499ec7d4a0ece2dd11bff343ef",
    "proposals.json": "a0fc46993c795557ed431d11241e6bc140e80eec",
    "wallets.json": "56567d852cca99c0cd99003cf8bc7dcd489be830",
}
DATA_FILES = tuple(REPO_DATA)
# Each entry is a set of names the bot accepts for one setting.
NEEDED_SETTINGS = (
    ("DISCORD_TOKEN",),
    ("SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"),
    ("SUPABASE_SERVICE_KEY", "SUPABASE_SERVICE_ROLE_KEY"),
)
MARKER = "OLD-BOT-STOPPED"
ACCEPT_REPO_DATA = "ACCEPT-REPO-DATA"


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
    webhook = (values.get("WEB_WEBHOOK_URL") or "").strip()
    if not webhook or "your-app.vercel.app" in webhook:
        refuse(
            "bot.env has no real WEB_WEBHOOK_URL, so votes would be sent to a "
            "placeholder address. Put your dashboard address, or to send them "
            "nowhere: WEB_WEBHOOK_URL=http://127.0.0.1:9/"
        )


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
    for name in DATA_FILES:
        with open(os.path.join(data, name), "rb") as handle:
            body = handle.read()
        blob = hashlib.sha1(b"blob %d\0" % len(body) + body).hexdigest()
        if blob != REPO_DATA[name]:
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
