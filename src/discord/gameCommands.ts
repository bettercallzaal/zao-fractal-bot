// Discord adapter for the Respect Game. The only layer that knows what an
// Interaction is. It translates interactions into action calls and action
// results into messages, and holds no game logic of its own.

import {
  type AnyThreadChannel,
  type ButtonInteraction,
  ChannelType,
  type ChatInputCommandInteraction,
  type Client,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getVoteRule, MAX_GROUP_MEMBERS } from '@fractalbot/shared';
import {
  activeCandidates,
  awaitingVoters,
  isFinishPending,
  voters,
  votesNeeded,
  type GameState,
  type Participant,
  type RankedMember,
} from '../game/session.js';
import { formatSplitSummary, needsSplit, planSplitGroups, type GroupOutcome } from '../game/split.js';
import { castFractalVote, startFractal } from '../commands/respectGame.js';
import {
  hasOpenSession,
  loadSessionByThread,
  SavedScoresMismatch,
  type StoredSession,
} from '../lib/gameRepo.js';
import { withThreadLock } from '../lib/threadLock.js';
import { parseIntroIds, partitionRoom } from '../game/introTimer.js';
import { buildVotingRows, isVoteButton, parseVoteButtonId, type VoteRound } from './votingView.js';

/** In-flight state per thread. The database is the record; this is a cache in
 * front of it so a vote does not re-read the whole session. On a restart this
 * map is empty and the thread is rehydrated from gameRepo. Read and write it
 * only inside withThreadLock for that thread. */
export const live = new Map<string, StoredSession>();

/** The open game in a thread, active or paused, or null. After a restart it
 * comes back from the database: spec section 2, moved into Phase 1 by Zaal on
 * 2026-09-01 because a crash during a live call should not cost the round. */
export async function openGame(
  supabase: SupabaseClient,
  threadId: string,
): Promise<StoredSession | null> {
  const cached = live.get(threadId);
  if (cached) return cached;
  const restored = await loadSessionByThread(supabase, threadId);
  if (!restored || restored.state.status === 'completed') return null;
  live.set(threadId, restored);
  return restored;
}

/** Posts the open level with its vote buttons, under an optional first line. */
export function votingMessage(sessionId: string, state: GameState, lead = '') {
  const round = { threadId: state.threadId, sessionId, level: state.currentLevel };
  return {
    content: lead + votingPrompt(state, awaitingVoters(state).length),
    components: buildVotingRows(round, activeCandidates(state), state.asyncEntrantIds),
  };
}

export const FINISH_PENDING =
  'Every level is decided, but the result is not fully saved. The host or an admin can run ' +
  '/fractal end to finish saving it.';

export function mismatchMessage(err: SavedScoresMismatch): string {
  return (
    'Stopped. Respect is already saved for this fractal and the saved scores do not match. ' +
    `Nothing was changed. Someone has to compare them by hand. ${err.message}.`
  );
}

const OLD_BUTTON =
  'That button is from an earlier level or game, so your vote was not counted. ' +
  'Use the newest buttons in the thread.';

export function resultsMessage(ranking: RankedMember[]): string {
  const lines = ranking.map(
    (r) => `${r.rank}. <@${r.discordId}> - Level ${r.level}, ${r.respectPoints} Respect`,
  );
  return (
    `Fractal complete and recorded.\n${lines.join('\n')}\n\n` +
    'Onchain submission lands in a later release. Results are saved.'
  );
}

export const startCommand = new SlashCommandBuilder()
  .setName('start')
  .setDescription('Start a fractal in this thread')
  // /start writes real rows into fractal_sessions and fractal_scores, the same
  // tables a human reads when building an onchain award proposal. MIN_GROUP_MEMBERS
  // is 2 and a two-person majority is unanimity, so without this gate any two
  // accounts could rank each other and mint a plausible-looking 110/68 result
  // against a real meeting number. ManageThreads is the closest existing
  // permission to "runs fractals"; a dedicated facilitator role can replace it.
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageThreads)
  .addIntegerOption((o) =>
    o.setName('meeting').setDescription('Fractal number, e.g. 111').setRequired(true),
  )
  .addStringOption((o) =>
    o
      .setName('group')
      .setDescription('Group number, e.g. 1. Ignored and reassigned if the thread splits.')
      .setRequired(false),
  )
  .addStringOption((o) =>
    o
      .setName('intro')
      .setDescription(
        'Intro-only people (mention them). They vote on the ranking but are not ranked or submitted.',
      )
      .setRequired(false),
  );

