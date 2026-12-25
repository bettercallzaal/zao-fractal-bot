// The only file that reads or writes live game state in Supabase.
//
// Every write is awaited and every error is thrown. There is deliberately no
// fire-and-forget path here.
//
// MEASURED 2026-09-01, and this is the reason the file is shaped this way: the
// deployed v1 bot's .env contains no Supabase credentials at all. Its only
// write path was ZAO OS's webhook, whose own header reads "fire-and-forget
// semantics (10s timeout)". So the game ran correctly every week and recorded
// nothing from 2026-03-23 onward, and nobody found out for five months. See
// docs/superpowers/specs/2026-09-01-respect-game-core-design.md sections 1
// and 10.
//
// Tables live in the ZAO OS project (efsxtoxvigqowjhgcbiz). A different
// Supabase project has its own unrelated bot_commands table with different
// columns - see spec section 4 before pointing this anywhere else.

import { MAX_GROUP_MEMBERS } from '@fractalbot/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { GameState, Participant, RankedMember } from '../game/session.js';

export interface StoredSession {
  sessionId: string;
  state: GameState;
  /** Who hosts this game. Null after the host was removed. */
  facilitatorDiscordId: string | null;
}

/** Tag in discord_roster.sources for a person the host took out. The row stays,
 * so the record still shows they were there. */
const REMOVED = 'removed';

export async function createSession(
  sb: SupabaseClient,
  args: { state: GameState; name: string; guildId: string; facilitatorDiscordId: string },
): Promise<StoredSession> {
  const { state } = args;
  const { data, error } = await sb
    .from('fractal_sessions')
    .insert({
      name: args.name,
      status: 'active',
      session_date: new Date().toISOString().slice(0, 10),
      meeting_number: state.meetingNumber,
      group_number: state.groupNumber,
      thread_id: state.threadId,
      discord_thread_id: state.threadId,
      guild_id: args.guildId,
      facilitator_discord_id: args.facilitatorDiscordId,
      participant_count: state.participants.length,
    })
    .select('id')
    .single();
  if (error) throw new Error(`createSession: ${error.message}`);
  const sessionId = (data as { id?: string } | null)?.id;
  if (!sessionId) throw new Error('createSession: insert returned no id');

  // The roster is persisted here, not just held in memory, because
  // loadSessionByThread rehydrates participants from it after a restart.
  // Without this write, resume would come back with an empty group.
  //
  // is_async has to be on the row for the same reason: rehydrating an async
  // entrant as a voter would raise votesNeeded mid-fractal and the round would
  // wait forever on someone who cannot vote.
  const isAsync = new Set(state.asyncEntrantIds);
  const roster = await sb.from('discord_roster').insert(
    state.participants.map((p) => ({
      session_id: sessionId,
      discord_id: p.discordId,
      display_name: p.displayName,
      wallet_address: p.wallet,
      sources: ['thread'],
      confidence: 'manual',
      is_async: isAsync.has(p.discordId),
      captured_at: new Date().toISOString(),
    })),
  );
  if (roster.error) throw new Error(`createSession (roster): ${roster.error.message}`);

  // Intro-only voters (ORD-1895) are stored as roster rows tagged
  // sources=['intro'] so no migration is needed. participant_count above stays
  // the candidate count. loadSessionByThread splits them back out.
  if ((state.introVoters ?? []).length > 0) {
    const intro = await sb.from('discord_roster').insert(
      (state.introVoters ?? []).map((p) => ({
        session_id: sessionId,
        discord_id: p.discordId,
        display_name: p.displayName,
        wallet_address: p.wallet,
        sources: ['intro'],
        confidence: 'manual',
        is_async: false,
        captured_at: new Date().toISOString(),
      })),
    );
    if (intro.error) throw new Error(`createSession (intro roster): ${intro.error.message}`);
  }

  return { sessionId, state, facilitatorDiscordId: args.facilitatorDiscordId };
}

/** Whether a game is still running in this thread, paused included. Migration
 * 0007 only stops a second ACTIVE row, so /start has to ask. */
