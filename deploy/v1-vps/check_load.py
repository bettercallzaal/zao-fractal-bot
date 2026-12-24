"""Prove the bot's code can load before anyone stops the old bot.

usage: check_load.py CODE_DIR SETTINGS_FILE

setup.sh runs it on a throwaway copy of the code with no key file, an empty
environment and a temporary HOME.

Loads every extension with a fake token and a fake database. The code's own
output is thrown away, so only the verdict is shown.
"""

import asyncio
import os
import signal
import socket
import sys

sys.dont_write_bytecode = True


def blocked(*args, **kwargs):
    raise OSError("network is blocked during the load check")


async def load(code_dir):
    os.chdir(code_dir)
    sys.path.insert(0, code_dir)

    import dotenv

    dotenv.load_dotenv = lambda *args, **kwargs: False
    try:
        import utils.supabase_client
    except ImportError:
        pass
    else:
        utils.supabase_client._client = object()
    import main

    async def never_ready():
        await asyncio.Event().wait()

    main.bot.wait_until_ready = never_ready
    await main.load_extensions()


def explain(error):
    from discord import app_commands
    from discord.ext import commands

    cause = getattr(error, "original", error)
    where = getattr(error, "name", None)
    clash = (app_commands.CommandAlreadyRegistered, commands.CommandRegistrationError)
    if isinstance(cause, clash):
        part = f" (while loading {where})" if isinstance(error, commands.ExtensionError) else ""
        return f"command '{cause.name}' is registered twice{part}."
    lines = str(error).splitlines()
    return f"{type(error).__name__}: {lines[0][:200] if lines else ''}"


# This is not a sandbox: it does not block network use or file reads by other
# programs the code starts, or by compiled extensions that bypass Python.
def guard_settings(path):
    secret = os.path.realpath(path)

    def refuse_open(event, args):
        if event == "open" and isinstance(args[0], (str, bytes)):
            if os.path.realpath(os.fsdecode(args[0])) == secret:
                raise PermissionError("the settings file is closed during the load check")

    sys.addaudithook(refuse_open)


def main(code_dir, settings):
    keep = {k: os.environ[k] for k in ("PATH", "HOME", "LD_LIBRARY_PATH") if k in os.environ}
    os.environ.clear()
    os.environ.update(keep, DISCORD_TOKEN="not-a-real-token")
    socket.socket.connect = socket.socket.connect_ex = blocked
    socket.getaddrinfo = socket.create_connection = blocked
    guard_settings(settings)

    verdict = os.fdopen(os.dup(2), "w")
    quiet = os.open(os.devnull, os.O_WRONLY)
    os.dup2(quiet, 1)
    os.dup2(quiet, 2)

    def say(reason):
        print(f"zao-fractal-v1: REFUSED: the backup's code cannot start: {reason}",
              file=verdict, flush=True)

    def too_slow(*_):
        say("it did not finish loading within 60 seconds.")
        os._exit(1)

    signal.signal(signal.SIGALRM, too_slow)
    signal.alarm(60)
    try:
        asyncio.run(load(code_dir))
    except BaseException as error:  # also a sys.exit() inside the code
        say(explain(error))
        os._exit(1)
    # Skip task cleanup: some loops are still waiting for a login.
    os._exit(0)


if __name__ == "__main__":
    main(os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]))
