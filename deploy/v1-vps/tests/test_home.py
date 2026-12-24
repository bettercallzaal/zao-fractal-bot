"""The server home: start guard, setup.sh, launcher and service file.

Uses a temporary HOME, a tiny made-up backup and stand-ins for systemctl, apt
and the Python environment. The tests of the archived code need V1_DIR (or one
fetch from GitHub); everything else is offline. Run with the packages from
requirements.lock.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
DEPLOY = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

sys.path.insert(0, DEPLOY)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from guard import DATA_FILES, REPO_DATA  # noqa: E402
from v1source import v1_dir  # noqa: E402

SETTINGS = (
    "DISCORD_TOKEN=made-up\n"
    "SUPABASE_URL=https://example.invalid\n"
    "SUPABASE_SERVICE_KEY=made-up-key\n"
    "WEB_WEBHOOK_URL=http://127.0.0.1:9/\n"
)

BACKUP_DATA = '{"made-up": 1}'

# A made-up bot that loads: the same shape as v1, none of its source.
BACKUP_FILES = {
    "main.py": (
        "import discord\n"
        "from discord.ext import commands\n"
        "from dotenv import load_dotenv\n"
        "load_dotenv()\n"
        "print('OUTPUT-OF-THE-CODE')\n"
        "bot = commands.Bot(command_prefix='!', intents=discord.Intents.default())\n"
        "async def load_extensions():\n"
        "    await bot.load_extension('cogs.hello')\n"
    ),
    "cogs/hello.py": (
        "from discord import app_commands\n"
        "from discord.ext import commands\n"
        "class Hello(commands.Cog):\n"
        "    @app_commands.command(name='hello', description='d')\n"
        "    async def hello(self, interaction): pass\n"
        "async def setup(bot):\n"
        "    await bot.add_cog(Hello())\n"
    ),
    "requirements.txt": "discord.py>=2.0.0\npython-dotenv>=0.19.0  # settings\n",
    ".env": "DISCORD_TOKEN=SECRET-IN-BACKUP\n",
    "config/.env": "SECRET-IN-BACKUP\n",
    "panel.env": "SECRET-IN-BACKUP\n",
    "web/.env.local": "SECRET-IN-BACKUP\n",
    "web/page.tsx": "website\n",
    ".local/lib/thing.py": "installed package\n",
}


def write(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
    if mode is not None:
        os.chmod(path, mode)


def read(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def tree(path):
    """Every file under a folder with its content, to prove nothing changed."""
    found = {}
    for folder, _, names in os.walk(path):
        for name in names:
            full = os.path.join(folder, name)
            found[os.path.relpath(full, path)] = read(full)
    return found


class Home(unittest.TestCase):
    """A temporary HOME with a made-up unpacked backup."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = os.path.realpath(temp.name)
        self.home = os.path.join(self.root, "home")
        self.v1home = os.path.join(self.home, "zao-fractal-v1")
        self.backup = os.path.join(self.root, "backup")
        self.calls = os.path.join(self.root, "calls")
        self.env = {
            "HOME": self.home,
            "PATH": f"{self.root}/bin:{os.environ['PATH']}",
        }
        os.makedirs(self.home)
        self.make_backup()
        self.deploy = os.path.join(self.root, "deploy")
        shutil.copytree(DEPLOY, self.deploy,
                        ignore=shutil.ignore_patterns("tests", "__pycache__"))
        self.stand_ins()

    def make_backup(self, folder=""):
        for name, text in BACKUP_FILES.items():
            write(os.path.join(self.backup, folder, name), text)
        for name in DATA_FILES:
            write(os.path.join(self.backup, folder, "data", name), BACKUP_DATA)
        os.chmod(self.backup, 0o700)

    def archived_backup(self):
        """A private copy of the archived code, standing in for a backup."""
        path = os.path.join(self.root, "archived")
        if not os.path.exists(path):
            shutil.copytree(v1_dir(), path, ignore=shutil.ignore_patterns(".git"))
        os.chmod(path, 0o700)
        return path

    def stand_ins(self):
        real = sys.executable
        # "-m venv" makes an environment whose python skips pip and runs the
        # rest with the Python running these tests.
        self.tool("python3", f'''#!/bin/sh
if [ "$1" = -m ]; then
  for last; do :; done
  mkdir -p "$last/bin"
  cat > "$last/bin/python" <<'PY'
#!/bin/sh
case "$1" in */pip) echo "pip $*" >> "{self.calls}"; exit 0 ;; esac
exec "{real}" "$@"
PY
  chmod +x "$last/bin/python"
  exit 0
fi
case "$1" in */fetch_pip.py) touch "$4"; exit 0 ;; esac
case "$2" in
  *libopus*) [ -n "${{OPUS_PRESENT:-}}" ] || [ -e "$LD_LIBRARY_PATH/libopus.so.0" ]; exit $? ;;
  *"import sys, venv"*) exit 0 ;;
esac
exec "{real}" "$@"
''')
        self.tool("systemctl", f'''#!/bin/sh
echo "systemctl $*" >> "{self.calls}"
case "$*" in *daemon-reload*) [ -z "${{NO_RELOAD:-}}" ]; exit $? ;; esac
case "$*" in *is-active*) [ -n "${{BOT_ACTIVE:-}}" ]; exit $? ;; esac
''')
        self.tool("apt-get", '#!/bin/sh\n[ -z "${NO_APT:-}" ] && touch libopus0_1_amd64.deb\n')
        self.tool("dpkg-deb", '#!/bin/sh\nmkdir -p "$3/usr/lib/x" && touch "$3/usr/lib/x/libopus.so.0"\n')

    def tool(self, name, body):
        write(f"{self.root}/bin/{name}", body, 0o755)

    def setup_sh(self, backup=None, **extra):
        env = {**self.env, "OPUS_PRESENT": "1", **extra}
        return subprocess.run(
            ["bash", f"{self.deploy}/setup.sh", backup or self.backup], env=env,
            capture_output=True, text=True, timeout=120)

    def add_settings(self, text=SETTINGS, mode=0o600):
        write(f"{self.v1home}/bot.env", text, mode)

    def add_data(self):
        for name in DATA_FILES:
            write(f"{self.v1home}/data/{name}", BACKUP_DATA)

    def snapshot(self):
        data = f"{self.v1home}/data"
        return {n: read(f"{data}/{n}") for n in sorted(os.listdir(data))}

    def unit_path(self):
        return f"{self.home}/.config/systemd/user/zao-fractal-v1.service"

    def assertRefused(self, done, text):
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn("REFUSED", done.stderr)
        self.assertIn(text, done.stderr)


