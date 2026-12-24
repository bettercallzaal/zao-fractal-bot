# Moving the fractal bot to the new server

**Never let the bot run in two places. Every vote could count twice.**

**Today this cannot be finished.** The copy of the old bot on GitHub does not
start (two parts both add the `/about` command). Setup says so and refuses. Do
not press Stop on the old panel until setup says `Ready`.

## Before Monday

1. On the new server, run:
   `git clone https://github.com/bettercallzaal/zao-fractal-bot`
2. Then: `bash zao-fractal-bot/deploy/v1-vps/setup.sh`
3. Good result: it stops at `the settings file is missing`.
4. If it says `the v1 code cannot start`, stop here and get help. Keep using the
   old bot.

## Monday December 28, 6 PM Eastern

1. Run the fractal on the old bot, as usual. Wait until it is finished.
2. Download a backup from the old panel: everything, including the settings.
   This is your safety copy.
3. Press **Stop** on the old panel. Check the bot shows offline in Discord.
4. Download the backup again. Use this second one, so no votes are missing.
5. Put the files on the new server yourself. Never send them in chat or put
   them on GitHub.
   - The six `.json` files from `data` go in `~/zao-fractal-v1/data/`
   - The settings go in `~/zao-fractal-v1/bot.env`, one `NAME=value` per line.
     Copy every line the old panel has. It needs at least `DISCORD_TOKEN`,
     `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`.
6. Run: `chmod 600 ~/zao-fractal-v1/bot.env`
7. Run setup again (step 2 above). Wait for `Ready`.
8. Make the marker. This is your word that the old bot is stopped:
   `touch ~/zao-fractal-v1/OLD-BOT-STOPPED`
9. Start: `systemctl --user enable --now zao-fractal-v1`
10. In #fractal-bot, someone runs `/timer` once. If it answers once, you are done.

## If you cannot press Stop

Download the backup after the fractal and before January 1. Then wait until the
panel is wiped on January 1. Only then do steps 5 to 10.

## If something is wrong

- What happened:
  `journalctl --user -u zao-fractal-v1 -n 30` and
  `tail -n 30 ~/zao-fractal-v1/logs/bot.log`
- It gave up after several tries:
  `systemctl --user reset-failed zao-fractal-v1`, fix the cause, then start.
- Setup says every data file is identical to the old copy: check you copied from
  the panel backup, not from GitHub. If they really are from the backup:
  `touch ~/zao-fractal-v1/ACCEPT-REPO-DATA`

## Going back to the old bot (before January 1 only)

1. `systemctl --user disable --now zao-fractal-v1`
2. `rm ~/zao-fractal-v1/OLD-BOT-STOPPED`
3. Check the bot shows offline in Discord.
4. Press Start on the old panel.
