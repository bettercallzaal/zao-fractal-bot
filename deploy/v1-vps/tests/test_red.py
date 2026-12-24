"""Red controls: break v1 in a temporary copy and require the tests to fail."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from v1source import v1_dir  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))

# (file, original text, broken text, tests that must now fail)
BREAKS = {
    "a repeat vote counts twice": (
        "cogs/fractal/group.py",
        "self.votes[voter.id] = candidate.id",
        "self.votes[(voter.id, len(self.votes))] = candidate.id",
        "test_v1.VoteTests",
    ),
    "one vote too few wins": (
        "cogs/fractal/group.py",
        "if max_votes >= threshold:",
        "if max_votes >= max(1, threshold - 1):",
        "test_v1.VoteTests",
    ),
    "no overtime": (
        "cogs/timer.py",
        "self.overtime_seconds = 45",
        "self.overtime_seconds = 0",
        "test_v1.TimerTests",
    ),
    "pause does nothing": (
        "cogs/timer.py",
        "if self.paused or self.is_done:\n            return\n        self.paused = True",
        "if True:\n            return\n        self.paused = True",
        "test_v1.TimerTests",
    ),
    "a command disappears": (
        "cogs/timer.py",
        'name="timer_add",',
        'name="timer_more",',
        "test_v1.CommandTests",
    ),
}


class RedControls(unittest.TestCase):
    def test_each_break_is_caught(self):
        source = v1_dir()
        for label, (path, old, new, target) in BREAKS.items():
            with self.subTest(label), tempfile.TemporaryDirectory() as temp:
                copy = os.path.join(temp, "v1")
                shutil.copytree(source, copy, symlinks=True,
                                ignore=shutil.ignore_patterns(".git", "data", ".env"))
                with open(os.path.join(copy, path), encoding="utf-8") as handle:
                    text = handle.read()
                self.assertIn(old, text, "the text to break is gone")
                with open(os.path.join(copy, path), "w", encoding="utf-8") as handle:
                    handle.write(text.replace(old, new, 1))
                done = subprocess.run(
                    [sys.executable, "-m", "unittest", target], cwd=HERE,
                    env={**os.environ, "V1_DIR": copy},
                    capture_output=True, text=True, timeout=120,
                )
                self.assertNotEqual(done.returncode, 0, "the tests stayed green")
                self.assertIn("AssertionError", done.stderr)


if __name__ == "__main__":
    unittest.main()