export async function hasOpenSession(sb: SupabaseClient, threadId: string): Promise<boolean> {
  const { data, error } = await sb
    .from('fractal_sessions')
    .select('id')
    .eq('thread_id', threadId)
    .in('status', ['active', 'paused']);
  if (error) throw new Error(`hasOpenSession: ${error.message}`);
  return ((data ?? []) as unknown[]).length > 0;
}

/** Full rehydration: session, participants, level winners and the votes of the
 * round that was open. A crash during a live call must not cost the group the
 * round - Zaal moved this into Phase 1 on 2026-09-01. */
export async function loadSessionByThread(
  sb: SupabaseClient,
  threadId: string,
): Promise<StoredSession | null> {
  const session = await sb
    .from('fractal_sessions')
    .select('id, meeting_number, group_number, thread_id, status, facilitator_discord_id')
    .eq('thread_id', threadId)
    // A thread can hold a finished game and a new one. Only one can be open.
    .in('status', ['active', 'paused'])
    .maybeSingle();
  if (session.error) throw new Error(`loadSessionByThread: ${session.error.message}`);
  if (!session.data) return null;
  const row = session.data as {
    id: string;
    meeting_number: number | null;
    group_number: string | null;
    thread_id: string;
    status: GameState['status'];
    facilitator_discord_id?: string | null;
  };

  const roster = await sb
    .from('discord_roster')
    .select('discord_id, display_name, wallet_address, is_async, sources')
    .eq('session_id', row.id);
  if (roster.error) throw new Error(`loadSessionByThread (roster): ${roster.error.message}`);

  const rounds = await sb
    .from('discord_fractal_rounds')
    .select('id, level, winner_discord_id, resolved_at')
    .eq('session_id', row.id)
    .order('level', { ascending: false });
  if (rounds.error) throw new Error(`loadSessionByThread (rounds): ${rounds.error.message}`);

  const roundRows = (rounds.data ?? []) as {
    id: string;
    level: number;
    winner_discord_id: string | null;
    resolved_at: string | null;
  }[];

  const winners = roundRows
    .filter((r) => r.resolved_at !== null && r.winner_discord_id !== null)
    .map((r) => ({ level: r.level, discordId: r.winner_discord_id as string }));

  const open = roundRows.find((r) => r.resolved_at === null);
  let votes: Record<string, string> = {};
  if (open) {
    const cast = await sb
      .from('discord_fractal_votes')
      .select('voter_discord_id, candidate_discord_id')
      .eq('round_id', open.id)
      .order('cast_at', { ascending: true });
    if (cast.error) throw new Error(`loadSessionByThread (votes): ${cast.error.message}`);
    votes = Object.fromEntries(
      ((cast.data ?? []) as { voter_discord_id: string; candidate_discord_id: string }[]).map(
        (v) => [v.voter_discord_id, v.candidate_discord_id],
      ),
    );
  }

  // Resume on the open round if there is one, otherwise one below the lowest
  // level already won.
  const currentLevel = open
    ? open.level
    : winners.length > 0
      ? Math.min(...winners.map((w) => w.level)) - 1
      : 6;

  const allRosterRows = (roster.data ?? []) as {
    discord_id: string;
    display_name: string;
    wallet_address: string | null;
    // Widened past what 0006 declares (`not null default false`) because the
    // real risk isn't the database returning null - it's a query that
    // forgets to SELECT the column, which yields undefined for every row.
    // `filter(r => r.is_async)` treats every falsy value as "was present",
    // which is the safe default, but the type should admit the case the
    // comment describes. The test asserts the column is actually requested.
    is_async: boolean | null | undefined;
    sources?: string[] | null;
  }[];
  const winnerIds = new Set(winners.map((w) => w.discordId));
  const isRemovedRow = (r: { sources?: string[] | null }) => (r.sources ?? []).includes(REMOVED);
  const leftIds = allRosterRows
    .filter((r) => isRemovedRow(r) && winnerIds.has(r.discord_id))
    .map((r) => r.discord_id);
  const isIntroRow = (r: { sources?: string[] | null }) => (r.sources ?? []).includes('intro');
  // A removed person is gone, unless they hold a level: then they stay ranked.
  const rosterRows = allRosterRows.filter(
    (r) => !isIntroRow(r) && (!isRemovedRow(r) || winnerIds.has(r.discord_id)),
  );
  const introVoters = allRosterRows
    .filter((r) => isIntroRow(r) && !!r.discord_id)
    .map((r) => ({
      discordId: r.discord_id,
      displayName: r.display_name,
      wallet: r.wallet_address,
    }));

  // This literal build bypasses startSession, so none of ITS guards run -
  // and finalRanking pays RESPECT_POINTS[6] ?? 0 for a seventh candidate:
  // zero Respect, silently. That is reachable here: captureRoster
  // (executeCommand.ts) deletes every discord_roster row for a session_id
  // and replaces it with a presence snapshot. Aimed at a live fractal's
  // session id, it would swap the game roster for an arbitrary-sized one and
  // strip is_async underneath a running game. Failing loudly beats silently
  // paying somebody zero, so both checks below throw rather than truncate or
  // guess, and name the session id so whoever sees this knows the database
  // changed under a live game.
  if (rosterRows.length > MAX_GROUP_MEMBERS) {
    throw new RangeError(
      `loadSessionByThread: restored roster for session ${row.id} is inconsistent - ` +
        `a fractal group holds at most ${MAX_GROUP_MEMBERS} candidates, but discord_roster ` +
        `has ${rosterRows.length} rows for this session. The database was changed underneath a live game.`,
    );
  }

  // discord_id is nullable on discord_roster (0002: "null for manual
  // name-only entries"). Such a row cannot be a game Participant - nothing
  // downstream can vote for or rank an id that doesn't exist - so it is
  // dropped here rather than smuggled into the restored state with a null
  // discordId.
  const participants = rosterRows
    .filter((r) => !!r.discord_id)
    .map((r) => ({
      discordId: r.discord_id,
      displayName: r.display_name,
      wallet: r.wallet_address,
    }));

  const asyncEntrantIds = rosterRows.filter((r) => r.is_async).map((r) => r.discord_id);

  const participantIds = new Set(participants.map((p) => p.discordId));
  for (const id of asyncEntrantIds) {
    if (!participantIds.has(id)) {
      throw new RangeError(
        `loadSessionByThread: restored roster for session ${row.id} is inconsistent - ` +
          `discord_id "${id}" is marked is_async but is not among the restored participants. ` +
          `The database was changed underneath a live game.`,
      );
    }
  }

  // If the bot died between taking a person out and clearing the votes, the
  // leftovers must not count, or the voters behind them would never be asked.
  const silent = new Set([...asyncEntrantIds, ...leftIds]);
  const canVote = new Set(
    [...participants, ...introVoters].map((p) => p.discordId).filter((id) => !silent.has(id)),
  );
  votes = Object.fromEntries(
    Object.entries(votes).filter(
      ([voter, candidate]) =>
        canVote.has(voter) && participantIds.has(candidate) && !winnerIds.has(candidate),
    ),
  );

  return {
    sessionId: row.id,
    // A removed host has no rights here, even if the bot died before the
    // session row said so.
    facilitatorDiscordId: allRosterRows.some(
      (r) => isRemovedRow(r) && r.discord_id === row.facilitator_discord_id,
    )
      ? null
      : (row.facilitator_discord_id ?? null),
    state: {
      threadId: row.thread_id,
      meetingNumber: row.meeting_number ?? 0,
      groupNumber: row.group_number ?? '1',
      status: row.status,
      currentLevel,
      participants,
      asyncEntrantIds,
      ...(introVoters.length > 0 ? { introVoters } : {}),
      ...(leftIds.length > 0 ? { leftIds } : {}),
      winners,
      votes,
    },
  };
}

