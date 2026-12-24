"""Run v1's main.py with a small rotating log file.

v1 calls logging.basicConfig(), which does nothing once a handler exists, so
setting one up here first sends its log to logs/bot.log (at most about 8 MB).
"""

import logging
import logging.handlers
import os
import runpy
import sys

HOME_DIR = os.path.dirname(os.path.abspath(__file__))
CODE_DIR = os.path.join(HOME_DIR, "code")


def main():
    log_dir = os.path.join(HOME_DIR, "logs")
    os.makedirs(log_dir, mode=0o700, exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(
        os.path.join(log_dir, "bot.log"), maxBytes=2_000_000, backupCount=3
    )
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=[handler],
    )
    os.chdir(CODE_DIR)
    sys.path.insert(0, CODE_DIR)
    try:
        runpy.run_path(os.path.join(CODE_DIR, "main.py"), run_name="__main__")
    except Exception:
        logging.getLogger("bot").exception("the bot crashed")
        raise


if __name__ == "__main__":
    main()
