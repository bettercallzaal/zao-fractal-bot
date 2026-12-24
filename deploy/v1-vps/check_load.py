"""Prove the bot's code can load before anyone stops the old bot.

usage: check_load.py CODE_DIR

Loads every extension with a fake token and a fake database. It never logs in
to Discord and never touches the database.
"""

import asyncio
import os
import sys

sys.dont_write_bytecode = True


async def load(code_dir):
    os.chdir(code_dir)
    sys.path.insert(0, code_dir)
    os.environ["DISCORD_TOKEN"] = "not-a-real-token"
    import utils.supabase_client

    utils.supabase_client._client = object()
    import main

    async def never_ready():
        await asyncio.Event().wait()

    main.bot.wait_until_ready = never_ready
    await main.load_extensions()


if __name__ == "__main__":
    try:
        asyncio.run(load(os.path.abspath(sys.argv[1])))
    except Exception as error:
        reason = str(error).splitlines()[0] if str(error) else type(error).__name__
        print(f"zao-fractal-v1: REFUSED: the v1 code cannot start: {reason}",
              file=sys.stderr)
        sys.exit(1)
    # Skip task cleanup: some of v1's loops are still waiting for a login.
    sys.stdout.flush()
    os._exit(0)