class SetupTests(Home):
    def test_refuses_without_settings_and_installs_no_service(self):
        self.assertRefused(self.setup_sh(), "settings file is missing")
        self.assertFalse(os.path.exists(self.unit_path()))

    def test_refuses_when_neither_home_nor_backup_has_the_data(self):
        self.add_settings()
        os.remove(f"{self.backup}/data/wallets.json")
        self.assertRefused(self.setup_sh(), "live data is missing")
        self.assertEqual(os.listdir(f"{self.v1home}/data"), [])

    def test_refuses_settings_others_can_read(self):
        self.add_settings(mode=0o644)
        self.add_data()
        self.assertRefused(self.setup_sh(), "others can read")

    def test_ready_then_safe_to_run_again(self):
        self.add_settings()
        self.add_data()
        before = self.snapshot()
        for _ in range(2):
            done = self.setup_sh()
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("systemctl --user enable --now zao-fractal-v1\n",
                          done.stdout)
            self.assertEqual(self.snapshot(), before)
        self.assertEqual(os.readlink(f"{self.v1home}/code/data"), "../data")
        self.assertEqual(os.stat(self.v1home).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(f"{self.v1home}/data").st_mode & 0o777, 0o700)
        self.assertFalse(os.path.exists(f"{self.v1home}/OLD-BOT-STOPPED"))
        calls = read(self.calls)
        installs = [c for c in calls.splitlines() if c.startswith("pip ")]
        self.assertEqual(len(installs), 1, "packages installed twice")
        for word in (" start", " enable", " restart"):
            self.assertNotIn(word, calls)

    def test_never_says_ready_when_systemd_does_not_reload(self):
        self.add_settings()
        self.add_data()
        done = self.setup_sh(NO_RELOAD="1")
        self.assertRefused(done, "systemd did not reload")
        self.assertNotIn("Ready", done.stdout)

    def test_refuses_a_backup_others_can_open(self):
        os.chmod(self.backup, 0o755)
        self.assertRefused(self.setup_sh(), "chmod 700")
        self.assertFalse(os.path.exists(f"{self.v1home}/code"))

    def test_refuses_while_the_bot_is_running(self):
        self.assertRefused(self.setup_sh(BOT_ACTIVE="1"), "the bot is running")

    def test_unpacks_opus_without_root_when_it_is_missing(self):
        self.add_settings()
        self.add_data()
        done = self.setup_sh(OPUS_PRESENT="")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(os.path.exists(f"{self.v1home}/lib/libopus.so.0"))

    def test_says_one_line_when_opus_cannot_be_had(self):
        self.assertRefused(self.setup_sh(OPUS_PRESENT="", NO_APT="1"),
                           "sudo apt install libopus0")


