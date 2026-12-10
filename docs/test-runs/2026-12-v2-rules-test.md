# v2 rules test run, December 2026 (ORD-1975)

Written 2026-12-08. A 15-20 minute test of two rules from Zaal's 2026-12-08
review, on the v2 bot, in a non-live channel, with Zaal's fractal.

- R1: a rank passes at half of the voters, threshold = ceil(n/2).
- R2: whoever reaches the threshold first wins the rank. The bot locks the rank
  at that vote and records the vote order.
- R3: camera-on is tracked per member for the whole session (on the entire time
  they were present, yes or no, plus seconds on and off).

Nothing is minted or executed onchain. v2 does not submit onchain at all. The
Respect shown at the end is the saved score only. R3 changes no Respect
scoring: the 2x camera bonus is a proposal the fractal must vote on first, and
this run only collects the numbers for that vote.

## Default is unchanged

The bot plays the strict majority rule (floor(n/2)+1, everyone votes, no tie
break) unless `VOTE_RULE=half_first` is set. Without that variable nothing in
this test run is active. R3 is a read-only report and has no switch.

## Who does what

Zaal's hand (an agent cannot and must not do these):

- the separate v2 Discord token (never v1's token, never a second poller on one
  token), entered through the panel or `/secret`, never pasted in chat
- the host panel: upload, environment, start and stop
- the Supabase migrations, including `0007`
- inviting the v2 application to the server and choosing the test channel

An agent can: run the read-only camera report command below, and read the vote
log file once Zaal says the run is done.

## Prerequisites (from docs/deploy/v2-safe-deploy-plan.md)

1. Phase 1 done: migrations `0001` to `0007` all present in the Supabase project
   (re-run the Phase 0 read-only check to confirm). `0007` is required: it makes
   a double-recorded session a database error.
2. Phase 2 done: the v2 bot is its own Discord application with its own token.
   v1 (`fractalbotapril2026`) keeps its token and keeps running the weekly game.
3. Deploy per `bot-hosting-runbook.md` sections 2 to 5 with
   `BOT_INSTANCE_NAME=zao-agent-prod`, `ENABLE_COMMAND_API` off,
   `DISCORD_GUILD_ID` set.
4. A non-live test thread in a private channel, and a test voice channel. Do not
   run this during a live fractal session, and do not run `/start` on v2 in the
   live thread.

## Environment for the run

Set in the panel, in addition to the usual variables:

```
VOTE_RULE=half_first
FRACTAL_VOICE_CHANNEL_IDS=<the test voice channel id>
```

Restart the v2 bot after setting them. `FRACTAL_VOICE_CHANNEL_IDS` limits camera
tracking to the test voice channel (empty tracks every voice channel).

A typo in the value (for example `VOTE_RULE=half`) falls back to the default
rule, strict_majority, and the bot log shows a warning naming the bad value.
Votes keep working, but the test is then NOT on half_first: before round 1,
check the log has no VOTE_RULE warning.

## Script (15-20 minutes)

Use 4 voters first (people present in the voice channel), then 6 if you have
them. Write down the clock time when you start and when you finish; you need
both for the camera report.

1. Minute 0. Everyone joins the test voice channel. Decide beforehand who keeps
   their camera on the whole time (call them Always), who turns it off for a
   minute (Toggler), and who joins with it off and turns it on later (Late).
2. Minute 1. A facilitator runs `/start meeting:<n>` in the test thread. Note
   the "votes needed" shown, if any.
3. Round 1, R1 check (about 3 min). Vote so one candidate ends with exactly
   ceil(n/2) votes and the rest of the group has NOT voted yet. With 4 voters
   that is 2 votes; with 6 it is 3.
   Expect: the rank locks the moment the half-th vote lands, without waiting for
   the others, and the bot announces the level winner.
