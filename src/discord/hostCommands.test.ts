import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSessionByThread } from '../lib/gameRepo.js';
import { memorySupabase } from '../lib/testing/memorySupabase.js';
import { registerGameCommands } from './gameCommands.js';
import { fractalCommand, registerHostCommands } from './hostCommands.js';
import { fakeDiscord } from './testing/fakeDiscord.js';

const HOST = 'host-1';
let threads = 0;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

type Options = { person?: string; bot?: boolean; intro?: boolean; permissions?: bigint[] };

/** A started game with `people` ranked members (p1, p2, ...) and a host who is
 * not one of them, run through the real listeners against a kept database. */
async function game(people: number, rule = 'strict_majority') {
  vi.stubEnv('VOTE_RULE', rule);
  const discord = fakeDiscord();
  const sb = memorySupabase();
  const threadId = `rescue-${++threads}`;
  const members = Array.from({ length: people }, (_, i) => ({ id: `p${i + 1}` }));
  const thread = discord.makeThread({ id: threadId, members });
  let client = discord.makeClient();
  registerGameCommands(client, sb as never);
  registerHostCommands(client, sb as never);

  const start = () =>
    discord.dispatch(
      client,
      discord.makeChatInputInteraction({ meetingNumber: 1, channel: thread, userId: HOST }),
    );
  await start();

  const texts = (type: string, key: string) =>
    discord.calls
      .filter((c) => c.type === type)
      .map((c) => c[key] as string | { content: string })
      .map((v) => (typeof v === 'string' ? v : v.content));

  return {
    discord,
    sb,
    thread,
    start,
    run: async (sub: string, opts: Options = {}, userId = HOST) => {
      await discord.dispatch(
        client,
        discord.makeFractalInteraction({
          sub,
          userId,
          channel: thread,
          person: opts.person ? { id: opts.person, bot: opts.bot } : undefined,
          intro: opts.intro,
          permissions: opts.permissions,
        }),
      );
      return texts('editReply', 'content').at(-1) ?? '';
    },
    vote: async (voter: string, candidate: string, customId?: string) => {
      await discord.dispatch(
        client,
        discord.makeButtonInteraction({
          customId: customId ?? discord.voteId(threadId, candidate),
          userId: voter,
          channel: thread,
        }),
      );
      return texts('followUp', 'payload').at(-1) ?? '';
    },
    posts: () => texts('send', 'payload'),
    /** Buttons under the newest message in the thread. */
    buttons: () => {
      const last = discord.calls.filter((c) => c.type === 'send').at(-1)?.payload as {
        components?: { toJSON(): { components: { custom_id?: string }[] } }[];
      };
      return (last.components ?? [])
        .flatMap((row) => row.toJSON().components)
        .map((b) => b.custom_id?.split(':').at(-1));
    },
    /** Same database, empty memory. */
    restart: async () => {
      vi.resetModules();
      const freshGame = await import('./gameCommands.js');
      const freshHost = await import('./hostCommands.js');
      client = discord.makeClient();
      freshGame.registerGameCommands(client, sb as never);
      freshHost.registerHostCommands(client, sb as never);
    },
    saved: async () => (await loadSessionByThread(sb as never, threadId))?.state,
  };
}

const SUBS: [string, Options][] = [
  ['status', {}],
  ['pause', {}],
  ['resume', {}],
  ['reset_votes', {}],
  ['add', { person: 'late' }],
  ['remove', { person: 'p1' }],
  ['host', { person: 'p1' }],
  ['end', {}],
];

