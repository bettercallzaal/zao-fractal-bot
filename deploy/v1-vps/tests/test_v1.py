"""v1 behaviour on made-up data. No Discord, no database, no network.

Run with the environment setup.sh builds (or one made from requirements.lock).
"""

import asyncio
import os
import socket
import subprocess
import sys
import types
import unittest
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from v1source import DEPLOY, v1_dir  # noqa: E402

V1 = v1_dir()
sys.path.insert(0, V1)


def _no_network(sock, address):
    raise AssertionError(f"a test tried to open a network connection: {address}")


socket.socket.connect = _no_network
os.environ["DISCORD_TOKEN"] = "not-a-real-token"
for name in ("BOT_PRIVATE_KEY", "LEVEL_6_ROLE_ID", "SUPABASE_URL",
             "SUPABASE_SERVICE_KEY"):
    os.environ.pop(name, None)

import discord  # noqa: E402
from discord.ext import commands  # noqa: E402

# main.py loads the system Opus library at import; tests never play audio.
discord.opus.load_opus = lambda name: None

import utils.supabase_client  # noqa: E402
from utils.web_integration import web_integration  # noqa: E402


class FakeQuery:
    def __init__(self, database, table):
        self.database, self.table, self.row = database, table, None

    def insert(self, row):
        self.database.inserts.append((self.table, row))
        self.row = row
        return self

    def __getattr__(self, name):
        return lambda *args, **kwargs: self

    def execute(self):
        data = [{"id": 1}] if self.row is not None else []
        return types.SimpleNamespace(data=data, count=0)


class FakeDatabase:
    def __init__(self):
        self.inserts = []

    def table(self, name):
        return FakeQuery(self, name)


DATABASE = FakeDatabase()
utils.supabase_client._client = DATABASE


async def _no_webhook(*args, **kwargs):
    return True


web_integration.send_webhook = _no_webhook

from cogs import timer as timer_module  # noqa: E402
from cogs.fractal.group import FractalGroup  # noqa: E402

COMMANDS = """
about admin_add_member admin_change_facilitator admin_cleanup
admin_close_proposal admin_declare_winner admin_delete_proposal
admin_end_fractal admin_export_data admin_force_round admin_fractal_stats
admin_hat_roles admin_link_farcaster admin_link_hat admin_list_fractals
admin_lock_wallets admin_lookup admin_match_all admin_pause_fractal
admin_recover_proposals admin_refresh_intros admin_register
admin_remove_member admin_reopen_proposal admin_reset_votes
admin_reset_waiting_room admin_restart_fractal admin_resume_fractal
admin_server_stats admin_set_snapshot_space admin_sync_hats admin_unlink_hat
admin_wallets cancel_event claimhat edit_event endgroup events groupwallets
guide hat hats history intro leaderboard link_farcaster myhats mystats
proposal proposals propose randomize rankings register schedule snapshot
status timer timer_add wallet zaofractal
""".split()


async def _never_ready():
    await asyncio.Event().wait()


class CommandTests(unittest.IsolatedAsyncioTestCase):
    async def test_every_cog_registers_its_commands(self):
        """One fresh bot per cog, because together they collide (see below)."""
        modules = sorted(
            f"cogs.{f[:-3]}" for f in os.listdir(os.path.join(V1, "cogs"))
            if f.endswith(".py")
        ) + ["cogs.fractal"]
        names = set()
        for module in modules:
            bot = commands.Bot(command_prefix="!", intents=discord.Intents.default())
            bot.wait_until_ready = _never_ready
            await bot.load_extension(module)
            names.update(c.name for c in bot.tree.get_commands())
            await bot.unload_extension(module)
        self.assertEqual(sorted(names), sorted(COMMANDS))
        self.assertEqual(len(names), 61)