class BackupTests(Home):
    def setUp(self):
        super().setUp()
        self.add_settings()
        self.add_data()

    def installed(self):
        return tree(f"{self.v1home}/code")

    def test_copies_the_code_without_keys_website_or_data(self):
        before = tree(self.backup)
        done = self.setup_sh()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(tree(self.backup), before, "the backup changed")
        copied = []
        for folder, folders, names in os.walk(f"{self.v1home}/code"):
            copied += [os.path.relpath(os.path.join(folder, n),
                                       f"{self.v1home}/code") for n in names]
        self.assertEqual(sorted(copied),
                         [".env", "cogs/hello.py", "main.py", "requirements.txt"])
        self.assertEqual(os.readlink(f"{self.v1home}/code/.env"), "../bot.env")
        self.assertEqual(os.readlink(f"{self.v1home}/code/data"), "../data")
        self.assertNotIn("SECRET-IN-BACKUP", done.stdout + done.stderr)
        self.assertNotIn("OUTPUT-OF-THE-CODE", done.stdout + done.stderr)

    def test_finds_the_code_one_level_inside(self):
        shutil.rmtree(self.backup)
        self.make_backup("server-files")
        done = self.setup_sh()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("main.py", self.installed())

    def test_one_line_when_main_or_cogs_is_missing(self):
        for gone in ("main.py", "cogs"):
            shutil.rmtree(self.backup)
            self.make_backup()
            path = os.path.join(self.backup, gone)
            shutil.rmtree(path) if gone == "cogs" else os.remove(path)
            done = self.setup_sh()
            self.assertRefused(done, "main.py and cogs/")
            self.assertEqual(done.stderr.count("REFUSED"), 1)

    def test_names_the_command_that_clashes_and_keeps_the_old_code(self):
        self.assertEqual(self.setup_sh().returncode, 0)
        good = self.installed()
        write(f"{self.backup}/cogs/again.py",
              BACKUP_FILES["cogs/hello.py"].replace("Hello", "Again"))
        write(f"{self.backup}/main.py", BACKUP_FILES["main.py"]
              + "    await bot.load_extension('cogs.again')\n")
        done = self.setup_sh()
        self.assertRefused(done, "command 'hello' is registered twice")
        self.assertIn("cogs.again", done.stderr)
        self.assertEqual(self.installed(), good)

    def test_prints_the_difference_in_packages_and_installs_none(self):
        write(f"{self.backup}/requirements.txt",
              "discord.py==1.7.3\nnot-a-locked-package>=1\n"
              "git+https://SECRET-IN-BACKUP@example.invalid/x.git\n")
        done = self.setup_sh()
        self.assertRefused(done, "needs discord.py==1.7.3: the lock has")
        self.assertIn("needs not-a-locked-package>=1: not in the lock", done.stderr)
        self.assertIn("line 3 is not a plain package line", done.stderr)
        self.assertNotIn("SECRET-IN-BACKUP", done.stdout + done.stderr)
        self.assertFalse(os.path.exists(f"{self.v1home}/code"))
        installs = [c for c in read(self.calls).splitlines() if c.startswith("pip ")]
        self.assertEqual(len(installs), 1)
        self.assertIn("--require-hashes", installs[0])

    def test_load_check_cannot_read_the_settings_file(self):
        for attempt in (f"open({self.v1home + '/bot.env'!r}).read()\n",
                        "open('../bot.env').read()\n",
                        "open('.env').read()\n"):
            write(f"{self.backup}/main.py", attempt + BACKUP_FILES["main.py"])
            done = self.setup_sh()
            self.assertRefused(done, "cannot start")
        write(f"{self.backup}/main.py",
              f"import os\nassert os.environ['HOME'] != {self.home!r}\n"
              "assert not os.path.exists('.env')\n" + BACKUP_FILES["main.py"])
        done = self.setup_sh()
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_load_check_gets_no_real_key_and_no_network(self):
        write(f"{self.backup}/main.py",
              "import os, socket\n"
              "assert os.environ['DISCORD_TOKEN'] == 'not-a-real-token'\n"
              "assert 'SUPABASE_SERVICE_KEY' not in os.environ\n"
              "socket.create_connection(('example.invalid', 443))\n")
        done = self.setup_sh(SUPABASE_SERVICE_KEY="made-up-key")
        self.assertRefused(done, "network is blocked")

    def test_the_load_check_cannot_change_live_data(self):
        write(f"{self.backup}/main.py", BACKUP_FILES["main.py"]
              + "open('data/wallets.json', 'w').write('changed')\n")
        before = self.snapshot()
        done = self.setup_sh()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.snapshot(), before)

    def without_audio(self):
        """The archived main.py loads the Opus library on import, which the
        temporary HOME does not have. These tests are about the commands."""
        script = read(f"{self.deploy}/check_load.py")
        line = "    import main\n"
        self.assertIn(line, script)
        write(f"{self.deploy}/check_load.py", script.replace(
            line, "    import discord\n\n"
            "    discord.opus.load_opus = lambda name: None\n" + line))

    def test_the_archived_code_is_refused(self):
        self.without_audio()
        done = self.setup_sh(backup=self.archived_backup())
        self.assertRefused(done, "command 'about' is registered twice")
        self.assertFalse(os.path.exists(self.unit_path()))

    def test_red_control_without_the_load_check_bad_code_gets_in(self):
        """Proves the refusal above comes from the load check."""
        self.without_audio()
        script = read(f"{self.deploy}/check_load.py")
        line = "        asyncio.run(load(code_dir))\n"
        self.assertIn(line, script)
        write(f"{self.deploy}/check_load.py", script.replace(line, "        pass\n"))
        shutil.rmtree(f"{self.v1home}/data")
        done = self.setup_sh(backup=self.archived_backup())
        # The bad code is now in place; only the later data check stops setup.
        self.assertNotIn("cannot start", done.stderr)
        self.assertTrue(os.path.exists(f"{self.v1home}/code/cogs/hats.py"))