describe('who may use /fractal', () => {
  it('covers every subcommand in this file', () => {
    expect(fractalCommand.toJSON().options?.map((o) => o.name).sort()).toEqual(
      SUBS.map(([sub]) => sub).sort(),
    );
  });

  it.each(SUBS)('%s: refused for a member, even one who can manage threads', async (sub, opts) => {
    const g = await game(3);
    const before = structuredClone(g.sb.tables);
    const posts = g.posts().length;
    const said = await g.run(
      sub,
      { ...opts, permissions: [PermissionFlagsBits.ManageThreads] },
      'p2',
    );
    expect(said).toContain('Only the host');
    expect(g.sb.tables).toEqual(before);
    expect(g.posts()).toHaveLength(posts);
  });

  it.each(SUBS)('%s: allowed for a server admin who is not the host', async (sub, opts) => {
    const g = await game(3);
    if (sub === 'resume') await g.run('pause');
    const said = await g.run(sub, { ...opts, permissions: [PermissionFlagsBits.Administrator] }, 'adm');
    expect(said).not.toContain('Only the host');
    if (sub !== 'status') {
      expect(said).toBe('Done.');
      expect(g.posts().at(-1)).toContain('<@adm>');
    }
  });

  it('says so when there is no thread or no open game', async () => {
    const g = await game(3);
    await g.run('end');
    expect(await g.run('status')).toBe('No fractal is open in this thread.');

    const discord = fakeDiscord();
    const client = discord.makeClient();
    registerHostCommands(client, memorySupabase() as never);
    await discord.dispatch(
      client,
      discord.makeFractalInteraction({
        sub: 'status',
        userId: HOST,
        channel: discord.makeNonThreadChannel(),
      }),
    );
    expect(discord.calls.at(-1)?.content).toBe('Use this inside the fractal thread.');
  });
});

describe('/fractal status', () => {
  it('shows votes, who is missing and the bar, privately', async () => {
    const g = await game(4);
    await g.vote('p1', 'p2');
    const posts = g.posts().length;
    const said = await g.run('status');
    expect(said).toContain('Votes needed for a level: 3 of 4');
    expect(said).toContain('<@p2> 1');
    expect(said).toContain('Still to vote: <@p2>, <@p3>, <@p4>');
    expect(g.posts()).toHaveLength(posts);
  });
});

describe('/fractal pause and resume', () => {
  it('no vote counts while paused, also after a restart, and votes from before are kept', async () => {
    const g = await game(3);
    await g.vote('p1', 'p2');
    await g.run('pause');
    expect(await g.run('pause')).toContain('already paused');
    expect(await g.vote('p2', 'p2')).toContain('paused');
    await g.restart();
    expect(await g.vote('p2', 'p2')).toContain('paused');
    expect(g.sb.rowsOf('discord_fractal_votes')).toHaveLength(1);

    expect(await g.run('resume')).toBe('Done.');
    expect(g.buttons()).toEqual(['p1', 'p2', 'p3']);
    expect(await g.run('resume')).toContain('not paused');
    await g.vote('p2', 'p2');
    await g.vote('p3', 'p2');
    expect(g.posts().at(-1)).toContain('Level 6: <@p2>');
  });

  it('a paused game still blocks a second /start in the thread', async () => {
    const g = await game(3);
    await g.run('pause');
    await g.start();
    expect(g.sb.rowsOf('fractal_sessions')).toHaveLength(1);
    expect(String(g.discord.calls.at(-1)?.content)).toContain('already open');
  });

  it('a removal during the pause is counted on resume, not before', async () => {
    const g = await game(4);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    await g.run('pause');
    await g.run('remove', { person: 'p4' });
    expect((await g.saved())?.winners).toEqual([]);
    await g.run('resume');
    expect(g.posts().at(-1)).toContain('Level 6: <@p1>');
    expect((await g.saved())?.winners).toEqual([{ level: 6, discordId: 'p1' }]);
  });
});

describe('/fractal reset_votes', () => {
  it('clears this level only, and survives a restart', async () => {
    const g = await game(3);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    await g.vote('p1', 'p2');
    expect(await g.run('reset_votes')).toBe('Done.');
    await g.restart();
    const state = await g.saved();
    expect(state?.votes).toEqual({});
    expect(state?.winners).toEqual([{ level: 6, discordId: 'p1' }]);
    // The three votes of the decided level are history and stay.
    expect(g.sb.rowsOf('discord_fractal_votes')).toHaveLength(3);
  });

  it('works before anyone has voted', async () => {
    const g = await game(3);
    expect(await g.run('reset_votes')).toBe('Done.');
  });
});