/** Opens the round row if it is not there yet, then upserts the vote. The
 * unique constraint on (round_id, voter_discord_id) is what makes a changed
 * vote a replacement rather than a duplicate. */
export async function recordVote(
  sb: SupabaseClient,
  args: {
    sessionId: string;
    level: number;
    votesNeeded: number;
    voterDiscordId: string;
    candidateDiscordId: string;
  },
): Promise<void> {
  await openRound(sb, args);
  const roundId = await roundIdFor(sb, args.sessionId, args.level);
  if (!roundId) {
    throw new Error(`recordVote: no round row for session ${args.sessionId} level ${args.level}`);
  }

  const vote = await sb.from('discord_fractal_votes').upsert(
    {
      round_id: roundId,
      voter_discord_id: args.voterDiscordId,
      candidate_discord_id: args.candidateDiscordId,
      cast_at: new Date().toISOString(),
    },
    { onConflict: 'round_id,voter_discord_id' },
  );
  if (vote.error) throw new Error(`recordVote (vote): ${vote.error.message}`);
}

/** Creates the row for a level, or updates the votes it needs. */
export async function openRound(
  sb: SupabaseClient,
  args: { sessionId: string; level: number; votesNeeded: number },
): Promise<void> {
  const { error } = await sb
    .from('discord_fractal_rounds')
    .upsert(
      { session_id: args.sessionId, level: args.level, votes_needed: args.votesNeeded },
      { onConflict: 'session_id,level' },
    );
  if (error) throw new Error(`openRound: ${error.message}`);
}

