import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { completeSession, createSession, loadSessionByThread, recordVote } from './gameRepo.js';
import { startSession, votesNeeded } from '../game/session.js';
import { fakeSupabase } from './testing/fakeSupabase.js';

const state = startSession({
  threadId: 'thread-1',
  meetingNumber: 111,
  groupNumber: '1',
  participants: [
    { discordId: 'u1', displayName: 'One', wallet: '0x1' },
    { discordId: 'u2', displayName: 'Two', wallet: null },
  ],
});

const sessionInsertOk = { 'fractal_sessions.insert': { data: { id: 'sess-1' }, error: null } };

// createSession writes fractal_sessions.meeting_number, a column
// 0005_respect_game.sql adds via `alter table ... add column if not
// exists`. The live ZAO OS database doesn't have it yet (those migrations
// have never been applied there - a tracked deployment gap, see
// pendingMigrationColumns() in schemaFromMigrations.ts), but the column is
// real and pending, not a typo - so buildSchema() unions it into
// fractal_sessions's known columns from the ZAO OS snapshot, and these
// tests pass. A genuine unknown column on this table (a typo like
// `meetingnumber`) is still rejected; see
// src/lib/testing/schemaFromMigrations.test.ts for both cases.
describe('createSession', () => {
  it('writes an active session row carrying the meeting number', async () => {
    const sb = fakeSupabase({ results: sessionInsertOk });
    const stored = await createSession(sb as never, {
      state,
      name: 'ZAO Fractal 111 - Group 1',
      guildId: 'g1',
      facilitatorDiscordId: 'u1',
    });
    expect(stored.sessionId).toBe('sess-1');
    const row = sb.calls.find((c) => c.table === 'fractal_sessions')?.payload as Record<
      string,
      unknown
    >;
    expect(row.status).toBe('active');
    expect(row.meeting_number).toBe(111);
    expect(row.thread_id).toBe('thread-1');
  });

  it('persists the roster, or resume would come back with an empty group', async () => {
    const sb = fakeSupabase({ results: sessionInsertOk });
    await createSession(sb as never, {
      state,
      name: 'n',
      guildId: 'g1',
      facilitatorDiscordId: 'u1',
    });
    const roster = sb.calls.find((c) => c.table === 'discord_roster')?.payload as Record<
      string,
      unknown
    >[];
    expect(roster).toHaveLength(2);
    expect(roster[0].session_id).toBe('sess-1');
    expect(roster[0].discord_id).toBe('u1');
  });

  it('rejects rather than resolving when the write fails', async () => {
    const sb = fakeSupabase({ failOn: { table: 'fractal_sessions', op: 'insert' } });
    await expect(
      createSession(sb as never, {
        state,
        name: 'n',
        guildId: 'g1',
        facilitatorDiscordId: 'u1',
      }),
    ).rejects.toThrow(/simulated/);
  });
});

describe('discord_roster confidence', () => {
  it('inserts a confidence value the schema actually permits', async () => {
    const sb = fakeSupabase({ results: sessionInsertOk });
    await createSession(sb as never, {
      state,
      name: 'ZAO Fractal 92 - Group 1',
      guildId: 'g1',
      facilitatorDiscordId: 'u1',
    });

    const rosterRows = sb.calls.find((c) => c.table === 'discord_roster')?.payload as {
      confidence: string;
    }[];

    // The allowed set is read from the migrations rather than duplicated here,
    // so widening or narrowing the constraint moves this test with it.
    const sql = ['0002_discord_roster', '0006_async_participation']
      .map((f) => readFileSync(`supabase/migrations/${f}.sql`, 'utf8'))
      .join('\n');
    const lastCheck = [...sql.matchAll(/confidence in \(([^)]+)\)/g)].pop();
    if (!lastCheck) throw new Error('no confidence check constraint found in migrations');
    const allowed = new Set(
      lastCheck[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')),
    );

    expect(rosterRows.length).toBeGreaterThan(0);
    for (const row of rosterRows) {
      expect(allowed.has(row.confidence)).toBe(true);
    }
  });
});

describe('recordVote', () => {
  it('upserts so a changed vote replaces rather than duplicates', async () => {
    const sb = fakeSupabase({
      results: { 'discord_fractal_rounds.select': { data: { id: 'round-1' }, error: null } },
    });
    await recordVote(sb as never, {
      sessionId: 'sess-1',
      level: 6,
      votesNeeded: 2,
      voterDiscordId: 'u1',
      candidateDiscordId: 'u2',
    });
    const voteCall = sb.calls.find((c) => c.table === 'discord_fractal_votes');
    expect(voteCall?.op).toBe('upsert');
    expect((voteCall?.payload as Record<string, unknown>).round_id).toBe('round-1');
  });

  it('rejects when the vote write fails - a failed write must fail the round', async () => {
    const sb = fakeSupabase({
      results: { 'discord_fractal_rounds.select': { data: { id: 'round-1' }, error: null } },
      failOn: { table: 'discord_fractal_votes', op: 'upsert' },
    });
    await expect(
      recordVote(sb as never, {
        sessionId: 'sess-1',
        level: 6,
        votesNeeded: 2,
        voterDiscordId: 'u1',
        candidateDiscordId: 'u2',
      }),
    ).rejects.toThrow(/simulated/);
  });
});