class StartupTests(unittest.TestCase):
    # v1 bug at the pinned commit: BaseCog defines /about, so the second cog
    # that inherits it cannot be added. Remove this mark when the pin moves to
    # code that starts.
    @unittest.expectedFailure
    def test_the_whole_bot_loads(self):
        done = subprocess.run(
            [sys.executable, os.path.join(DEPLOY, "check_load.py"), V1],
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(done.returncode, 0, done.stderr[-300:])


class Member:
    def __init__(self, number):
        self.id = number
        self.display_name = self.name = f"member{number}"
        self.mention = f"<@{number}>"
        self.bot = False


class Channel:
    """Records what the bot would have posted."""

    def __init__(self):
        self.sent = []

    async def send(self, content=None, **kwargs):
        self.sent.append((content, kwargs))
        return Message()


class Message:
    async def edit(self, **kwargs):
        pass

    async def delete(self):
        pass


def make_group(size):
    members = [Member(i) for i in range(1, size + 1)]
    thread = Channel()
    thread.name, thread.id, thread.mention = "Fractal 1 - Group 1", 10, "<#10>"
    thread.guild = types.SimpleNamespace(
        id=20, text_channels=[], system_channel=None, voice_client=None,
        get_channel=lambda _: None, get_role=lambda _: None,
    )
    from cogs.history import FractalHistory

    bot = types.SimpleNamespace(
        fractal_history=FractalHistory(), wallet_registry=None,
        get_channel=lambda _: None,
    )
    cog = types.SimpleNamespace(bot=bot, active_groups={thread.id: None})
    return FractalGroup(thread, members, members[0], cog), members


class VoteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        DATABASE.inserts.clear()

    async def test_half_the_group_rounded_up_wins_a_level(self):
        for size, needed in ((2, 1), (3, 2), (4, 2), (5, 3), (6, 3)):
            group, members = make_group(size)
            await group.start_new_round()
            target = members[-1]
            for voter in members[: needed - 1]:
                await group.process_vote(voter, target)
            self.assertEqual(group.winners, {}, f"size {size}: won too early")
            await group.process_vote(members[needed - 1], target)
            self.assertIs(group.winners.get(6), target, f"size {size}")

    async def test_voting_again_or_changing_never_counts_twice(self):
        group, members = make_group(5)
        first, second = members[3], members[4]
        await group.start_new_round()
        for _ in range(3):
            await group.process_vote(members[0], first)
        self.assertEqual(group.winners, {})
        self.assertEqual(group.votes, {members[0].id: first.id})
        await group.process_vote(members[0], second)
        self.assertEqual(group.votes, {members[0].id: second.id})
        await group.process_vote(members[1], first)
        self.assertEqual(group.winners, {})

    async def test_a_full_game_records_each_member_once(self):
        group, members = make_group(4)
        await group.start_new_round()
        for target in members[:3]:
            for voter in members[:2]:
                await group.process_vote(voter, target)
        scores = [row for table, row in DATABASE.inserts if table == "fractal_scores"]
        self.assertEqual(len(scores), 1)
        self.assertEqual(
            [(r["discord_id"], r["level"], r["respect_points"]) for r in scores[0]],
            [("1", 6, 110), ("2", 5, 68), ("3", 4, 42), ("4", 3, 26)],
        )


class Clock:
    """Virtual time for the timer: sleep() waits until run() reaches it."""

    def __init__(self):
        self.now, self.waiting = 0, []

    def time(self):
        return 1_000_000 + self.now

    async def sleep(self, seconds):
        done = asyncio.get_running_loop().create_future()
        self.waiting.append((self.now + max(seconds, 0), done))
        await done

    async def run(self, until):
        while True:
            for _ in range(20):
                await asyncio.sleep(0)
            due = [w for w in self.waiting if w[0] <= until and not w[1].done()]
            if not due:
                self.now = until
                return
            wake, done = min(due, key=lambda w: w[0])
            self.now = max(self.now, wake)
            done.set_result(None)


class TimerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.clock = Clock()
        fake_asyncio = types.SimpleNamespace(
            sleep=self.clock.sleep, create_task=asyncio.create_task,
            Task=asyncio.Task,
        )
        for patcher in (
            mock.patch.object(timer_module, "asyncio", fake_asyncio),
            mock.patch.object(timer_module, "time",
                              types.SimpleNamespace(time=self.clock.time)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.channel = Channel()
        self.members = [Member(1), Member(2), Member(3)]

    async def start(self, minutes):
        timer = timer_module.PresentationTimer(
            self.channel, list(self.members), minutes, self.members[0]
        )
        await timer.start()
        self.addAsyncCleanup(timer.stop)
        return timer

    def said(self, text):
        return sum(1 for content, _ in self.channel.sent if content and text in content)

    async def test_warnings_overtime_then_next_speaker(self):
        timer = await self.start(2)
        await self.clock.run(59)
        self.assertEqual(self.said("1 minute remaining"), 0)
        await self.clock.run(60)
        self.assertEqual(self.said("1 minute remaining"), 1)
        await self.clock.run(90)
        self.assertEqual(self.said("30 seconds!"), 1)
        await self.clock.run(120)
        self.assertEqual(self.said("time is up"), 1)
        await self.clock.run(164)
        self.assertEqual(timer.current_index, 0)
        await self.clock.run(165)
        self.assertEqual(timer.current_index, 1)

    async def test_ends_after_every_speaker(self):
        timer = await self.start(1)
        await self.clock.run(3 * 105)
        self.assertTrue(timer.is_done)
        self.assertEqual(self.said("All presentations complete"), 1)

    async def test_pause_holds_the_time_and_resume_continues(self):
        timer = await self.start(1)
        await self.clock.run(20)
        await timer.pause()
        await self.clock.run(500)
        self.assertEqual(timer.current_index, 0)
        self.assertEqual(self.said("time is up"), 0)
        await timer.resume()
        await self.clock.run(539)
        self.assertEqual(self.said("time is up"), 0)
        await self.clock.run(540)
        self.assertEqual(self.said("time is up"), 1)

    async def test_come_back_speaker_presents_last(self):
        timer = await self.start(1)
        await timer.skip_come_back()
        order = [timer.current_speaker.id]
        await timer.skip()
        order.append(timer.current_speaker.id)
        await timer.skip()
        order.append(timer.current_speaker.id)
        self.assertEqual(order, [2, 3, 1])


if __name__ == "__main__":
    unittest.main()