async function roundIdFor(
  sb: SupabaseClient,
  sessionId: string,
  level: number,
): Promise<string | null> {
  const { data, error } = await sb
    .from('discord_fractal_rounds')
    .select('id')
    .eq('session_id', sessionId)
    .eq('level', level)
    .maybeSingle();
  if (error) throw new Error(`roundIdFor: ${error.message}`);
  return (data as { id?: string } | null)?.id ?? null;
}

/** Deletes votes from one round: all of them, or only those cast by or for one
 * person. No round row yet means no votes yet. */
export async function clearVotes(
  sb: SupabaseClient,
  args: { sessionId: string; level: number; discordId?: string },
): Promise<void> {
  const roundId = await roundIdFor(sb, args.sessionId, args.level);
  if (!roundId) return;
  const columns = args.discordId ? ['voter_discord_id', 'candidate_discord_id'] : [null];
  for (const column of columns) {
    const all = sb.from('discord_fractal_votes').delete().eq('round_id', roundId);
    const { error } = await (column ? all.eq(column, args.discordId) : all);
    if (error) throw new Error(`clearVotes: ${error.message}`);
  }
}

/** Changes the session row, and fails if there was no row to change. */
export async function updateSession(
  sb: SupabaseClient,
  sessionId: string,
  patch: {
    status?: GameState['status'];
    facilitator_discord_id?: string | null;
    participant_count?: number;
    completed_at?: string;
    discord_thread_id?: null;
    notes?: string;
  },
): Promise<void> {
  const { data, error } = await sb
    .from('fractal_sessions')
    .update(patch)
    .eq('id', sessionId)
    .select('id');
  if (error) throw new Error(`updateSession: ${error.message}`);
  if (((data ?? []) as unknown[]).length === 0) {
    throw new Error(`updateSession: no session row ${sessionId}`);
  }
}

/** Marks a person as taken out. */
export async function markRemoved(
  sb: SupabaseClient,
  args: { sessionId: string; discordId: string },
): Promise<void> {
  const { data, error } = await sb
    .from('discord_roster')
    .update({ sources: [REMOVED] })
    .eq('session_id', args.sessionId)
    .eq('discord_id', args.discordId)
    .select('id');
  if (error) throw new Error(`markRemoved: ${error.message}`);
  if (((data ?? []) as unknown[]).length === 0) {
    throw new Error(`markRemoved: ${args.discordId} has no roster row in ${args.sessionId}`);
  }
}

/** Puts a person on the roster mid-game. Someone who was there before gets
 * their old row back rather than a second one. */