class DataCopyTests(Home):
    """The home starts with no data: setup takes it from the backup, once."""

    def setUp(self):
        super().setUp()
        self.add_settings()

    def other_backup(self):
        path = os.path.join(self.root, "other")
        shutil.copytree(self.backup, path)
        for name in DATA_FILES:
            write(f"{path}/data/{name}", '{"other": 1}')
        return path

    def test_first_copy(self):
        done = self.setup_sh()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.snapshot(), {n: BACKUP_DATA for n in DATA_FILES})

    def test_first_copy_from_one_level_inside(self):
        shutil.rmtree(self.backup)
        self.make_backup("server-files")
        self.assertEqual(self.setup_sh().returncode, 0)
        self.assertEqual(sorted(self.snapshot()), sorted(DATA_FILES))

    def test_a_practice_run_without_settings_leaves_no_data(self):
        os.remove(f"{self.v1home}/bot.env")
        self.assertRefused(self.setup_sh(), "settings file is missing")
        self.assertEqual(os.listdir(f"{self.v1home}/data"), [])

    def test_second_run_never_overwrites(self):
        self.assertEqual(self.setup_sh().returncode, 0)
        write(f"{self.v1home}/data/wallets.json", '{"server": 1}')
        write(f"{self.v1home}/logs/bot.log", "has run\n")
        done = self.setup_sh()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("kept the server's own data", done.stdout)
        self.assertEqual(self.snapshot()["wallets.json"], '{"server": 1}')

    def test_a_different_backup_before_the_first_start_is_refused(self):
        self.assertEqual(self.setup_sh().returncode, 0)
        before = self.snapshot()
        done = self.setup_sh(backup=self.other_backup())
        self.assertRefused(done, "already holds different data")
        self.assertEqual(self.snapshot(), before)

    def test_red_control_without_the_copy_there_is_no_data(self):
        """Proves the data above comes from the copy step."""
        script = read(f"{self.deploy}/setup.sh")
        line = '''"$VENV/bin/python" "$SRC/stage_code.py" data "$BACKUP" "$HOME_DIR"\n'''
        self.assertIn(line, script)
        write(f"{self.deploy}/setup.sh", script.replace(line, ""))
        self.assertRefused(self.setup_sh(), "live data is missing")


