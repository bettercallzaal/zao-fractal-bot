import { describe, expect, it, vi } from 'vitest';
import { startSession, type Participant } from '../game/session.js';
import { registerGameCommands, startCommand, votingPrompt } from './gameCommands.js';
import { fakeDiscord } from './testing/fakeDiscord.js';
import { fakeSupabase } from '../lib/testing/fakeSupabase.js';

function participant(id: string): Participant {
  return { discordId: id, displayName: `User ${id}`, wallet: null };
}

describe('votingPrompt', () => {
  it('counts voters, not participants: the bug this task fixes', () => {
    // 4 present voters + 2 async entrants (the largest mixed group the
    // MAX_GROUP_MEMBERS cap of 6 allows). This used to read "all 6 have
    // voted" using participants.length, while the round actually resolves
    // once the 4 voters have voted.
    const participants = ['v1', 'v2', 'v3', 'v4', 'a1', 'a2'].map(participant);
    const state = startSession({
      threadId: 't1',
      meetingNumber: 1,
      groupNumber: '1',
      participants,
      asyncEntrantIds: ['a1', 'a2'],
    });

    const prompt = votingPrompt(state, 2);

    expect(prompt).toContain('all 4 present');
    expect(prompt).not.toContain('all 6');
  });

  it('omits the async note entirely when there are no async entrants', () => {
    const participants = ['v1', 'v2'].map(participant);
    const state = startSession({
      threadId: 't1',
      meetingNumber: 1,
      groupNumber: '1',
      participants,
    });

    const prompt = votingPrompt(state, 1);

    expect(prompt).not.toContain('async');
  });

  it('uses singular wording for exactly one async entrant', () => {
    const participants = ['v1', 'v2', 'v3', 'a1'].map(participant);
    const state = startSession({
      threadId: 't1',
      meetingNumber: 1,
      groupNumber: '1',
      participants,
      asyncEntrantIds: ['a1'],
    });

    const prompt = votingPrompt(state, 0);

    expect(prompt).toContain('1 async entrant is ranked but do not vote.');
  });

  it('uses plural wording for more than one async entrant', () => {
    const participants = ['v1', 'v2', 'v3', 'v4', 'a1', 'a2'].map(participant);
    const state = startSession({
      threadId: 't1',
      meetingNumber: 1,
      groupNumber: '1',
      participants,
      asyncEntrantIds: ['a1', 'a2'],
    });

    const prompt = votingPrompt(state, 3);

    expect(prompt).toContain('2 async entrants are ranked but do not vote.');
  });

  it('says what the active vote rule really does', () => {
    const state = startSession({
      threadId: 't1',
      meetingNumber: 1,
      groupNumber: '1',
      participants: ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'].map(participant),
    });
    expect(votingPrompt(state, 6)).toContain('once all 6 present have voted');
    vi.stubEnv('VOTE_RULE', 'half_first');
    try {
      expect(votingPrompt(state, 6)).toContain('first to reach 3 of 6 votes');
      expect(votingPrompt(state, 6)).not.toContain('majority');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('renders the awaiting count as given', () => {
    const participants = ['v1', 'v2'].map(participant);
    const state = startSession({
      threadId: 't1',
      meetingNumber: 1,
      groupNumber: '1',
      participants,
    });

    expect(votingPrompt(state, 5)).toContain('5 still to vote');
  });
});

describe('startCommand', () => {
  it('the group option is optional, so a 7+ person thread does not need one supplied', () => {
    // Splitting assigns group numbers itself (1..N); a facilitator running
    // /start on a large thread should not have to pick one that gets
    // overridden anyway.
    const json = startCommand.toJSON();
    const groupOption = json.options?.find((o) => o.name === 'group');
    expect(groupOption).toBeDefined();
    expect(groupOption?.required).toBeFalsy();
  });

  it('the meeting option stays required', () => {
    const json = startCommand.toJSON();
    const meetingOption = json.options?.find((o) => o.name === 'meeting');
    expect(meetingOption?.required).toBe(true);
  });

  it('is not runnable by every member', () => {
    // /start writes fractal_sessions and fractal_scores rows, which are the
    // same rows a human reads when building an onchain award proposal.
    // MIN_GROUP_MEMBERS is 2 and a two-person majority is unanimity, so with no
    // gate any two accounts could rank each other into a plausible 110/68
    // result against a real meeting number. This test exists so nobody removes
    // the gate without reading that sentence.
    const json = startCommand.toJSON();
    expect(json.default_member_permissions).toBeTruthy();
    expect(json.default_member_permissions).not.toBe('0');
  });
});

// These drive handleStart and handleVote (both unexported) through the real
// public entry point, registerGameCommands - see src/discord/testing/
// fakeDiscord.ts's header for what is genuinely real here (Client,
// Collection) versus a narrow cast (interactions, threads). Before this file,
// nothing under here had ever executed: the split path landed today with no
// way to run it at all.
const sessionInsertOk = { 'fractal_sessions.insert': { data: { id: 'session-1' }, error: null } };

describe('handleStart via registerGameCommands', () => {
  it('6 or fewer participants: one session, in the current thread, no threads created', async () => {
    const discord = fakeDiscord();
    const sb = fakeSupabase({ results: sessionInsertOk });

    const members = [
      { id: 'v1', displayName: 'User v1' },
      { id: 'v2', displayName: 'User v2' },
      { id: 'v3', displayName: 'User v3' },
      { id: 'v4', displayName: 'User v4' },
      { id: 'v5', displayName: 'User v5' },
      { id: 'v6', displayName: 'User v6' },
      // Exercises the bot filter, not just assumes it.
      { id: 'bot1', displayName: 'A Bot', bot: true },
    ];
    const thread = discord.makeThread({ id: 'thread-main', members });
    const interaction = discord.makeChatInputInteraction({ meetingNumber: 111, channel: thread });

    const client = discord.makeClient();
    registerGameCommands(client, sb as never);
    await discord.dispatch(client, interaction);

    expect(discord.calls.filter((c) => c.type === 'threadCreate')).toHaveLength(0);

    const sends = discord.calls.filter((c) => c.type === 'send');
    expect(sends).toHaveLength(1);
    expect(sends[0].threadId).toBe('thread-main');

    const editReplies = discord.calls.filter((c) => c.type === 'editReply');
    expect(editReplies).toHaveLength(1);
    expect(String(editReplies[0].content)).toContain('6 members');

    const roster = sb.calls.find((c) => c.table === 'discord_roster')?.payload as {
      discord_id: string;
    }[];
    expect(roster).toHaveLength(6);
    expect(roster.some((r) => r.discord_id === 'bot1')).toBe(false);
  });

  it('7 participants: splits into two threads in the parent channel, 4 and 3 members', async () => {
    const discord = fakeDiscord();
    const sb = fakeSupabase({ results: sessionInsertOk });

    const parent = discord.makeParentChannel({ id: 'parent-1' });
    const members = [
      { id: 'v1' },
      { id: 'v2' },
      { id: 'v3' },
      { id: 'v4' },
      { id: 'v5' },
      { id: 'v6' },
      { id: 'v7' },
      { id: 'bot1', bot: true },
    ];
    const thread = discord.makeThread({ id: 'thread-orig', members, parent });
    const interaction = discord.makeChatInputInteraction({ meetingNumber: 222, channel: thread });

    const client = discord.makeClient();
    registerGameCommands(client, sb as never);
    await discord.dispatch(client, interaction);

    const creates = discord.calls.filter((c) => c.type === 'threadCreate');
    expect(creates).toHaveLength(2);
    expect(creates[0].name).toBe('ZAO Fractal 222 - Group 1');
    expect(creates[1].name).toBe('ZAO Fractal 222 - Group 2');
    // Discord threads cannot nest, so both split threads MUST be created on
    // the parent text channel, never on the thread /start ran in - this is
    // the load-bearing detail of the whole split design, not just a naming
    // detail. (The fake thread object has no `.threads` at all, so a
    // regression that targeted it would already throw rather than reach this
    // point - this assertion is what makes that guarantee visible to a
    // reader instead of merely structural.)
    expect(creates.every((c) => c.parentId === 'parent-1')).toBe(true);

    const group1ThreadId = creates[0].threadId as string;
    const group2ThreadId = creates[1].threadId as string;
    const addsFor = (threadId: string) =>
      discord.calls.filter((c) => c.type === 'memberAdd' && c.threadId === threadId);
    expect(addsFor(group1ThreadId)).toHaveLength(4);
    expect(addsFor(group2ThreadId)).toHaveLength(3);

    const sendsFor = (threadId: string) =>
      discord.calls.filter((c) => c.type === 'send' && c.threadId === threadId);
    expect(sendsFor(group1ThreadId)).toHaveLength(1);
    expect(sendsFor(group2ThreadId)).toHaveLength(1);

    // Each group is its own session, keyed by its own thread.
    const sessionInserts = sb.calls.filter(
      (c) => c.table === 'fractal_sessions' && c.op === 'insert',
    );
    expect(sessionInserts).toHaveLength(2);
    const threadIds = sessionInserts.map((c) => (c.payload as { thread_id: string }).thread_id);
    expect(new Set(threadIds)).toEqual(new Set([group1ThreadId, group2ThreadId]));

    // Member routing, not just member counts: the roster createSession wrote
    // to discord_roster for a given group (see gameRepo.ts) has to be the
    // exact same set of discordIds that landed in that SAME group's thread
    // via thread.members.add() - a swap between which group's participants
    // get added to which thread, versus which group's participants get
    // recorded against which session, would slip past a count-only check
    // whenever the two groups happen to be the same size. The allocation
    // itself (who ends up in group 1 vs group 2) is covered by
    // src/game/split.test.ts and is randomized here (planSplitGroups
    // shuffles), so this checks the adapter's routing, not the allocation.
    const rosterInserts = sb.calls.filter(
      (c) => c.table === 'discord_roster' && c.op === 'insert',
    );
    expect(rosterInserts).toHaveLength(2);
    sessionInserts.forEach((sessionInsert, i) => {
      // Each fractal_sessions insert is immediately followed, within the same
      // split-loop iteration, by that group's discord_roster insert (see
      // createSession in gameRepo.ts) - so index i lines the two filtered
      // lists up on the same iteration/thread.
      const threadId = (sessionInsert.payload as { thread_id: string }).thread_id;
      const rosterIds = (rosterInserts[i].payload as { discord_id: string }[])
        .map((r) => r.discord_id)
        .sort();
      const addedIds = addsFor(threadId)
        .map((c) => c.discordId as string)
        .sort();
      expect(rosterIds).toEqual(addedIds);
    });

    const editReplies = discord.calls.filter((c) => c.type === 'editReply');
    expect(editReplies).toHaveLength(1);
    const summary = String(editReplies[0].content);
    expect(summary).toContain('Split into 2 groups.');
    expect(summary).toContain(`Group 1: started in <#${group1ThreadId}>.`);
    expect(summary).toContain(`Group 2: started in <#${group2ThreadId}>.`);
  });

  it('not run inside a thread: replies with guidance and creates nothing', async () => {
    const discord = fakeDiscord();
    const sb = fakeSupabase();

    const channel = discord.makeNonThreadChannel();
    const interaction = discord.makeChatInputInteraction({ meetingNumber: 111, channel });

    const client = discord.makeClient();
    registerGameCommands(client, sb as never);
    await discord.dispatch(client, interaction);

    const editReplies = discord.calls.filter((c) => c.type === 'editReply');
    expect(editReplies).toHaveLength(1);
    expect(editReplies[0].content).toBe('Run /start inside the fractal thread.');
    expect(discord.calls.filter((c) => c.type === 'threadCreate')).toHaveLength(0);
    expect(sb.calls).toHaveLength(0);
  });

  it('a failure partway through a split names which groups exist and which do not, and leaves the created thread alone', async () => {
    const discord = fakeDiscord();
    const sb = fakeSupabase({ results: sessionInsertOk });

    const parent = discord.makeParentChannel({
      id: 'parent-1',
      createOutcomes: { 1: { fail: new Error('discord is down') } },
    });
    const members = [
      { id: 'v1' },
      { id: 'v2' },
      { id: 'v3' },
      { id: 'v4' },
      { id: 'v5' },
      { id: 'v6' },
      { id: 'v7' },
    ];
    const thread = discord.makeThread({ id: 'thread-orig', members, parent });
    const interaction = discord.makeChatInputInteraction({ meetingNumber: 333, channel: thread });

    const client = discord.makeClient();
    registerGameCommands(client, sb as never);
    await discord.dispatch(client, interaction);

    const creates = discord.calls.filter((c) => c.type === 'threadCreate');
    expect(creates).toHaveLength(2);
    expect(creates[0].ok).toBe(true);
    expect(creates[1].ok).toBe(false);

    const group1ThreadId = creates[0].threadId as string;
    expect(
      discord.calls.filter((c) => c.type === 'memberAdd' && c.threadId === group1ThreadId),
    ).toHaveLength(4);
    expect(
      discord.calls.filter((c) => c.type === 'send' && c.threadId === group1ThreadId),
    ).toHaveLength(1);

    // The fake harness has no delete concept at all for a thread - there is
    // nothing production code could have called even if it tried to roll
    // group 1's thread back.
    expect(discord.calls.some((c) => c.type.toLowerCase().includes('delete'))).toBe(false);

    const editReplies = discord.calls.filter((c) => c.type === 'editReply');
    expect(editReplies).toHaveLength(1);
    const summary = String(editReplies[0].content);
    expect(summary).toContain('NOT all of them started');
    expect(summary).toContain(`Group 1: started in <#${group1ThreadId}>.`);
    expect(summary).toContain(
      'Group 2 (ZAO Fractal 333 - Group 2): FAILED - Error: discord is down.',
    );

    // Only the group that actually started ever wrote a session row.
    expect(
      sb.calls.filter((c) => c.table === 'fractal_sessions' && c.op === 'insert'),
    ).toHaveLength(1);
  });
});

describe('handleVote via registerGameCommands', () => {
  it('a vote is recorded and, once everyone has voted, the round advances', async () => {
    const discord = fakeDiscord();
    const sb = fakeSupabase({
      results: {
        ...sessionInsertOk,
        'discord_fractal_rounds.select': { data: { id: 'round-1' }, error: null },
      },
    });

    const members = [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }];
    const thread = discord.makeThread({ id: 'thread-vote', members });
    const startInteraction = discord.makeChatInputInteraction({
      meetingNumber: 111,
      channel: thread,
    });

    const client = discord.makeClient();
    registerGameCommands(client, sb as never);
    await discord.dispatch(client, startInteraction);

    const vote = (voterId: string, candidateId: string) =>
      discord.dispatch(
        client,
        discord.makeButtonInteraction({
          customId: discord.voteId('thread-vote', candidateId),
          userId: voterId,
          channel: thread,
        }),
      );

    // v1 -> v3, v2 -> v3: two of three votes in, consensus rule holds the
    // round open until everyone has spoken, majority or not.
    await vote('v1', 'v3');
    await vote('v2', 'v3');
    expect(discord.calls.filter((c) => c.type === 'followUp')).toHaveLength(2);
    expect(
      discord.calls.filter((c) => c.type === 'send' && c.threadId === 'thread-vote'),
    ).toHaveLength(1); // still just the /start prompt - no round has resolved

    // v3 -> v1, the last voter: now everyone has spoken, and v3 has 2 of 3 -
    // a strict majority - so the round advances.
    await vote('v3', 'v1');

    const replies = discord.calls.filter((c) => c.type === 'followUp');
    expect(replies).toHaveLength(3);
    const lastReplyContent = (replies[2].payload as { content: string }).content;
    expect(lastReplyContent).toBe('<@v3> voted for <@v1>');

    const sends = discord.calls.filter((c) => c.type === 'send' && c.threadId === 'thread-vote');
    expect(sends).toHaveLength(2); // the /start prompt, then the round-advance message
    const advanceContent = (sends[1].payload as { content: string }).content;
    expect(advanceContent).toContain('Level 6: <@v3>');
    expect(advanceContent).toContain('Level 5.');

    const voteWrites = sb.calls.filter(
      (c) => c.table === 'discord_fractal_votes' && c.op === 'upsert',
    );
    expect(voteWrites).toHaveLength(3);
    const roundResolutions = sb.calls.filter(
      (c) => c.table === 'discord_fractal_rounds' && c.op === 'update',
    );
    expect(roundResolutions).toHaveLength(1);
  });
});

describe('/start with intro-only people (ORD-1895)', () => {
  it('8 in the thread, 2 intro: 6 are ranked candidates, intro people vote but have no button', async () => {
    const discord = fakeDiscord();
    const sb = fakeSupabase({
      results: {
        ...sessionInsertOk,
        'discord_fractal_rounds.select': { data: { id: 'round-1' }, error: null },
      },
    });
    const ids = ['100000000000000001', '100000000000000002', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    const thread = discord.makeThread({ id: 'thread-intro', members: ids.map((id) => ({ id })) });
    const client = discord.makeClient();
    registerGameCommands(client, sb as never);
    await discord.dispatch(
      client,
      discord.makeChatInputInteraction({ meetingNumber: 7, channel: thread, intro: '<@100000000000000001> <@!100000000000000002>' }),
    );

    // Roster rows: 6 candidates, then 2 intro rows tagged sources=['intro'].
    const rosterInserts = sb.calls.filter((c) => c.table === 'discord_roster' && c.op === 'insert');
    expect(rosterInserts).toHaveLength(2);
    const candidateRows = rosterInserts[0].payload as { discord_id: string }[];
    const introRows = rosterInserts[1].payload as { discord_id: string; sources: string[] }[];
    expect(candidateRows.map((r) => r.discord_id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    expect(introRows.map((r) => r.discord_id)).toEqual(['100000000000000001', '100000000000000002']);
    expect(introRows.every((r) => r.sources.includes('intro'))).toBe(true);
    const session = sb.calls.find((c) => c.table === 'fractal_sessions' && c.op === 'insert');
    expect((session?.payload as { participant_count: number }).participant_count).toBe(6);

    // An intro person's vote is accepted and recorded.
    await discord.dispatch(
      client,
      discord.makeButtonInteraction({
        customId: discord.voteId('thread-intro', 'p1'),
        userId: '100000000000000001',
        channel: thread,
      }),
    );
    expect(
      sb.calls.filter((c) => c.table === 'discord_fractal_votes' && c.op === 'upsert'),
    ).toHaveLength(1);
  });
});
