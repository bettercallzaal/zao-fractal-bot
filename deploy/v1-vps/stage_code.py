"""Copy the bot's code out of the owner's backup, without its keys or website.

usage: stage_code.py copy BACKUP HOME_DIR     make HOME_DIR/code.new
       stage_code.py requirements CODE LOCK   compare requirements.txt
       stage_code.py swap HOME_DIR            code.new becomes code
       stage_code.py data BACKUP HOME_DIR     first copy of the live data

The backup is only read. Nothing from a key file is read or printed.
"""

import filecmp
import os
import re
import shutil
import sys

sys.dont_write_bytecode = True  # leave no cache files in the cloned repo

from guard import DATA_FILES  # noqa: E402

# Left out at any depth: hidden entries (.env, .git, .local), installed
# packages, old backups, logs and anything that looks like a key file.
SKIP_NAMES = {"__pycache__", "__MACOSX", "node_modules", "venv", "env",
              "backups", "logs", "auth.json"}
SKIP_ENDINGS = (".env", ".pem", ".key", ".log", ".pyc")
# Left out at the top only: the website and the live data.
SKIP_AT_TOP = {"web", "data"}


def refuse(reason):
    print(f"zao-fractal-v1: REFUSED: {reason}", file=sys.stderr)
    sys.exit(1)


def is_code(path):
    return (os.path.isfile(os.path.join(path, "main.py"))
            and os.path.isdir(os.path.join(path, "cogs")))


def find_root(backup):
    """The backup itself, or the one folder directly inside it."""
    if not os.path.isdir(backup):
        refuse(f"{backup} is not a folder. Unpack the backup first.")
    if is_code(backup):
        return backup
    inside = [
        entry.path for entry in os.scandir(backup)
        if entry.is_dir(follow_symlinks=False)
        and not entry.name.startswith(".") and entry.name != "__MACOSX"
        and is_code(entry.path)
    ]
    if len(inside) != 1:
        refuse(f"no single folder with main.py and cogs/ in {backup} or one "
               "level inside it.")
    return inside[0]


def copy(backup, home):
    backup, home = os.path.realpath(backup), os.path.realpath(home)
    if os.path.commonpath([backup, home]) in (backup, home):
        refuse(f"keep the backup outside {home}, and give its own folder.")
    root = find_root(backup)
    if os.stat(backup).st_mode & 0o077:
        refuse(f"others can open {backup}, which holds keys. Run: chmod 700 {backup}")

    def skip(folder, names):
        left_out = []
        for name in names:
            lower = name.lower()
            if (name.startswith(".") or lower in SKIP_NAMES
                    or lower.endswith(SKIP_ENDINGS)
                    or (folder == root and lower in SKIP_AT_TOP)
                    or os.path.islink(os.path.join(folder, name))):
                left_out.append(name)
        return left_out

    staged = os.path.join(home, "code.new")
    shutil.rmtree(staged, ignore_errors=True)
    shutil.copytree(root, staged, ignore=skip)
    if not is_code(staged):
        refuse("main.py or cogs/ is a link in the backup, not real files.")

    # A scratch copy of the data for the load check only: the backup's, with
    # any live files over it. It is removed before the code is used.
    scratch = os.path.join(staged, "data")
    os.mkdir(scratch, 0o700)
    for source in (os.path.join(root, "data"), os.path.join(home, "data")):
        if os.path.isdir(source) and not os.path.islink(source):
            for entry in os.scandir(source):
                if entry.is_file(follow_symlinks=False) and entry.name.endswith(".json"):
                    shutil.copyfile(entry.path, os.path.join(scratch, entry.name))


