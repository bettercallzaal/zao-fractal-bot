# Moving the fractal bot to the new server

**One backup counts: the one you take after pressing Stop.** A copy taken
before that is only a spare.

**Never let the bot run in two places. Every vote could count twice.**

## Before Monday

1. Download a spare backup from the old panel. Put it on the new server and
   unpack it, for example into `~/spare`.
2. On the new server:
   `git clone https://github.com/bettercallzaal/zao-fractal-bot`
3. `bash zao-fractal-bot/deploy/v1-vps/setup.sh ~/spare`
4. Good result: it stops at `the settings file is missing`.
5. Any other `REFUSED` line: get help, and keep using the old bot. Do not press
   Stop.

## Monday December 28, 6 PM Eastern

1. Run the fractal on the old bot. Wait until it is finished.
2. Press **Stop** on the old panel. Check the bot shows offline in Discord.
3. Download the backup. **This is the one that counts.**
4. Put it on the new server yourself and unpack it into `~/final`. Never send
   it in chat or put it on GitHub.
5. Copy the six `.json` files from its `data` folder into
   `~/zao-fractal-v1/data/`
6. Make `~/zao-fractal-v1/bot.env` (names below), then:
   `chmod 600 ~/zao-fractal-v1/bot.env`
7. `bash zao-fractal-bot/deploy/v1-vps/setup.sh ~/final` and wait for `Ready`.
8. Make the marker, your word that the old bot is stopped:
   `touch ~/zao-fractal-v1/OLD-BOT-STOPPED`
9. Start: `systemctl --user enable --now zao-fractal-v1`
10. In #fractal-bot, someone runs `/timer` once. One answer means done.

## What bot.env needs

One `NAME=value` per line. Copy every line the old panel has. These must be
there:

- `DISCORD_TOKEN` (the bot's key)
- `SUPABASE_URL` (the database address)
- `SUPABASE_SERVICE_KEY` (the database key)
- `WEB_WEBHOOK_URL` (where votes are reported). Without it, votes are sent to a
  placeholder address. No dashboard? Use `http://127.0.0.1:9/`, which sends
  them nowhere.

## If you cannot press Stop

Wait until the panel is wiped on January 1. Download the backup after the
fractal and before that day, then do steps 4 to 10.

## If something is wrong

- What happened:
  `journalctl --user -u zao-fractal-v1 -n 30` and
  `tail -n 30 ~/zao-fractal-v1/logs/bot.log`
- It gave up after several tries:
  `systemctl --user reset-failed zao-fractal-v1`, fix the cause, then start.
- Every data file identical to the old copy: check you copied from the panel
  backup, not from GitHub. If they are from the backup:
  `touch ~/zao-fractal-v1/ACCEPT-REPO-DATA`

## Going back to the old bot (before January 1 only)

1. `systemctl --user disable --now zao-fractal-v1`
2. `rm ~/zao-fractal-v1/OLD-BOT-STOPPED`
3. Check the bot shows offline in Discord.
4. Press Start on the old panel.