describe('/fractal remove', () => {
  it.each(['strict_majority', 'half_first'])(
    '%s: the vote goes, the bar moves, and both survive a restart',
    async (rule) => {
      const g = await game(6, rule);
      await g.vote('p6', 'p1');
      await g.vote('p2', 'p1');
      expect(await g.run('remove', { person: 'p6' })).toBe('Done.');
      expect(g.posts().at(-1)).toContain('<@host-1> removed <@p6>');
      expect(g.posts().at(-1)).toContain('Votes needed for a level: 3 of 5');
      expect(g.buttons()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
      await g.restart();
      expect(await g.vote('p6', 'p1')).toContain('not in this group');
      expect(await g.vote('p3', 'p6')).toContain('not up for this level');
      const state = await g.saved();
      expect(state?.votes).toEqual({ p2: 'p1' });
      expect(state?.participants).toHaveLength(5);
      expect(g.sb.rowsOf('fractal_sessions')[0].participant_count).toBe(5);
      expect(g.sb.rowsOf('discord_fractal_rounds')[0].votes_needed).toBe(3);
    },
  );

  it('unsticks a level that was only waiting for that person', async () => {
    const g = await game(4);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    await g.run('remove', { person: 'p4' });
    expect(g.posts().at(-1)).toContain('The votes already cast decide it. Level 6: <@p1>');
    expect((await g.saved())?.currentLevel).toBe(5);
  });

  it('a level holder keeps the level and the Respect after a restart', async () => {
    const g = await game(3);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    await g.run('remove', { person: 'p1' });
    expect(g.posts().at(-1)).toContain('they keep level 6');
    await g.restart();
    expect(await g.vote('p1', 'p2')).toContain('not in this group');
    await g.vote('p2', 'p3');
    await g.vote('p3', 'p3');
    expect(
      g.sb.rowsOf('fractal_scores').map((r) => [r.discord_id, r.respect_points]),
    ).toEqual([['p1', 110], ['p3', 68], ['p2', 42]]);
  });

  it('refuses a stranger and refuses to leave one ranked person', async () => {
    const g = await game(2);
    const before = structuredClone(g.sb.tables);
    expect(await g.run('remove', { person: 'nobody' })).toContain('not in this group');
    expect(await g.run('remove', { person: 'p1' })).toContain('fewer than 2');
    expect(g.sb.tables).toEqual(before);
  });

  it('if a save fails halfway, says so and carries on from the database', async () => {
    const g = await game(4);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    g.sb.failNext('discord_fractal_votes', 'delete');
    expect(await g.run('remove', { person: 'p4' })).toContain('did not finish');
    expect(await g.run('status')).toContain('of 3');
    await g.run('pause');
    await g.run('resume');
    expect(g.posts().at(-1)).toContain('Level 6: <@p1>');
  });
});

describe('/fractal add', () => {
  it.each(['strict_majority', 'half_first'])(
    '%s: a late person gets a button, a vote and a place, also after a restart',
    async (rule) => {
      const g = await game(3, rule);
      expect(await g.run('add', { person: 'late' })).toBe('Done.');
      expect(g.posts().at(-1)).toContain('<@host-1> added <@late>');
      expect(g.posts().at(-1)).toContain(
        `Votes needed for a level: ${rule === 'half_first' ? 2 : 3} of 4`,
      );
      expect(g.buttons()).toEqual(['p1', 'p2', 'p3', 'late']);
      expect(g.discord.calls.some((c) => c.type === 'memberAdd' && c.discordId === 'late')).toBe(true);
      await g.restart();
      expect(await g.vote('late', 'late')).toContain('voted for <@late>');
      expect(g.sb.rowsOf('fractal_sessions')[0].participant_count).toBe(4);
    },
  );

  it('intro-only: votes, has no button, and still works in a full group', async () => {
    const g = await game(6);
    expect(await g.run('add', { person: 'late' })).toContain('already has 6 ranked');
    expect(await g.run('add', { person: 'late', intro: true })).toBe('Done.');
    expect(g.buttons()).not.toContain('late');
    await g.restart();
    expect(await g.vote('late', 'p1')).toContain('voted for');
    const state = await g.saved();
    expect(state?.introVoters?.map((p) => p.discordId)).toEqual(['late']);
    expect(state?.participants).toHaveLength(6);
  });

  it('refuses a bot and someone already here', async () => {
    const g = await game(3);
    expect(await g.run('add', { person: 'robot', bot: true })).toContain('bot cannot');
    expect(await g.run('add', { person: 'p1' })).toContain('already in this group');
  });

  it('someone removed and added back has one roster row', async () => {
    const g = await game(4);
    await g.run('remove', { person: 'p4' });
    await g.run('add', { person: 'p4', intro: true });
    expect(g.sb.rowsOf('discord_roster').filter((r) => r.discord_id === 'p4')).toHaveLength(1);
    expect((await g.saved())?.introVoters?.map((p) => p.discordId)).toEqual(['p4']);
  });

  it('a level holder who comes back stays ranked, even when added as intro', async () => {
    const g = await game(3);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    await g.run('remove', { person: 'p1' });
    await g.run('add', { person: 'p1', intro: true });
    expect(g.posts().at(-1)).toContain('They keep level 6 and vote again');
    const state = await g.saved();
    expect(state?.participants).toHaveLength(3);
    expect(state?.leftIds).toBeUndefined();
    expect(state?.introVoters).toBeUndefined();
  });

  it('changes nothing if Discord will not let them into the thread', async () => {
    const g = await game(3);
    const before = structuredClone(g.sb.tables);
    vi.spyOn(g.thread.members, 'add').mockRejectedValue(new Error('Missing Access'));
    expect(await g.run('add', { person: 'late' })).toContain('Missing Access');
    expect(g.sb.tables).toEqual(before);
  });
});

describe('/fractal host', () => {
  it('moves the right to run /fractal, and that survives a restart', async () => {
    const g = await game(3);
    expect(await g.run('host', { person: 'p1' })).toBe('Done.');
    expect(g.posts().at(-1)).toBe('<@host-1> made <@p1> the host of this fractal.');
    await g.restart();
    expect(await g.run('status', {}, HOST)).toContain('Only the host');
    expect(await g.run('status', {}, 'p1')).toContain('Host: <@p1>');
  });

  it('refuses the current host and someone outside the group', async () => {
    const g = await game(3);
    expect(await g.run('host', { person: HOST })).toContain('already the host');
    expect(await g.run('host', { person: 'stranger' })).toContain('someone in this group');
  });
});

describe('/fractal end', () => {
  it('saves no scores, keeps the decided level on record, and frees the thread', async () => {
    const g = await game(3);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    expect(await g.run('end')).toBe('Done.');
    expect(g.sb.rowsOf('fractal_scores')).toEqual([]);
    expect(g.posts().at(-1)).toContain('Level 6: <@p1>');
    expect(g.sb.rowsOf('fractal_sessions')[0]).toMatchObject({ status: 'completed' });
    expect(String(g.sb.rowsOf('fractal_sessions')[0].notes)).toContain('No scores were saved');
    // ZAO OS lists recent games by this link; an unscored one is not a result.
    expect(g.sb.rowsOf('fractal_sessions')[0].discord_thread_id).toBeNull();
    expect(await g.vote('p1', 'p2')).toContain('not open');

    await g.start();
    expect(g.sb.rowsOf('fractal_sessions')).toHaveLength(2);
    // The ended game and the new one share a thread. Reload finds the new one.
    await g.restart();
    expect(await g.vote('p1', 'p2')).toContain('voted for');
    expect((await g.saved())?.winners).toEqual([]);
  });

  it('works on a paused game after a restart', async () => {
    const g = await game(3);
    await g.run('pause');
    await g.restart();
    expect(await g.run('end')).toBe('Done.');
    expect(await g.saved()).toBeUndefined();
  });
});

describe('commands and votes at the same moment', () => {
  it('a vote and the removal of that voter do not undo each other', async () => {
    const g = await game(4);
    await Promise.all([
      g.vote('p1', 'p2'),
      g.run('remove', { person: 'p4' }),
      g.vote('p4', 'p2'),
      g.vote('p3', 'p2'),
    ]);
    const state = await g.saved();
    expect(state?.votes).toEqual({ p1: 'p2', p3: 'p2' });
    expect(state?.participants).toHaveLength(3);
    await g.vote('p2', 'p2');
    expect(g.posts().at(-1)).toContain('Level 6: <@p2>');
  });

  it('a vote queued behind pause is refused', async () => {
    const g = await game(3);
    await Promise.all([g.run('pause'), g.vote('p1', 'p2')]);
    expect(g.sb.rowsOf('discord_fractal_votes')).toHaveLength(0);
  });
});

describe('late clicks', () => {
  const buttonFor = (ids: string[], candidate: string) => ids.find((id) => id.endsWith(`:${candidate}`))!;

  it('half_first, six at once and split 3-3: the click after the decision is refused', async () => {
    const g = await game(6, 'half_first');
    const picks = ['p1', 'p2', 'p1', 'p2', 'p1', 'p2'];
    await Promise.all(picks.map((c, i) => g.vote(`p${i + 1}`, c)));
    const state = await g.saved();
    expect(state?.winners).toEqual([{ level: 6, discordId: 'p1' }]);
    expect(state?.votes).toEqual({});
    const refused = g.discord.calls.filter((c) => c.type === 'followUp').at(-1)?.payload as {
      content: string;
      flags?: number;
    };
    expect(refused.content).toContain('earlier level or game');
    expect(refused.flags).toBe(MessageFlags.Ephemeral);
  });

  it('buttons from an ended game do not vote in the next one, also after a restart', async () => {
    const g = await game(3);
    const old = buttonFor(g.discord.postedButtons(g.thread.id), 'p2');
    await g.run('end');
    await g.start();
    expect(await g.vote('p1', 'p2', old)).toContain('earlier level or game');
    await g.restart();
    expect(await g.vote('p1', 'p2', old)).toContain('earlier level or game');
    expect(g.sb.rowsOf('discord_fractal_votes')).toEqual([]);
    expect(await g.vote('p1', 'p2')).toContain('voted for');
  });

  it('a button from before this version is refused, not ignored and not counted', async () => {
    const g = await game(3);
    expect(await g.vote('p1', 'p2', `fractal_vote:${g.thread.id}:p2`)).toContain(
      'earlier level or game',
    );
    expect(g.sb.rowsOf('discord_fractal_votes')).toEqual([]);
  });
});

describe('when the last save fails after the scores are stored', () => {
  /** Three people, both levels voted, scores in, "completed" not written. */
  async function halfSaved() {
    const g = await game(3);
    for (const v of ['p1', 'p2', 'p3']) await g.vote(v, 'p1');
    await g.vote('p1', 'p2');
    await g.vote('p2', 'p2');
    g.sb.failNext('fractal_sessions', 'update');
    await g.vote('p3', 'p2');
    expect(g.sb.rowsOf('fractal_scores')).toHaveLength(3);
    expect(g.sb.rowsOf('fractal_sessions')[0].status).toBe('active');
    return g;
  }
  const scores = (g: Awaited<ReturnType<typeof game>>) =>
    g.sb.rowsOf('fractal_scores').map((r) => [r.discord_id, r.respect_points]);
  const RESULT = [['p1', 110], ['p2', 68], ['p3', 42]];

  it('end finishes the save and does not claim that nothing was saved', async () => {
    const g = await halfSaved();
    expect(await g.run('status')).toContain('not fully saved');
    expect(await g.run('end')).toBe('Done.');
    expect(g.posts().at(-1)).toContain('Fractal complete and recorded');
    expect(g.posts().join()).not.toContain('No Respect was saved');
    expect(scores(g)).toEqual(RESULT);
    const row = g.sb.rowsOf('fractal_sessions')[0];
    expect(row.status).toBe('completed');
    expect(row.notes).toBeNull();
  });

  it('voting differently afterwards changes neither the result nor the scores', async () => {
    const g = await halfSaved();
    const rounds = structuredClone(g.sb.rowsOf('discord_fractal_rounds'));
    for (const v of ['p1', 'p2', 'p3']) {
      expect(await g.vote(v, 'p3')).toContain('not fully saved');
    }
    expect(g.sb.rowsOf('discord_fractal_rounds')).toEqual(rounds);
    expect(scores(g)).toEqual(RESULT);
    await g.run('end');
    expect(scores(g)).toEqual(RESULT);
  });

  it.each(['pause', 'reset_votes', 'add', 'remove'])('%s cannot reopen it', async (sub) => {
    const g = await halfSaved();
    const before = structuredClone(g.sb.tables);
    expect(await g.run(sub, { person: sub === 'add' ? 'late' : 'p3' })).toContain('not fully saved');
    expect(g.sb.tables).toEqual(before);
  });

  it('end also finishes when the scores themselves failed to save', async () => {
    const g = await game(2);
    await g.vote('p1', 'p1');
    g.sb.failNext('fractal_scores', 'insert');
    await g.vote('p2', 'p1');
    expect(g.sb.rowsOf('fractal_scores')).toEqual([]);
    await g.run('end');
    expect(scores(g)).toEqual([['p1', 110], ['p2', 68]]);
  });

  it('end: saved scores that do not match are refused, reported and left alone', async () => {
    const g = await halfSaved();
    g.sb.rowsOf('fractal_scores')[1].respect_points = 110;
    const before = structuredClone(g.sb.tables);
    const said = await g.run('end');
    expect(said).toContain('do not match');
    expect(said).toContain('Nothing was changed');
    expect(g.sb.tables).toEqual(before);
  });

  it('end: scores saved while levels are still open are refused and left alone', async () => {
    const g = await game(3);
    g.sb.rowsOf('fractal_scores').push({
      id: 'x',
      session_id: g.sb.rowsOf('fractal_sessions')[0].id,
      discord_id: 'p2',
    });
    const before = structuredClone(g.sb.tables);
    expect(await g.run('end')).toContain('Nothing was changed');
    expect(g.sb.tables).toEqual(before);
  });

  it('a deciding vote: saved scores that do not match stop it, and the host is told', async () => {
    const g = await game(2);
    await g.vote('p1', 'p1');
    g.sb.rowsOf('fractal_scores').push({
      id: 'x',
      session_id: g.sb.rowsOf('fractal_sessions')[0].id,
      discord_id: 'p2',
      rank: 1,
      level: 6,
      score: 110,
      respect_points: 110,
    });
    const before = structuredClone(g.sb.tables);
    const said = await g.vote('p2', 'p1');
    expect(said).toContain('do not match');
    expect(said).toContain(`<@${HOST}>`);
    expect(g.sb.tables).toEqual(before);
  });
});

describe('a host who is removed', () => {
  it('loses /fractal for this game, also after a restart and after coming back', async () => {
    const g = await game(4);
    await g.run('host', { person: 'p1' });
    const admin = { permissions: [PermissionFlagsBits.Administrator] };
    await g.run('remove', { person: 'p1', ...admin }, 'adm');
    expect(g.posts().at(-1)).toContain('no host');
    expect(await g.run('status', {}, 'p1')).toContain('Only the host');
    await g.restart();
    expect(await g.run('status', {}, 'p1')).toContain('Only the host');
    await g.run('add', { person: 'p1', ...admin }, 'adm');
    expect(await g.run('status', {}, 'p1')).toContain('Only the host');
    expect(await g.run('host', { person: 'p2', ...admin }, 'adm')).toBe('Done.');
    expect(await g.run('status', {}, 'p2')).toContain('Host: <@p2>');
  });

  it('loses it even if the save stopped right after the removal', async () => {
    const g = await game(4);
    await g.run('host', { person: 'p1' });
    g.sb.failNext('fractal_sessions', 'update');
    await g.run('remove', { person: 'p1', permissions: [PermissionFlagsBits.Administrator] }, 'adm');
    expect(await g.run('status', {}, 'p1')).toContain('Only the host');
  });
});

describe('a split /start', () => {
  it('a command in a new thread waits until that game is fully saved', async () => {
    const discord = fakeDiscord();
    const sb = memorySupabase();
    const client = discord.makeClient();
    registerGameCommands(client, sb as never);
    registerHostCommands(client, sb as never);
    const fresh = discord.makeThread({ id: 'split-new' });
    const parent = discord.makeParentChannel({ id: 'par', createOutcomes: { 0: { thread: fresh } } });
    const members = Array.from({ length: 7 }, (_, i) => ({ id: `s${i}` }));
    const thread = discord.makeThread({ id: 'split-old', members, parent });

    // The session row exists, the roster does not yet: exactly the bad moment.
    const from = sb.from.bind(sb);
    let early: Promise<void> | undefined;
    vi.spyOn(sb, 'from').mockImplementation((table: string) => {
      const real = from(table);
      if (table !== 'discord_roster' || early) return real;
      early = discord.dispatch(
        client,
        discord.makeFractalInteraction({ sub: 'status', userId: HOST, channel: fresh }),
      );
      // A slow write, so an unqueued command would read the empty roster.
      const slowInsert = async (payload: Record<string, unknown>[]) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return real.insert(payload);
      };
      return { ...real, insert: slowInsert as never };
    });
    await discord.dispatch(
      client,
      discord.makeChatInputInteraction({ meetingNumber: 9, channel: thread, userId: HOST }),
    );
    await early;
    const replies = discord.calls.filter((c) => c.type === 'editReply').map((c) => String(c.content));
    expect(replies.some((r) => r.includes('Votes needed for a level: 3 of 4'))).toBe(true);
  });
});
