"""The server home: start guard, setup.sh, launcher and service file.

Offline. Uses a temporary HOME, a tiny made-up stand-in for the v1 repo and
stand-ins for systemctl, apt and the Python environment. Needs python-dotenv.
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
from guard import DATA_FILES  # noqa: E402

SETTINGS = (
    "DISCORD_TOKEN=made-up\n"
    "SUPABASE_URL=https://example.invalid\n"
    "SUPABASE_SERVICE_KEY=made-up-key\n"
)


def write(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
    if mode is not None:
        os.chmod(path, mode)


def read(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


class Home(unittest.TestCase):
    """A temporary HOME with a stand-in v1 repo and a copy of the deploy folder."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = os.path.realpath(temp.name)
        self.home = os.path.join(self.root, "home")
        self.v1home = os.path.join(self.home, "zao-fractal-v1")
        self.calls = os.path.join(self.root, "calls")
        self.env = {
            "HOME": self.home,
            "PATH": f"{self.root}/bin:{os.environ['PATH']}",
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        os.makedirs(self.home)

        source = os.path.join(self.root, "stand-in")
        os.makedirs(source)
        write(f"{source}/main.py",
              "from utils import supabase_client\n"
              "class bot: pass\n"
              "async def load_extensions(): pass\n")
        write(f"{source}/utils/__init__.py", "")
        write(f"{source}/utils/supabase_client.py", "_client = None\n")
        for name in DATA_FILES:
            write(f"{source}/data/{name}", '{"old": "%s"}' % name)
        git = ["git", "-C", source, "-c", "user.name=t", "-c", "user.email=t@t",
               "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]
        for args in (["init", "--quiet"], ["add", "."],
                     ["commit", "--quiet", "-m", "stand-in"]):
            subprocess.run(git + args, check=True, env=self.env)
        pin = subprocess.run(git + ["rev-parse", "HEAD"], check=True, env=self.env,
                             capture_output=True, text=True).stdout.strip()
        self.source = source

        self.deploy = os.path.join(self.root, "deploy")
        shutil.copytree(DEPLOY, self.deploy,
                        ignore=shutil.ignore_patterns("tests", "__pycache__"))
        script = read(f"{self.deploy}/setup.sh")
        lines = [
            f"V1_REPO={source}" if line.startswith("V1_REPO=") else
            f"V1_COMMIT={pin}" if line.startswith("V1_COMMIT=") else line
            for line in script.split("\n")
        ]
        write(f"{self.deploy}/setup.sh", "\n".join(lines))
        self.stand_ins()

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
case "$*" in *is-active*) [ -n "${{BOT_ACTIVE:-}}" ]; exit $? ;; esac
''')
        self.tool("apt-get", '#!/bin/sh\n[ -z "${NO_APT:-}" ] && touch libopus0_1_amd64.deb\n')
        self.tool("dpkg-deb", '#!/bin/sh\nmkdir -p "$3/usr/lib/x" && touch "$3/usr/lib/x/libopus.so.0"\n')

    def tool(self, name, body):
        write(f"{self.root}/bin/{name}", body, 0o755)

    def setup_sh(self, **extra):
        env = {**self.env, "OPUS_PRESENT": "1", **extra}
        return subprocess.run(["bash", f"{self.deploy}/setup.sh"], env=env,
                              capture_output=True, text=True, timeout=120)

    def add_settings(self, text=SETTINGS, mode=0o600):
        write(f"{self.v1home}/bot.env", text, mode)

    def add_data(self):
        for name in DATA_FILES:
            write(f"{self.v1home}/data/{name}", '{"live": "%s"}' % name)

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

    def test_refuses_without_live_data_and_never_uses_the_repo_copy(self):
        self.add_settings()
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

    def test_refuses_while_the_bot_is_running(self):
        self.assertRefused(self.setup_sh(BOT_ACTIVE="1"), "the bot is running")

    def test_refuses_code_that_cannot_load(self):
        write(f"{self.deploy}/check_load.py",
              "import sys\n"
              "print('zao-fractal-v1: REFUSED: the v1 code cannot start',"
              " file=sys.stderr)\nsys.exit(1)\n")
        self.add_settings()
        self.add_data()
        self.assertRefused(self.setup_sh(), "do not stop the old bot")
        self.assertFalse(os.path.exists(self.unit_path()))

    def test_unpacks_opus_without_root_when_it_is_missing(self):
        self.add_settings()
        self.add_data()
        done = self.setup_sh(OPUS_PRESENT="")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(os.path.exists(f"{self.v1home}/lib/libopus.so.0"))

    def test_says_one_line_when_opus_cannot_be_had(self):
        self.assertRefused(self.setup_sh(OPUS_PRESENT="", NO_APT="1"),
                           "sudo apt install libopus0")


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

    def test_the_repo_copy_needs_an_explicit_yes(self):
        self.mark()
        for name in DATA_FILES:
            shutil.copy(f"{self.source}/data/{name}", f"{self.v1home}/data/{name}")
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