export async function saveLatePerson(
  sb: SupabaseClient,
  args: { sessionId: string; person: Participant; introOnly: boolean },
): Promise<void> {
  const role = { sources: [args.introOnly ? 'intro' : 'thread'], is_async: false };
  const back = await sb
    .from('discord_roster')
    .update(role)
    .eq('session_id', args.sessionId)
    .eq('discord_id', args.person.discordId)
    .select('id');
  if (back.error) throw new Error(`saveLatePerson: ${back.error.message}`);
  if (((back.data ?? []) as unknown[]).length > 0) return;

  const { error } = await sb.from('discord_roster').insert({
    session_id: args.sessionId,
    discord_id: args.person.discordId,
    display_name: args.person.displayName,
    wallet_address: args.person.wallet,
    confidence: 'manual',
    captured_at: new Date().toISOString(),
    ...role,
  });
  if (error) throw new Error(`saveLatePerson: ${error.message}`);
}

export async function resolveRound(
  sb: SupabaseClient,
  args: { sessionId: string; level: number; winnerDiscordId: string },
): Promise<void> {
  const { error } = await sb
    .from('discord_fractal_rounds')
    .update({ winner_discord_id: args.winnerDiscordId, resolved_at: new Date().toISOString() })
    .eq('session_id', args.sessionId)
    .eq('level', args.level);
  if (error) throw new Error(`resolveRound: ${error.message}`);
}

/** Saved Respect that says something else than the votes do. Nobody can tell
 * from here which is right, so nothing is written. */
export class SavedScoresMismatch extends Error {}

/** Whether this exact ranking is already stored. Throws SavedScoresMismatch if
 * something else is. */
export async function scoresAreSaved(
  sb: SupabaseClient,
  args: { sessionId: string; ranking: RankedMember[] },
): Promise<boolean> {
  const { data, error } = await sb
    .from('fractal_scores')
    .select('discord_id, rank, level, score, respect_points')
    .eq('session_id', args.sessionId);
  if (error) throw new Error(`scoresAreSaved: ${error.message}`);
  const saved = (data ?? []) as {
    discord_id: string | null;
    rank: number;
    level: number | null;
    score: number | string;
    respect_points: number | string | null;
  }[];
  if (saved.length === 0) return false;

  const key = (...parts: unknown[]) => parts.join('/');
  const have = saved
    .map((r) =>
      key(r.discord_id, Number(r.rank), Number(r.level), Number(r.score), Number(r.respect_points)),
    )
    .sort();
  const want = args.ranking
    .map((r) => key(r.discordId, r.rank, r.level, r.respectPoints, r.respectPoints))
    .sort();
  if (have.join() !== want.join()) {
    throw new SavedScoresMismatch(
      `The Respect already saved for session ${args.sessionId} does not match its votes`,
    );
  }
  return true;
}

export async function hasScores(sb: SupabaseClient, sessionId: string): Promise<boolean> {
  const { data, error } = await sb.from('fractal_scores').select('id').eq('session_id', sessionId);
  if (error) throw new Error(`hasScores: ${error.message}`);
  return ((data ?? []) as unknown[]).length > 0;
}

export async function completeSession(
  sb: SupabaseClient,
  args: { sessionId: string; ranking: RankedMember[] },
): Promise<void> {
  // A retry after the second write below failed must not pay everyone twice.
  if (!(await scoresAreSaved(sb, args))) {
    const scores = await sb.from('fractal_scores').insert(
      args.ranking.map((r) => ({
        session_id: args.sessionId,
        member_name: r.displayName,
        wallet_address: r.wallet,
        discord_id: r.discordId,
        rank: r.rank,
        level: r.level,
        score: r.respectPoints,
        respect_points: r.respectPoints,
      })),
    );
    if (scores.error) throw new Error(`completeSession (scores): ${scores.error.message}`);
  }

  const session = await sb
    .from('fractal_sessions')
    .update({ status: 'completed', completed_at: new Date().toISOString() })
    .eq('id', args.sessionId);
  if (session.error) throw new Error(`completeSession (session): ${session.error.message}`);
}
