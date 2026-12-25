import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerGameCommands } from './gameCommands.js';
import { fakeDiscord } from './testing/fakeDiscord.js';
import { memorySupabase } from '../lib/testing/memorySupabase.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function game(threadId: string, people: number) {
  const discord = fakeDiscord();
  const sb = memorySupabase();
  const ids = Array.from({ length: people }, (_, i) => `v${i + 1}`);
  const thread = discord.makeThread({ id: threadId, members: ids.map((id) => ({ id })) });
  let client = discord.makeClient();
  registerGameCommands(client, sb as never);
  await discord.dispatch(
    client,
    discord.makeChatInputInteraction({ meetingNumber: 1, channel: thread }),
  );
  return {
    discord,
    sb,
    /** Same database, empty memory: a second copy of the module. */
    restart: async () => {
      vi.resetModules();
      const fresh: typeof import('./gameCommands.js') = await import('./gameCommands.js');
      client = discord.makeClient();
      fresh.registerGameCommands(client, sb as never);
    },
    vote: (voter: string, candidate: string) =>
      discord.dispatch(
        client,
        discord.makeButtonInteraction({
          customId: discord.voteId(threadId, candidate),
          userId: voter,
          channel: thread,
        }),
      ),
    levelsWon: () =>
      discord.calls
        .filter((c) => c.type === 'send')
        .map((c) => (c.payload as { content?: string }).content ?? '')
        .filter((text) => /^Level \d: <@/.test(text)),
  };
}

describe('votes that arrive at the same moment', () => {
  it('strict_majority: none is lost, so the round resolves', async () => {
    const g = await game('lock-strict', 3);
    await Promise.all([g.vote('v1', 'v2'), g.vote('v2', 'v2'), g.vote('v3', 'v2')]);
    expect(g.levelsWon()).toHaveLength(1);
    expect(g.levelsWon()[0]).toContain('Level 6: <@v2>');
  });

  it('half_first: 2-2 and one more each at once gives one winner, not two', async () => {
    vi.stubEnv('VOTE_RULE', 'half_first');
    const g = await game('lock-half', 6);
    await g.vote('v1', 'v1');
    await g.vote('v2', 'v2');
    await g.vote('v3', 'v1');
    await g.vote('v4', 'v2');
    await Promise.all([g.vote('v5', 'v1'), g.vote('v6', 'v2')]);
    expect(g.levelsWon()).toHaveLength(1);
    expect(g.levelsWon()[0]).toContain('Level 6: <@v1>');
    const resolved = g.sb.rowsOf('discord_fractal_rounds').filter((r) => r.resolved_at);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].winner_discord_id).toBe('v1');
  });

  it('after a restart, votes that race the reload are all counted', async () => {
    const g = await game('lock-restart', 3);
    await g.restart();
    await Promise.all([g.vote('v1', 'v2'), g.vote('v2', 'v2'), g.vote('v3', 'v2')]);
    expect(g.levelsWon()).toHaveLength(1);
  });

  it('a vote that fails to save is reported and does not block the next one', async () => {
    const g = await game('lock-error', 3);
    g.sb.failNext('discord_fractal_votes', 'upsert');
    await Promise.all([g.vote('v1', 'v2'), g.vote('v2', 'v2'), g.vote('v3', 'v2')]);
    const said = g.discord.calls
      .filter((c) => c.type === 'followUp')
      .map((c) => (c.payload as { content: string }).content);
    expect(said.filter((t) => t.includes('did not save properly'))).toHaveLength(1);
    expect(g.levelsWon()).toHaveLength(0);
    await g.vote('v1', 'v2');
    expect(g.levelsWon()).toHaveLength(1);
  });
});
