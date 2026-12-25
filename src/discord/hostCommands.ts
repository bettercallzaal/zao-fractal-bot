// /fractal: how a host gets a stuck game moving again. Adapter only - the
// rules are in src/game/session.ts and the saving in src/commands/respectGame.ts.
//
// v1 could also set a result by hand (force round, declare winner). That
// overrides the room's vote, so it is Zaal's call and is not built. A host can
// still affect a result by adding or removing voters, which is why every change
// is announced in the thread with who made it.

import {
  type AnyThreadChannel,
  type ChatInputCommandInteraction,
  type Client,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { MAX_GROUP_MEMBERS } from '@fractalbot/shared';
import {
  addFractalPerson,
  changeFractalHost,
  endFractal,
  pauseFractal,
  removeFractalPerson,
  resetFractalVotes,
  resumeFractal,
  type RescueOutcome,
} from '../commands/respectGame.js';
import {
  activeCandidates,
  awaitingVoters,
  introVoters,
  isFinishPending,
  type GameState,
  type RosterRefusal,
  voters,
  votesNeeded,
} from '../game/session.js';
import { SavedScoresMismatch, type StoredSession } from '../lib/gameRepo.js';
import { withThreadLock } from '../lib/threadLock.js';
import {
  FINISH_PENDING,
  live,
  mismatchMessage,
  openGame,
  resultsMessage,
  votingMessage,
} from './gameCommands.js';

// No setDefaultMemberPermissions, unlike /start: a host changed mid-game may be
// an ordinary member, and Discord would hide the command from them. mayRescue
// is the gate, on every call.
export const fractalCommand = new SlashCommandBuilder()
  .setName('fractal')
  .setDescription('Fix a running fractal in this thread (its host or a server admin)')
  .addSubcommand((s) => s.setName('status').setDescription('Who has voted, who has not, and levels so far'))
  .addSubcommand((s) => s.setName('pause').setDescription('Stop taking votes for now'))
  .addSubcommand((s) => s.setName('resume').setDescription('Take votes again'))
  .addSubcommand((s) =>
    s.setName('reset_votes').setDescription('Clear the votes for the current level and vote again'),
  )
  .addSubcommand((s) =>
    s
      .setName('add')
      .setDescription('Add someone who came late')
      .addUserOption((o) => o.setName('person').setDescription('Who to add').setRequired(true))
      .addBooleanOption((o) =>
        o
          .setName('intro')
          .setDescription('They vote but are not ranked (default: they are ranked)')
          .setRequired(false),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('remove')
      .setDescription('Take out someone who left. A level they already won stays theirs.')
      .addUserOption((o) => o.setName('person').setDescription('Who to remove').setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName('host')
      .setDescription('Hand this fractal to another host')
      .addUserOption((o) => o.setName('person').setDescription('The new host').setRequired(true)),
  )
  .addSubcommand((s) =>
    s.setName('end').setDescription('Close this fractal. Unless every level is decided, no Respect is saved.'),
  );

function mayRescue(interaction: ChatInputCommandInteraction, game: StoredSession): boolean {
  return (
    interaction.user.id === game.facilitatorDiscordId ||
    (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false)
  );
}

const REFUSED: Record<RosterRefusal, string> = {
  already_in_group: 'They are already in this group.',
  group_full: `This group already has ${MAX_GROUP_MEMBERS} ranked people. You can still add them with intro set to true: they vote but are not ranked.`,
  not_in_group: 'They are not in this group.',
  too_few_people: 'That would leave fewer than 2 ranked people. Use /fractal end to close the group.',
  too_few_voters: 'That would leave too few people to vote. Add someone first, or use /fractal end.',
};

const mention = (id: string) => `<@${id}>`;
const list = (ids: string[]) => (ids.length > 0 ? ids.map(mention).join(', ') : 'nobody');

const levelsSoFar = (state: GameState) =>
  state.winners.map((w) => `Level ${w.level}: ${mention(w.discordId)}`).join('\n') ||
  'No level decided yet.';

const threshold = (state: GameState) =>
  `Votes needed for a level: ${votesNeeded(state)} of ${voters(state).length}.`;

export function statusMessage(game: StoredSession): string {
  const { state } = game;
  if (isFinishPending(state)) return `${FINISH_PENDING}\n${levelsSoFar(state)}`;
  const counts = activeCandidates(state)
    .map((c) => ({
      id: c.discordId,
      votes: Object.values(state.votes).filter((v) => v === c.discordId).length,
    }))
    .sort((a, b) => b.votes - a.votes);
  return [
    `Fractal ${state.meetingNumber}, group ${state.groupNumber}. ` +
      (state.status === 'paused' ? 'Paused.' : 'Voting is open.'),
    `Host: ${game.facilitatorDiscordId ? mention(game.facilitatorDiscordId) : 'nobody. An admin can choose one with /fractal host.'}`,
    `Level ${state.currentLevel}. ${threshold(state)}`,
    `Votes so far: ${counts.map((c) => `${mention(c.id)} ${c.votes}`).join(', ')}`,
    `Still to vote: ${list(awaitingVoters(state))}`,
    `Vote but are not ranked: ${list(introVoters(state).map((p) => p.discordId))}`,
    levelsSoFar(state),
  ].join('\n');
}

/** What the thread sees after a change: who did it and what follows from it. */
function announcement(sessionId: string, news: string, out: RescueOutcome): string | ReturnType<typeof votingMessage> {
  const decided = out.roundWinnerId
    ? `\nThe votes already cast decide it. Level ${out.state.currentLevel + 1}: ${mention(out.roundWinnerId)}.`
    : '';
  if (out.ranking) return `${news}${decided}\n\n${resultsMessage(out.ranking)}`;
  if (out.state.status === 'paused') {
    return `${news}\nVoting is paused. /fractal resume opens it again.`;
  }
  return votingMessage(sessionId, out.state, `${news}${decided}\n${threshold(out.state)}\n\n`);
}

/** Runs one subcommand. Returns the private reply; public news goes through
 * `announce`, which is only called once the change is saved. */
async function rescue(
  interaction: ChatInputCommandInteraction,
  channel: AnyThreadChannel,
  game: StoredSession,
  supabase: SupabaseClient,
  announce: (message: string | ReturnType<typeof votingMessage>) => Promise<void>,
): Promise<string> {
  const sub = interaction.options.getSubcommand();
  const by = mention(interaction.user.id);
  const { state } = game;
  const ctx = { supabase };

  if (isFinishPending(state) && !['status', 'end', 'host'].includes(sub)) {
    return `${FINISH_PENDING} Nothing was changed.`;
  }

  const apply = async (
    out: RescueOutcome,
    news: string,
    facilitatorDiscordId = game.facilitatorDiscordId,
  ): Promise<string> => {
    if (out.refused) return `${REFUSED[out.refused]} Nothing was changed.`;
    if (out.sessionComplete) live.delete(channel.id);
    else live.set(channel.id, { ...game, facilitatorDiscordId, state: out.state });
    await announce(announcement(game.sessionId, news, out));
    return 'Done.';
  };

  switch (sub) {
    case 'status':
      return statusMessage(game);

    case 'pause':
      if (state.status === 'paused') return 'This fractal is already paused.';
      return apply(await pauseFractal(game, ctx), `${by} paused this fractal.`);

    case 'resume':
      if (state.status !== 'paused') return 'This fractal is not paused.';
      return apply(await resumeFractal(game, ctx), `${by} resumed this fractal.`);

    case 'reset_votes':
      return apply(
        await resetFractalVotes(game, ctx),
        `${by} cleared all votes for level ${state.currentLevel}. Everyone votes again.`,
      );

    case 'remove': {
      const person = interaction.options.getUser('person', true);
      const level = state.winners.find((w) => w.discordId === person.id)?.level;
      const wasHost = person.id === game.facilitatorDiscordId;
      return apply(
        await removeFractalPerson(game, person.id, ctx),
        `${by} removed ${mention(person.id)}. They no longer vote` +
          (level ? `, and they keep level ${level}.` : ' and are no longer ranked.') +
          (wasHost ? ' This fractal has no host now. An admin can choose one with /fractal host.' : ''),
        wasHost ? null : game.facilitatorDiscordId,
      );
    }

    case 'add': {
      const person = interaction.options.getUser('person', true);
      const intro = interaction.options.getBoolean('intro') ?? false;
      if (person.bot) return 'A bot cannot join a fractal.';
      const back = state.winners.find((w) => w.discordId === person.id);
      const out = await addFractalPerson(
        game,
        { discordId: person.id, displayName: person.displayName, wallet: null },
        intro,
        ctx,
        // Before saving: a voter who cannot open the thread would hold up
        // every round.
        async () => void (await channel.members.add(person.id)),
      );
      return apply(
        out,
        `${by} added ${mention(person.id)}. ` +
          (back
            ? `They keep level ${back.level} and vote again.`
            : intro
              ? 'They vote but are not ranked.'
              : `They vote and can be ranked from level ${state.currentLevel} down.`),
      );
    }

    case 'host': {
      const person = interaction.options.getUser('person', true);
      if (person.id === game.facilitatorDiscordId) return 'They are already the host.';
      if (!voters(state).some((p) => p.discordId === person.id)) {
        return 'The new host has to be someone in this group. Nothing was changed.';
      }
      await changeFractalHost(game.sessionId, person.id, ctx);
      live.set(channel.id, { ...game, facilitatorDiscordId: person.id });
      await announce(`${by} made ${mention(person.id)} the host of this fractal.`);
      return 'Done.';
    }

    case 'end': {
      const out = await endFractal(game, ctx);
      live.delete(channel.id);
      if (out.ranking) {
        await announce(
          `${by} finished saving this fractal. Every level was already decided.\n\n` +
            resultsMessage(out.ranking),
        );
        return 'Done.';
      }
      await announce(
        `${by} ended this fractal early. No Respect was saved.\n${levelsSoFar(state)}\n` +
          'A new /start can run in this thread.',
      );
      return 'Done.';
    }

    default:
      return `Unknown command: ${sub}`;
  }
}

async function handleFractal(
  interaction: ChatInputCommandInteraction,
  supabase: SupabaseClient,
): Promise<void> {
  const channel = interaction.channel;
  if (!channel || !channel.isThread()) {
    await interaction.editReply('Use this inside the fractal thread.');
    return;
  }

  let game: StoredSession | null;
  try {
    game = await openGame(supabase, channel.id);
  } catch (err) {
    await interaction.editReply(`Could not load this fractal. Nothing was changed. ${String(err)}`);
    return;
  }
  if (!game) {
    await interaction.editReply('No fractal is open in this thread.');
    return;
  }
  if (!mayRescue(interaction, game)) {
    await interaction.editReply('Only the host of this fractal or a server admin can do that.');
    return;
  }

  let unposted = false;
  const announce = async (message: string | ReturnType<typeof votingMessage>) => {
    try {
      await channel.send(message);
    } catch (err) {
      unposted = true;
      console.error('fractal: change saved but not announced:', err);
    }
  };

  try {
    const reply = await rescue(interaction, channel, game, supabase, announce);
    await interaction.editReply(
      unposted ? 'Saved, but I could not post it in the thread. Please tell the group.' : reply,
    );
  } catch (err) {
    // Some of it may be saved. Forget the copy in memory so the next vote or
    // command starts from what the database really holds.
    live.delete(channel.id);
    if (err instanceof SavedScoresMismatch) {
      await interaction.editReply(mismatchMessage(err));
      return;
    }
    await interaction.editReply(
      `That did not finish. Check /fractal status before you try again. ${String(err)}`,
    );
  }
}

export function registerHostCommands(client: Client, supabase: SupabaseClient): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'fractal') return;
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await withThreadLock(interaction.channelId, () => handleFractal(interaction, supabase));
    } catch (err) {
      console.error('fractal command failed:', err);
    }
  });
}