export function votingPrompt(state: GameState, awaiting: number): string {
  // voters(state), not participants: with 4 present and 2 async this used to
  // read "all 6 have voted" while the round resolved at 4.
  const voterCount = voters(state).length;
  const asyncCount = state.asyncEntrantIds.length;
  const asyncNote =
    asyncCount > 0
      ? ` ${asyncCount} async ${asyncCount === 1 ? 'entrant is' : 'entrants are'} ranked but do not vote.`
      : '';
  const rule =
    getVoteRule() === 'half_first'
      ? `The first to reach ${votesNeeded(state)} of ${voterCount} votes takes this level.`
      : `The round resolves once all ${voterCount} present have voted and someone has a majority.`;
  return (
    `Level ${state.currentLevel}. Pick who contributed most.\n` +
    `${rule} ${awaiting} still to vote.${asyncNote}`
  );
}

async function handleStart(
  interaction: ChatInputCommandInteraction,
  supabase: SupabaseClient,
): Promise<void> {
  const meetingNumber = interaction.options.getInteger('meeting', true);
  const groupOption = interaction.options.getString('group');
  const introIds = parseIntroIds(interaction.options.getString('intro'));

  const channel = interaction.channel;
  if (!channel || !channel.isThread()) {
    await interaction.editReply('Run /start inside the fractal thread.');
    return;
  }

  // Checked here and not only by migration 0007, whose index does not count a
  // paused game.
  try {
    if (await hasOpenSession(supabase, channel.id)) {
      await interaction.editReply(
        'A fractal is already open in this thread. Its host or an admin can see it with ' +
          '/fractal status, or close it with /fractal end. Nothing was started.',
      );
      return;
    }
  } catch (err) {
    await interaction.editReply(`Could not start the fractal - nothing was recorded. ${String(err)}`);
    return;
  }

  // Phase 1 takes the roster from who is in the thread. Voice-based capture
  // is Phase 4 - see the spec's delivery order. Group splitting (7+ people)
  // is handled below by handleStartSplit.
  const members = await channel.members.fetch();
  const room: Participant[] = members
    .filter((m) => !m.user?.bot)
    .map((m) => ({
      discordId: m.id,
      displayName: m.user?.displayName ?? m.id,
      wallet: null,
    }));
  // Intro-only people vote but are never candidates: the ranking, the 6-person
  // ladder and every submission see presenters only (ORD-1895).
  const { presenters: participants, intros: introVoters } = partitionRoom(room, introIds);

  if (needsSplit(participants.length) && introVoters.length > 0) {
    await interaction.editReply(
      `${participants.length} presenters need to split into several groups, and intro-only ` +
        'voters are not supported across a split yet. Nothing was started. Run /start without ' +
        'the intro option, or keep presenters at 6 or fewer.',
    );
    return;
  }

  if (needsSplit(participants.length)) {
    await handleStartSplit(interaction, channel, meetingNumber, participants, supabase);
    return;
  }

  // Six or fewer: the common case, unchanged from before splitting existed.
  // `group` used to be required; now it defaults to '1' when omitted.
  const groupNumber = groupOption ?? '1';

  try {
    const started = await startFractal(
      {
        threadId: channel.id,
        guildId: interaction.guildId ?? '',
        facilitatorDiscordId: interaction.user.id,
        name: `ZAO Fractal ${meetingNumber} - Group ${groupNumber}`,
        meetingNumber,
        groupNumber,
        participants,
        introVoters,
      },
      { supabase },
    );
    live.set(channel.id, {
      sessionId: started.sessionId,
      state: started.state,
      facilitatorDiscordId: interaction.user.id,
    });

    await interaction.editReply(
      `Fractal ${meetingNumber}, group ${groupNumber}. ${participants.length} members, ` +
        (introVoters.length > 0
          ? `${introVoters.length} intro-only (vote, not ranked), `
          : '') +
        `${started.votesNeeded} votes to take a level.`,
    );
    await channel.send(votingMessage(started.sessionId, started.state));
  } catch (err) {
    // A failed write must be visible, not swallowed. This message existing at
    // all is the difference between this bot and the one that lost five months.
    await interaction.editReply(
      `Could not start the fractal - nothing was recorded. ${String(err)}`,
    );
  }
}