describe('completeSession', () => {
  it('writes scores and flips the session to completed', async () => {
    const sb = fakeSupabase();
    await completeSession(sb as never, {
      sessionId: 'sess-1',
      ranking: [
        {
          discordId: 'u1',
          displayName: 'One',
          wallet: '0x1',
          level: 6,
          rank: 1,
          respectPoints: 110,
        },
        { discordId: 'u2', displayName: 'Two', wallet: null, level: 5, rank: 2, respectPoints: 68 },
      ],
    });
    const scores = sb.calls.find((c) => c.table === 'fractal_scores' && c.op === 'insert')
      ?.payload as Record<
      string,
      unknown
    >[];
    expect(scores).toHaveLength(2);
    expect(scores[0].respect_points).toBe(110);
    expect(scores[0].session_id).toBe('sess-1');
    const update = sb.calls.find((c) => c.table === 'fractal_sessions' && c.op === 'update')
      ?.payload as Record<string, unknown>;
    expect(update.status).toBe('completed');
  });
});

describe('async membership survives a restart', () => {
  it('createSession marks async entrants on their roster rows', async () => {
    const sb = fakeSupabase({ results: sessionInsertOk });
    const asyncState = startSession({
      threadId: 't1',
      meetingNumber: 92,
      groupNumber: '1',
      participants: ['v1', 'v2', 'v3', 'a1'].map((id) => ({
        discordId: id,
        displayName: id,
        wallet: null,
      })),
      asyncEntrantIds: ['a1'],
    });

    await createSession(sb as never, {
      state: asyncState,
      name: 'ZAO Fractal 92 - Group 1',
      guildId: 'g1',
      facilitatorDiscordId: 'f1',
    });

    const rows = sb.calls.find((c) => c.table === 'discord_roster')?.payload as {
      discord_id: string;
      is_async: boolean;
    }[];
    expect(rows.find((r) => r.discord_id === 'a1')?.is_async).toBe(true);
    expect(rows.find((r) => r.discord_id === 'v1')?.is_async).toBe(false);
  });

  it('loadSessionByThread rehydrates asyncEntrantIds', async () => {
    const sb = fakeSupabase({
      results: {
        'fractal_sessions.select': {
          data: {
            id: 's1',
            meeting_number: 92,
            group_number: '1',
            thread_id: 't1',
            status: 'active',
          },
          error: null,
        },
        'discord_roster.select': {
          data: [
            { discord_id: 'v1', display_name: 'v1', wallet_address: null, is_async: false },
            { discord_id: 'v2', display_name: 'v2', wallet_address: null, is_async: false },
            { discord_id: 'v3', display_name: 'v3', wallet_address: null, is_async: false },
            { discord_id: 'a1', display_name: 'a1', wallet_address: null, is_async: true },
          ],
          error: null,
        },
        'discord_fractal_rounds.select': { data: [], error: null },
      },
    });

    const loaded = await loadSessionByThread(sb as never, 't1');

    expect(loaded?.state.asyncEntrantIds).toEqual(['a1']);
    // The point of the test: the threshold is unchanged by the restart.
    expect(votesNeeded(loaded!.state)).toBe(2);

    // The mock returns seeded data regardless of the columns asked for, so
    // without this the test would still pass if `is_async` were dropped from
    // the real query - and every restored session would silently come back
    // all-voters. Assert on what was REQUESTED, not just what came back.
    const rosterSelect = sb.calls.find(
      (c) => c.table === 'discord_roster' && c.op === 'select',
    )?.payload as string | undefined;
    expect(rosterSelect).toContain('is_async');
  });
});

