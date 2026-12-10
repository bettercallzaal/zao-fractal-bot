// Discord adapter for the turn timer (ORD-1895). All scheduling lives in
// src/game/introTimer.ts; this file only reads the voice channel, runs a
// setInterval, and posts the events. One timer per channel, held in memory
// (a timer is a live-call aid, not a record, so there is nothing to persist).

import {
  type ChatInputCommandInteraction,
  type Client,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import {
  buildTurns,
  describeEvent,
  minutesToMs,
  parseIntroIds,
  skipTurn,
  startTimer,
  statusLine,
  tickTimer,
  DEFAULT_INTRO_MINUTES,
  DEFAULT_PRESENTER_MINUTES,
  type IntroPosition,
  type TimerEvent,
  type TimerPerson,
  type TimerState,
} from '../game/introTimer.js';

const TICK_MS = 1000;
const running = new Map<string, { state: TimerState; handle: ReturnType<typeof setInterval> }>();

export const timerCommand = new SlashCommandBuilder()
  .setName('timer')
  .setDescription('Run speaking turns for everyone in your voice channel (no 6-person cap)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageThreads)
  .addSubcommand((s) =>
    s
      .setName('start')
      .setDescription('Start turns for everyone in your voice channel')
      .addStringOption((o) =>
        o
          .setName('intro')
          .setDescription('Intro-only people (mention them). They speak in the intro block.')
          .setRequired(false),
      )
      .addNumberOption((o) =>
        o
          .setName('presenter_minutes')
          .setDescription(`Minutes per presenter (default ${DEFAULT_PRESENTER_MINUTES})`)
          .setMinValue(0.5)
          .setMaxValue(60)
          .setRequired(false),
      )
      .addNumberOption((o) =>
        o
          .setName('intro_minutes')
          .setDescription(`Minutes per intro (default ${DEFAULT_INTRO_MINUTES})`)
          .setMinValue(0.25)
          .setMaxValue(60)
          .setRequired(false),
      )
      .addStringOption((o) =>
        o
          .setName('intro_position')
          .setDescription('Intro block at the start or the end (default start)')
          .addChoices({ name: 'start', value: 'start' }, { name: 'end', value: 'end' })
          .setRequired(false),
      ),
  )
  .addSubcommand((s) => s.setName('skip').setDescription('Skip the current speaker'))
  .addSubcommand((s) => s.setName('status').setDescription('Whose turn it is and the time left'))
  .addSubcommand((s) => s.setName('stop').setDescription('Stop the timer'));

function stop(channelId: string): void {
  const entry = running.get(channelId);
  if (entry) clearInterval(entry.handle);
  running.delete(channelId);
}

async function post(interaction: ChatInputCommandInteraction, events: TimerEvent[]): Promise<void> {
  const channel = interaction.channel;
  if (!channel?.isSendable() || events.length === 0) return;
  await channel.send(events.map(describeEvent).join('\n'));
}

async function handleTimer(interaction: ChatInputCommandInteraction): Promise<void> {
  const channelId = interaction.channelId;
  const sub = interaction.options.getSubcommand();

  if (sub === 'stop') {
    stop(channelId);
    await interaction.reply('Timer stopped.');
    return;
  }
  if (sub === 'status') {
    const entry = running.get(channelId);
    await interaction.reply({
      content: entry ? statusLine(entry.state, Date.now()) : 'No timer is running here.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (sub === 'skip') {
    const entry = running.get(channelId);
    if (!entry) {
      await interaction.reply({ content: 'No timer is running here.', flags: MessageFlags.Ephemeral });
      return;
    }
    const out = skipTurn(entry.state, Date.now());
    entry.state = out.state;
    if (out.state.status === 'finished') stop(channelId);
    await interaction.reply(out.events.map(describeEvent).join('\n'));
    return;
  }

  // start
  const voice = (interaction.member as { voice?: { channel?: { members: Map<string, { id: string; user: { bot: boolean; displayName: string } }> } | null } } | null)
    ?.voice?.channel;
  if (!voice) {
    await interaction.reply({ content: 'Join the voice channel first.', flags: MessageFlags.Ephemeral });
    return;
  }
  const introIds = new Set(parseIntroIds(interaction.options.getString('intro')));
  const people: TimerPerson[] = [...voice.members.values()]
    .filter((m) => !m.user.bot)
    .map((m) => ({
      discordId: m.id,
      displayName: m.user.displayName,
      role: introIds.has(m.id) ? ('intro' as const) : ('presenter' as const),
    }));
  if (people.length === 0) {
    await interaction.reply({ content: 'Nobody is in the voice channel.', flags: MessageFlags.Ephemeral });
    return;
  }

  stop(channelId);
  const pm = interaction.options.getNumber('presenter_minutes');
  const im = interaction.options.getNumber('intro_minutes');
  const turns = buildTurns(people, {
    presenterMs: pm ? minutesToMs(pm) : undefined,
    introMs: im ? minutesToMs(im) : undefined,
    introPosition: (interaction.options.getString('intro_position') as IntroPosition | null) ?? 'start',
  });
  const started = startTimer(turns, Date.now());
  const handle = setInterval(() => {
    const entry = running.get(channelId);
    if (!entry) return;
    const out = tickTimer(entry.state, Date.now());
    entry.state = out.state;
    if (out.events.length > 0) void post(interaction, out.events).catch(() => undefined);
    if (out.state.status === 'finished') stop(channelId);
  }, TICK_MS);
  running.set(channelId, { state: started.state, handle });

  const intros = people.filter((p) => p.role === 'intro').length;
  await interaction.reply(
    `Timer started: ${people.length} people (${intros} intro, ${people.length - intros} presenters).\n` +
      started.events.map(describeEvent).join('\n'),
  );
}

export function registerTimerCommand(client: Client): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isChatInputCommand() && interaction.commandName === 'timer') {
      await handleTimer(interaction).catch((err) => console.error('timer failed:', err));
    }
  });
}