4. Round 2, R2 race (about 5 min). Set up a split: two candidates, A and B, each
   one vote short of half. Then have the vote for A and the vote for B land one
   after the other, a few seconds apart, A first.
   Expect: A wins. B reaching half afterward changes nothing, because the rank
   is already locked and the next round has started with an empty tally.
   Repeat once with B first to confirm it is arrival order and not the name.
5. Round 3, vote change (about 3 min). One voter changes their vote. Expect the
   log to show both casts in order, and the lock to happen only when a candidate
   actually reaches half.
6. Minute 5-15. Finish the game, with Toggler turning the camera off for about
   a minute and back on, and Late turning it on a few minutes in. One person
   leaves and rejoins with the camera off.
7. Final minute. Everyone leaves the voice channel. Note the end time.

## What to check for each rule

R1. Thresholds the bot should use under half_first: 2 voters: 1, 3: 2, 4: 2,
5: 3, 6: 3, 7: 4, 8: 4. Under the default they are 2, 2, 3, 3, 4, 4, 5.

R2. Every locked rank has one line in the vote log. The winner must be the
candidate whose vote count reached half first in the log order. The log stops at
the locking vote, so a rival who reaches half only later never appears in it.

R3. The report must say "yes" only for someone whose camera was on every second
they were present.

## Reading the vote log

Where: `state/logs/vote-log-<sessionId>.jsonl` in the bot's working directory on
the host (one JSON line per locked rank), and the same line is printed in the
bot's console as `voteLog: {...}`. The file is on the host, so Zaal or whoever
has panel file access reads it. It is not in the database (no migration was
added), and it is ignored by git.

Each line:

```
{"sessionId":"...","level":6,"lockedFor":"<winner discord id>",
 "votes":[{"index":1,"voterDiscordId":"...","candidateDiscordId":"...","at":"ISO time"}, ...]}
```

`index` is the arrival order within the round. Count votes per candidate going
down the list: the first candidate to reach ceil(n/2) is `lockedFor`, and it is
always the last entry's candidate. If you see a different candidate reach half
earlier in the list than `lockedFor`, that is a bug: report it.

A restart of the bot mid-round loses the in-memory partial log for that round
(the votes themselves are in the database). Do not restart during the run.

## Reading the camera report

Read-only. From the repo root on any machine that has the Supabase variables
(`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`) set in its own environment:

```
npx tsx scripts/camera-report.ts <start ISO time> <end ISO time> [voice channel id]
```

Use the start and end times you wrote down, in UTC, for example
`2026-12-09T00:00:00Z`. Output is one row per member who was present:

```
discord_id  present_s  camera_on_s  camera_off_s  whole_session
```

`whole_session` is `yes` only when camera_off_s is 0. Compare with who you
planned as Always (yes), Toggler (no, about 60 off) and Late (no).

Limits to know: it reads the existing `discord_bot_events` log, so it is only as
good as the voice tracker, which needs the bot to be running and able to see the
voice channel before people join. Someone already in the channel before the bot
started is not seen until their next state change. A member whose Discord client
does not report camera state shows as camera off.

## Turning it back off

1. Remove `VOTE_RULE` from the panel environment (or set it to
   `strict_majority`) and restart. The bot is back on the strict majority rule.
2. Remove `FRACTAL_VOICE_CHANNEL_IDS` if you set it only for this test.
3. The vote log files can be deleted from `state/logs/` once read.
4. The test session rows stay in `fractal_sessions`; they were run in a
   non-live thread. Flag them as test data by hand if you build awards from that
   table, and do not build an award from them.
5. If anything looks wrong at any point, stop the v2 server in the panel. v1 is
   untouched.

## What this run does not do

- It does not change Respect scoring or award the camera bonus. The 2x camera
  proposal needs the fractal's vote first.
- It does not change the in-Discord voting text. The prompt still says a round
  resolves once everyone has voted; under half_first it locks earlier, which is
  the thing being tested.
- It does not decide whether `half_first` becomes the default. That is a later
  ruling by Zaal, and it reverses the 2026-09-01 "no tie break" ruling.