describe('loadSessionByThread', () => {
  it('returns null when the thread has no session', async () => {
    const sb = fakeSupabase({ results: { 'fractal_sessions.select': { data: null, error: null } } });
    expect(await loadSessionByThread(sb as never, 'nope')).toBeNull();
  });

  it('rehydrates participants, winners and the open round votes', async () => {
    // A restart mid-fractal must not cost the group the round. Zaal moved this
    // into Phase 1 on 2026-09-01.
    const sb = fakeSupabase({
      results: {
        'fractal_sessions.select': {
          data: {
            id: 'sess-1',
            meeting_number: 111,
            group_number: '1',
            thread_id: 'thread-1',
            status: 'active',
          },
          error: null,
        },
        'discord_roster.select': {
          data: [
            { discord_id: 'u1', display_name: 'One', wallet_address: '0x1' },
            { discord_id: 'u2', display_name: 'Two', wallet_address: null },
            { discord_id: 'u3', display_name: 'Three', wallet_address: '0x3' },
          ],
          error: null,
        },
        'discord_fractal_rounds.select': {
          data: [
            { id: 'r6', level: 6, winner_discord_id: 'u2', resolved_at: '2026-09-01T00:00:00Z' },
            { id: 'r5', level: 5, winner_discord_id: null, resolved_at: null },
          ],
          error: null,
        },
        'discord_fractal_votes.select': {
          data: [{ voter_discord_id: 'u1', candidate_discord_id: 'u3' }],
          error: null,
        },
      },
    });

    const restored = await loadSessionByThread(sb as never, 'thread-1');
    expect(restored?.sessionId).toBe('sess-1');
    expect(restored?.state.participants.map((p) => p.discordId)).toEqual(['u1', 'u2', 'u3']);
    expect(restored?.state.winners).toEqual([{ level: 6, discordId: 'u2' }]);
    expect(restored?.state.currentLevel).toBe(5);
    expect(restored?.state.votes).toEqual({ u1: 'u3' });
    expect(restored?.state.meetingNumber).toBe(111);
  });
});

describe('loadSessionByThread - restored roster guards', () => {
  // captureRoster (executeCommand.ts) deletes every discord_roster row for a
  // session_id and replaces it with a presence snapshot. Aimed at a live
  // fractal's session id, that would swap the game roster for an
  // arbitrary-sized one underneath a running game. loadSessionByThread builds
  // GameState directly from these rows - bypassing startSession, so none of
  // its guards run - and finalRanking pays RESPECT_POINTS[6] ?? 0 for a
  // seventh candidate: zero Respect, silently. These two guards make that
  // branch fail loudly instead.

  const sessionRow = (id: string) => ({
    'fractal_sessions.select': {
      data: { id, meeting_number: 1, group_number: '1', thread_id: 't1', status: 'active' },
      error: null,
    },
  });

  it('throws when the restored roster holds more than MAX_GROUP_MEMBERS candidates', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({
      discord_id: `u${i + 1}`,
      display_name: `u${i + 1}`,
      wallet_address: null,
      is_async: false,
    }));
    const sb = fakeSupabase({
      results: {
        ...sessionRow('sess-big'),
        'discord_roster.select': { data: rows, error: null },
        'discord_fractal_rounds.select': { data: [], error: null },
      },
    });

    await expect(loadSessionByThread(sb as never, 't1')).rejects.toThrow(RangeError);
    await expect(loadSessionByThread(sb as never, 't1')).rejects.toThrow(/sess-big/);
  });

  it('throws when a roster row is_async but has no place among the restored participants', async () => {
    // discord_id is nullable on discord_roster (0002: "null for manual
    // name-only entries"). A row with no discord_id cannot be a Participant,
    // so it is dropped when the participant list is built - but if that same
    // row is flagged is_async, the flag now points at nobody. That mismatch
    // is exactly the kind of roster corruption these guards exist to catch.
    const rows = [
      { discord_id: 'v1', display_name: 'v1', wallet_address: null, is_async: false },
      { discord_id: 'v2', display_name: 'v2', wallet_address: null, is_async: false },
      { discord_id: 'v3', display_name: 'v3', wallet_address: null, is_async: false },
      { discord_id: null, display_name: 'ghost', wallet_address: null, is_async: true },
    ];
    const sb = fakeSupabase({
      results: {
        ...sessionRow('sess-ghost'),
        'discord_roster.select': { data: rows, error: null },
        'discord_fractal_rounds.select': { data: [], error: null },
      },
    });

    await expect(loadSessionByThread(sb as never, 't1')).rejects.toThrow(RangeError);
    await expect(loadSessionByThread(sb as never, 't1')).rejects.toThrow(/sess-ghost/);
  });
});

describe('intro-only voters survive a restart (ORD-1895)', () => {
  it('rehydrates sources=intro rows as voters, not candidates, and skips the 6-candidate guard for them', async () => {
    const mk = (id: string, intro: boolean) => ({
      discord_id: id,
      display_name: id,
      wallet_address: null,
      is_async: false,
      sources: intro ? ['intro'] : ['thread'],
    });
    const rows = [
      ...['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id) => mk(id, false)),
      mk('i1', true),
      mk('i2', true),
    ];
    const sb = fakeSupabase({
      results: {
        'fractal_sessions.select': {
          data: { id: 's1', meeting_number: 1, group_number: '1', thread_id: 't1', status: 'active' },
          error: null,
        },
        'discord_roster.select': { data: rows, error: null },
        'discord_fractal_rounds.select': { data: [], error: null },
      },
    });
    const loaded = await loadSessionByThread(sb as never, 't1');
    expect(loaded?.state.participants.map((p) => p.discordId)).toEqual([
      'p1', 'p2', 'p3', 'p4', 'p5', 'p6',
    ]);
    expect(loaded?.state.introVoters?.map((p) => p.discordId)).toEqual(['i1', 'i2']);
    expect(votesNeeded(loaded!.state)).toBe(5);
  });
});