def data(backup, home):
    """Copy the six data files in when the home has none. Never overwrite."""
    # No settings file means a practice run with a spare backup: its data must
    # not be left behind to be mistaken for the real thing.
    if not os.path.isfile(os.path.join(home, "bot.env")):
        return
    source = os.path.join(find_root(os.path.realpath(backup)), "data")
    wanted = [os.path.join(source, name) for name in DATA_FILES]
    if not all(os.path.isfile(p) and not os.path.islink(p) for p in wanted):
        return  # the guard names what is missing
    target = os.path.join(home, "data")
    have = [n for n in DATA_FILES if os.path.exists(os.path.join(target, n))]
    if not have:
        for name in DATA_FILES:
            with open(os.path.join(source, name), "rb") as read_from, \
                    open(os.path.join(target, name), "xb") as write_to:
                shutil.copyfileobj(read_from, write_to)
        print("zao-fractal-v1: copied the six data files from the backup.")
        return
    differ = [n for n in have if not filecmp.cmp(
        os.path.join(source, n), os.path.join(target, n), shallow=False)]
    if not differ:
        return
    if os.path.exists(os.path.join(home, "logs", "bot.log")):
        print("zao-fractal-v1: note: kept the server's own data. It differs from "
              "this backup.")
        return
    refuse(f"{target} already holds different data ({', '.join(differ)}) and the "
           "bot has not run here yet. Nothing was overwritten. To use this "
           f"backup's data: mv {target} {target}.old then run setup again.")


def requirements(code, lock):
    """Every line of the backup's requirements.txt must be met by the lock."""
    from packaging.markers import default_environment
    from packaging.requirements import InvalidRequirement, Requirement
    from packaging.utils import canonicalize_name

    with open(lock, encoding="utf-8") as handle:
        locked = {
            canonicalize_name(name): version for name, version in
            re.findall(r"^([A-Za-z0-9_.-]+)==([^\s\\]+)", handle.read(), re.M)
        }
    path = os.path.join(code, "requirements.txt")
    if not os.path.isfile(path):
        refuse("the backup has no requirements.txt, so its packages are unknown.")
    differences = []
    with open(path, encoding="utf-8-sig") as handle:
        for number, line in enumerate(handle, 1):
            line = re.sub(r"(^|\s)#.*", "", line).strip()
            if not line:
                continue
            try:
                wanted = Requirement(line)
                if wanted.url:
                    raise InvalidRequirement("address")
            except InvalidRequirement:
                # The line is not shown: it may hold an address with a password.
                differences.append(f"line {number} is not a plain package line")
                continue
            if wanted.marker and not wanted.marker.evaluate(default_environment()):
                continue
            name = canonicalize_name(wanted.name)
            extras = {e.lower() for e in wanted.extras}
            if name == "discord-py":
                extras.discard("voice")  # the lock already includes voice
            have = locked.get(name)
            asked = f"{wanted.name}{wanted.specifier}"
            if have is None:
                differences.append(f"needs {asked}: not in the lock")
            elif not wanted.specifier.contains(have, prereleases=True):
                differences.append(f"needs {asked}: the lock has {have}")
            if extras:
                differences.append(
                    f"needs extra {', '.join(sorted(extras))} of {wanted.name}")
    if differences:
        refuse("the backup needs different packages. Nothing was installed for "
               "it. Differences:\n  " + "\n  ".join(differences))


def swap(home):
    code, staged = os.path.join(home, "code"), os.path.join(home, "code.new")
    shutil.rmtree(os.path.join(staged, "data"))
    # Live data, the settings file and the bot's daily backups stay outside the
    # code folder, so replacing the code never touches them.
    for link, target in (("data", "../data"), (".env", "../bot.env"),
                         ("backups", "../backups")):
        os.symlink(target, os.path.join(staged, link))
    if os.path.islink(code):
        refuse(f"{code} is a link. Remove it and run setup again.")
    if os.path.isdir(code):
        shutil.rmtree(code)  # removes links, never what they point to
    os.rename(staged, code)


if __name__ == "__main__":
    commands = {"copy": (copy, 2), "requirements": (requirements, 2),
                "swap": (swap, 1), "data": (data, 2)}
    action, count = commands.get(sys.argv[1] if len(sys.argv) > 1 else "", (None, -1))
    if len(sys.argv) != count + 2:
        refuse("usage: stage_code.py copy|requirements|swap|data ...")
    action(*sys.argv[2:])