/** More than MAX_GROUP_MEMBERS people in the thread. Discord does not allow a
 * thread inside a thread, so each group gets its own thread in the PARENT
 * channel - never inside `channel` itself. Sessions are keyed by thread id
 * end to end (fractal_sessions.thread_id, loadSessionByThread, the vote
 * button customId, the `live` map), so two groups sharing a thread would
 * collide on all four; a fresh thread per group is what keeps them separate.
 *
 * Groups run in order. If a group fails partway through - thread creation,
 * adding members, or starting the session - later groups in the plan are not
 * attempted, because nothing here overwrites the trail of what already
 * happened. Whatever thread was already created is left exactly as it is:
 * deleting it is worse than reporting the truth. See src/game/split.ts for
 * the pure allocation, naming and summary-formatting logic this calls into. */
async function handleStartSplit(
  interaction: ChatInputCommandInteraction,
  channel: AnyThreadChannel,
  meetingNumber: number,
  participants: Participant[],
  supabase: SupabaseClient,
): Promise<void> {
  const parent = channel.parent;
  if (!parent || parent.type !== ChannelType.GuildText) {
    await interaction.editReply(
      `This group needs to split into ${Math.ceil(
        participants.length / MAX_GROUP_MEMBERS,
      )}+ threads (${participants.length} people, cap is ${MAX_GROUP_MEMBERS}), but the ` +
        'parent channel is not a text channel that supports creating threads. Nothing was started.',
    );
    return;
  }

  const plan = planSplitGroups(participants, meetingNumber);
  const outcomes: GroupOutcome[] = [];

  for (const group of plan) {
    let threadId: string | null = null;
    try {
      const thread = await parent.threads.create({
        name: group.threadName,
        type: ChannelType.PublicThread,
        reason: `Fractal ${meetingNumber} split from thread ${channel.id}`,
      });
      threadId = thread.id;

      for (const p of group.participants) {
        await thread.members.add(p.discordId);
      }

      // The new thread has its own queue: a command there must not read a game
      // that is only half written.
      await withThreadLock(thread.id, async () => {
        const started = await startFractal(
          {
            threadId: thread.id,
            guildId: interaction.guildId ?? '',
            facilitatorDiscordId: interaction.user.id,
            name: group.threadName,
            meetingNumber,
            groupNumber: group.groupNumber,
            participants: group.participants,
          },
          { supabase },
        );
        live.set(thread.id, {
          sessionId: started.sessionId,
          state: started.state,
          facilitatorDiscordId: interaction.user.id,
        });
        await thread.send(votingMessage(started.sessionId, started.state));
      });

      outcomes.push({
        groupNumber: group.groupNumber,
        threadName: group.threadName,
        threadId,
        started: true,
      });
    } catch (err) {
      outcomes.push({
        groupNumber: group.groupNumber,
        threadName: group.threadName,
        threadId,
        started: false,
        error: String(err),
      });
      // Stop here. A later group's outcome would be a guess - report exactly
      // what happened up to this point and nothing more.
      break;
    }
  }

  await interaction.editReply(formatSplitSummary(outcomes, plan.length));
}