class GuardTests(Home):
    def setUp(self):
        super().setUp()
        self.add_settings()
        self.add_data()
        self.assertEqual(self.setup_sh().returncode, 0)

    def guard(self, start=True):
        args = [sys.executable, f"{self.v1home}/guard.py", self.v1home]
        return subprocess.run(args + (["--start"] if start else []),
                              env=self.env, capture_output=True, text=True)

    def mark(self, name="OLD-BOT-STOPPED"):
        write(f"{self.v1home}/{name}", "")

    def test_needs_the_marker(self):
        self.assertRefused(self.guard(), "Press Stop on the old panel")
        self.mark()
        self.assertEqual(self.guard().returncode, 0)

    def test_settings_must_be_private_and_complete(self):
        self.mark()
        os.chmod(f"{self.v1home}/bot.env", 0o640)
        self.assertRefused(self.guard(), "chmod 600")
        self.add_settings("DISCORD_TOKEN=your_discord_token_here\n")
        self.assertRefused(self.guard(), "DISCORD_TOKEN")
        self.add_settings("DISCORD_TOKEN=made-up-secret\n")
        done = self.guard()
        self.assertRefused(done, "SUPABASE_URL")
        self.assertNotIn("made-up-secret", done.stdout + done.stderr)

    def test_data_must_be_present_and_readable(self):
        self.mark()
        write(f"{self.v1home}/data/wallets.json", "{half")
        self.assertRefused(self.guard(), "not readable JSON")
        os.remove(f"{self.v1home}/data/wallets.json")
        self.assertRefused(self.guard(), "live data is missing")

    def test_votes_are_never_sent_to_the_placeholder(self):
        self.mark()
        base = SETTINGS.replace("WEB_WEBHOOK_URL=http://127.0.0.1:9/\n", "")
        for extra in ("", "WEB_WEBHOOK_URL=https://your-app.vercel.app/api/webhook\n"):
            self.add_settings(base + extra)
            self.assertRefused(self.guard(), "WEB_WEBHOOK_URL")

    def test_repo_data_ids_match_the_archived_code(self):
        for name, blob in REPO_DATA.items():
            with open(os.path.join(v1_dir(), "data", name), "rb") as handle:
                body = handle.read()
            got = hashlib.sha1(b"blob %d\0" % len(body) + body).hexdigest()
            self.assertEqual(got, blob, name)

    def test_the_repo_copy_needs_an_explicit_yes(self):
        self.mark()
        for name in DATA_FILES:
            shutil.copy(os.path.join(v1_dir(), "data", name),
                        f"{self.v1home}/data/{name}")
        self.assertRefused(self.guard(), "identical to the old copy")
        self.mark("ACCEPT-REPO-DATA")
        self.assertEqual(self.guard().returncode, 0)


class FilesTests(unittest.TestCase):
    def test_service_runs_the_guard_and_is_limited(self):
        unit = read(f"{DEPLOY}/zao-fractal-v1.service")
        for line in ("Restart=on-failure", "StartLimitBurst=5", "MemoryMax=768M",
                     "WantedBy=default.target"):
            self.assertIn(line + "\n", unit)
        self.assertRegex(unit, r"ExecStartPre=.*guard\.py .* --start\n")

    def test_launcher_logs_to_a_rotating_file(self):
        with tempfile.TemporaryDirectory() as home:
            shutil.copy(f"{DEPLOY}/launch.py", home)
            write(f"{home}/code/main.py",
                  "import logging\n"
                  "logging.basicConfig(level=logging.INFO)\n"
                  "logging.getLogger('bot').info('hello from main')\n")
            done = subprocess.run([sys.executable, f"{home}/launch.py"],
                                  capture_output=True, text=True)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("hello from main", read(f"{home}/logs/bot.log"))
            self.assertEqual(done.stderr, "")

    def test_pip_is_kept_only_when_the_checksum_matches(self):
        with tempfile.TemporaryDirectory() as temp:
            write(f"{temp}/wheel", "pretend wheel")
            good = hashlib.sha256(b"pretend wheel").hexdigest()
            for digest, expected in ((good, 0), ("0" * 64, 1)):
                dest = f"{temp}/out-{expected}"
                done = subprocess.run(
                    [sys.executable, f"{DEPLOY}/fetch_pip.py",
                     f"file://{temp}/wheel", digest, dest], capture_output=True)
                self.assertEqual(done.returncode, expected)
                self.assertEqual(os.path.exists(dest), expected == 0)

    def test_every_package_is_pinned_with_hashes(self):
        lock = read(f"{DEPLOY}/requirements.lock").replace("\\\n", " ")
        lines = [x for x in lock.split("\n") if x and not x.startswith("#")]
        self.assertGreater(len(lines), 40)
        for line in lines:
            self.assertRegex(line, r"^[A-Za-z0-9_.-]+==\S+\s+.*--hash=sha256:")


if __name__ == "__main__":
    unittest.main()
