# Moving the fractal bot to the new server

**One backup counts: the one you take after pressing Stop.** A copy taken
before that is only a spare.

**Never let the bot run in two places. Every vote could count twice.**

Where you see `USER@SERVER`, type your own server login. **[computer]** and
**[phone]** say what you need for a step.

## Before Monday (practice with a spare)

1. **[computer]** Download a backup from the old panel. Name it `spare.zip`.
2. **[computer]** Upload it, then log in:
   `scp ~/Downloads/spare.zip USER@SERVER:`
   `ssh USER@SERVER`
3. **[computer]** On the server:
   `chmod 600 spare.zip`
   `python3 -m zipfile -e spare.zip spare`
   `chmod 700 spare`
4. **[computer]** `git clone https://github.com/bettercallzaal/zao-fractal-bot`
5. **[computer]** `bash zao-fractal-bot/deploy/v1-vps/setup.sh ~/spare`
6. Good result: it stops at `the settings file is missing`. Any other `REFUSED`
   line: get help, keep the old bot, do not press Stop.

If your backup ends in `.tar.gz`, use that name, and unpack with:
`mkdir spare && tar -xzf spare.tar.gz -C spare`

## Monday December 28, 6 PM Eastern

1. **[phone]** Run the fractal on the old bot. Wait until it is finished.
2. **[computer]** Press **Stop** on the old panel. **[phone]** Check the bot
   shows offline in Discord.
3. **[computer]** Download the backup. Name it `final.zip`. **This one counts.**
4. **[computer]** `scp ~/Downloads/final.zip USER@SERVER:`
   then `ssh USER@SERVER`
5. **[computer]** On the server:
   `chmod 600 final.zip`
   `python3 -m zipfile -e final.zip final`
   `chmod 700 final`
6. **[computer]** Make the settings file:
   `nano ~/zao-fractal-v1/bot.env`
   Paste the lines (see below). Save: Ctrl+O, then Enter. Leave: Ctrl+X.
   Then: `chmod 600 ~/zao-fractal-v1/bot.env`
7. **[computer]** `bash zao-fractal-bot/deploy/v1-vps/setup.sh ~/final`
   It copies the data for you. Wait for `Ready`.
8. **[computer]** Your word that the old bot is stopped:
   `touch ~/zao-fractal-v1/OLD-BOT-STOPPED`
9. **[computer]** Start: `systemctl --user enable --now zao-fractal-v1`
10. **[phone]** In #fractal-bot, someone runs `/timer` once. One answer: done.

Never send a backup or the settings in chat, and never put them on GitHub.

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

- Download the backup after the fractal and **before** the panel is wiped on
  January 1.
- You may do steps 4 to 7 early.
- Do steps 8 to 10 **only after** the panel is wiped on January 1 **and**
  Discord shows the bot offline.

## If something is wrong

- What happened:
  `journalctl --user -u zao-fractal-v1 -n 30` and
  `tail -n 30 ~/zao-fractal-v1/logs/bot.log`
- It gave up after several tries:
  `systemctl --user reset-failed zao-fractal-v1`, fix the cause, then start.
- "Already holds different data": the server has data from another backup. Run
  the `mv` line it shows, then setup again.
- "Identical to the old copy": check the backup came from the panel, not GitHub.
  If it did: `touch ~/zao-fractal-v1/ACCEPT-REPO-DATA`

## Going back to the old bot (before January 1 only)

1. `systemctl --user disable --now zao-fractal-v1`
2. `rm ~/zao-fractal-v1/OLD-BOT-STOPPED`
3. Check the bot shows offline in Discord.
4. Press Start on the old panel.