async function handleVote(
  interaction: ButtonInteraction,
  parsed: VoteRound & { candidateDiscordId: string },
  supabase: SupabaseClient,
): Promise<void> {
  let entry: StoredSession | null;
  try {
    entry = await openGame(supabase, parsed.threadId);
  } catch (err) {
    await interaction.followUp({
      content: `Could not reload that fractal, so your vote was NOT recorded. ${String(err)}`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!entry) {
    await interaction.followUp({
      content: 'That fractal is not open. Ask the facilitator to run /start.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const refusal = isFinishPending(entry.state)
    ? FINISH_PENDING
    : parsed.sessionId !== entry.sessionId || parsed.level !== entry.state.currentLevel
      ? OLD_BUTTON
      : null;
  if (refusal) {
    await interaction.followUp({ content: refusal, flags: MessageFlags.Ephemeral });
    return;
  }

  let recorded = false;
  try {
    const out = await castFractalVote(
      {
        sessionId: entry.sessionId,
        state: entry.state,
        voterDiscordId: interaction.user.id,
        candidateDiscordId: parsed.candidateDiscordId,
      },
      { supabase },
    );

    if (!out.accepted) {
      const why =
        out.reason === 'not_participant'
          ? 'You are not in this group.'
          : out.reason === 'not_candidate'
            ? 'That member is not up for this level. They already have one, or they left the group.'
            : entry.state.status === 'paused'
              ? 'This fractal is paused, so your vote was not counted. Vote again once it resumes.'
              : 'Voting is not open.';
      await interaction.followUp({ content: why, flags: MessageFlags.Ephemeral });
      return;
    }

    recorded = true;
    if (out.sessionComplete) live.delete(parsed.threadId);
    else live.set(parsed.threadId, { ...entry, state: out.state });

    // Votes are public. Spec section 7: two years of the game have run this
    // way and the fractal's premise is peers openly accounting for
    // contribution.
    const name = `<@${interaction.user.id}>`;
    const target = `<@${parsed.candidateDiscordId}>`;
    const tail =
      out.awaitingVoters.length > 0
        ? ` (${out.awaitingVoters.length} still to vote)`
        : out.roundWinnerId
          ? ''
          : ' (everyone has voted, nobody has enough votes yet - keep talking)';
    await interaction.followUp({
      content:
        (out.previousCandidateId
          ? `${name} changed vote to ${target}`
          : `${name} voted for ${target}`) + tail,
    });

    const channel = interaction.channel;
    if (!channel?.isSendable()) return;

    if (out.sessionComplete && out.ranking) {
      await channel.send(resultsMessage(out.ranking));
      return;
    }

    if (out.roundWinnerId) {
      await channel.send(
        votingMessage(
          entry.sessionId,
          out.state,
          `Level ${out.state.currentLevel + 1}: <@${out.roundWinnerId}>.\n\n`,
        ),
      );
    }
  } catch (err) {
    // Only the message failed. Saying the vote was lost would be untrue.
    if (recorded) throw err;
    // Part of it may be stored. Forget the copy in memory, so whatever happens
    // next starts from what the database really holds.
    live.delete(parsed.threadId);
    if (err instanceof SavedScoresMismatch) {
      const host = entry.facilitatorDiscordId ? `<@${entry.facilitatorDiscordId}> ` : '';
      await interaction.followUp({ content: host + mismatchMessage(err) });
      return;
    }
    await interaction.followUp({
      content:
        'Your vote did not save properly. Press your button again. If that does not work, ' +
        `the host can run /fractal status. ${String(err)}`,
    });
  }
}

export function registerGameCommands(client: Client, supabase: SupabaseClient): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    // An expired or already answered interaction throws. Unhandled, that would
    // take the whole bot down in the middle of a game.
    try {
      if (interaction.isChatInputCommand() && interaction.commandName === 'start') {
        const threadId = interaction.channelId;
        await interaction.deferReply();
        await withThreadLock(threadId, () => handleStart(interaction, supabase));
        return;
      }
      if (interaction.isButton()) {
        if (!isVoteButton(interaction.customId)) return;
        const vote = parseVoteButtonId(interaction.customId);
        // Discord drops a click that is not answered within 3 seconds, and a
        // queued vote can wait longer than that. Answer first, then queue.
        await interaction.deferUpdate();
        if (!vote) {
          await interaction.followUp({ content: OLD_BUTTON, flags: MessageFlags.Ephemeral });
          return;
        }
        await withThreadLock(vote.threadId, () => handleVote(interaction, vote, supabase));
      }
    } catch (err) {
      console.error('fractal interaction failed:', err);
    }
  });
}
