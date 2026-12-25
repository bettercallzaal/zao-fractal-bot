// Orchestration for the Respect Game. Loads state, calls the pure engine,
// persists, returns plain JSON. No discord.js - see src/architecture.test.ts.
//
// The ordering rule in castFractalVote is the point of the whole spec: the
// vote is written BEFORE the outcome is returned, and a write failure rejects.
// A caller can therefore never show a round advancing that the database does
// not have.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  addPerson,
  castVote,
  finalRanking,
  isFinishPending,
  type GameState,
  type Participant,
  type RankedMember,
  removePerson,
  type RosterRefusal,
  settleRound,
  type SettleOutcome,
  startSession,
  type VoteOutcome,
  votesNeeded as computeVotesNeeded,
} from '../game/session.js';
import * as repo from '../lib/gameRepo.js';
import { writeVoteLog } from '../lib/voteLog.js';

export interface GameActionContext {
  supabase: SupabaseClient;
}

export async function startFractal(
  params: {
    threadId: string;
    guildId: string;
    facilitatorDiscordId: string;
    name: string;
    meetingNumber: number;
    groupNumber: string;
    participants: Participant[];
    /** Intro-only people: vote on the ranking, never ranked or submitted. */
    introVoters?: Participant[];
  },
  ctx: GameActionContext,
): Promise<{ sessionId: string; state: GameState; votesNeeded: number }> {
  const state = startSession({
    threadId: params.threadId,
    meetingNumber: params.meetingNumber,
    groupNumber: params.groupNumber,
    participants: params.participants,
    introVoters: params.introVoters,
  });
  const stored = await repo.createSession(ctx.supabase, {
    state,
    name: params.name,
    guildId: params.guildId,
    facilitatorDiscordId: params.facilitatorDiscordId,
  });
  return { sessionId: stored.sessionId, state, votesNeeded: computeVotesNeeded(state) };
}

export async function castFractalVote(
  params: {
    sessionId: string;
    state: GameState;
    voterDiscordId: string;
    candidateDiscordId: string;
  },
  ctx: GameActionContext,
): Promise<VoteOutcome & { sessionId: string; ranking: RankedMember[] | null }> {
  const levelBefore = params.state.currentLevel;
  const outcome = castVote(params.state, params.voterDiscordId, params.candidateDiscordId);

  if (!outcome.accepted) {
    return { ...outcome, sessionId: params.sessionId, ranking: null };
  }

  await refuseMismatch(params.sessionId, outcome, ctx);
  await repo.recordVote(ctx.supabase, {
    sessionId: params.sessionId,
    level: levelBefore,
    votesNeeded: computeVotesNeeded(params.state),
    voterDiscordId: params.voterDiscordId,
    candidateDiscordId: params.candidateDiscordId,
  });

  const ranking = await saveOutcome(params.sessionId, levelBefore, outcome, ctx);
  return { ...outcome, sessionId: params.sessionId, ranking };
}

/** Called before the first write of anything that could end the game. If other
 * scores are already stored for this session it throws, and nothing changes. */
async function refuseMismatch(
  sessionId: string,
  outcome: SettleOutcome,
  ctx: GameActionContext,
): Promise<void> {
  if (!outcome.sessionComplete) return;
  await repo.scoresAreSaved(ctx.supabase, { sessionId, ranking: finalRanking(outcome.state) });
}

/** Saves a level that was just decided and, if that ended the game, the
 * scores. Returns the ranking when the game is over. */
async function saveOutcome(
  sessionId: string,
  level: number,
  outcome: SettleOutcome,
  ctx: GameActionContext,
): Promise<RankedMember[] | null> {
  if (outcome.roundWinnerId) {
    if (outcome.roundVoteLog) {
      await writeVoteLog({
        sessionId,
        level,
        winnerDiscordId: outcome.roundWinnerId,
        entries: outcome.roundVoteLog,
      });
    }
    await repo.resolveRound(ctx.supabase, {
      sessionId,
      level,
      winnerDiscordId: outcome.roundWinnerId,
    });
  }

  if (!outcome.sessionComplete) return null;
  const ranking = finalRanking(outcome.state);
  await repo.completeSession(ctx.supabase, { sessionId, ranking });
  return ranking;
}

// Host rescue. Each of these saves first and returns the new state after, the
// same order as a vote. None of them sets a result directly, but a host can
// still affect one: adding or removing people changes who votes and how many
// votes are needed. That is why every change is announced in the thread.

interface OpenGame {
  sessionId: string;
  state: GameState;
}

/** What a rescue changed, including a level or a whole game that the votes
 * already cast turned out to decide. */
export type RescueOutcome = SettleOutcome & {
  ranking: RankedMember[] | null;
  refused?: RosterRefusal;
};

const unchanged = (state: GameState, refused?: RosterRefusal): RescueOutcome => ({
  state,
  roundWinnerId: null,
  sessionComplete: false,
  ranking: null,
  refused,
});

export async function pauseFractal(game: OpenGame, ctx: GameActionContext): Promise<RescueOutcome> {
  await repo.updateSession(ctx.supabase, game.sessionId, { status: 'paused' });
  return unchanged({ ...game.state, status: 'paused' });
}

export async function resumeFractal(
  game: OpenGame,
  ctx: GameActionContext,
): Promise<RescueOutcome> {
  // Somebody may have been removed during the pause.
  const settled = settleRound({ ...game.state, status: 'active' });
  await refuseMismatch(game.sessionId, settled, ctx);
  await repo.updateSession(ctx.supabase, game.sessionId, { status: 'active' });
  const ranking = await saveOutcome(game.sessionId, game.state.currentLevel, settled, ctx);
  return { ...settled, ranking };
}

export async function resetFractalVotes(
  game: OpenGame,
  ctx: GameActionContext,
): Promise<RescueOutcome> {
  const { sessionId, state } = game;
  await repo.clearVotes(ctx.supabase, { sessionId, level: state.currentLevel });
  return unchanged({ ...state, votes: {}, ...(state.voteLog ? { voteLog: [] } : {}) });
}

export async function removeFractalPerson(
  game: OpenGame & { facilitatorDiscordId: string | null },
  discordId: string,
  ctx: GameActionContext,
): Promise<RescueOutcome> {
  const { sessionId, state } = game;
  const { state: next, refused } = removePerson(state, discordId);
  if (refused) return unchanged(state, refused);

  const settled = settleRound(next);
  await refuseMismatch(sessionId, settled, ctx);

  await repo.markRemoved(ctx.supabase, { sessionId, discordId });
  await repo.clearVotes(ctx.supabase, { sessionId, level: state.currentLevel, discordId });
  if (discordId === game.facilitatorDiscordId) {
    await repo.updateSession(ctx.supabase, sessionId, { facilitator_discord_id: null });
  }
  await saveRoom(sessionId, next, ctx);
  const ranking = await saveOutcome(sessionId, state.currentLevel, settled, ctx);
  return { ...settled, ranking };
}

export async function addFractalPerson(
  game: OpenGame,
  person: Participant,
  introOnly: boolean,
  ctx: GameActionContext,
  /** Runs once the person is known to fit and before anything is saved. If it
   * throws, nothing changed. */
  letIn: () => Promise<void> = async () => {},
): Promise<RescueOutcome> {
  const { sessionId, state } = game;
  const { state: next, refused } = addPerson(state, person, introOnly);
  if (refused) return unchanged(state, refused);
  await letIn();

  await repo.saveLatePerson(ctx.supabase, {
    sessionId,
    person,
    // A level holder who comes back is still ranked, whatever was asked.
    introOnly: introOnly && !state.leftIds?.includes(person.discordId),
  });
  await saveRoom(sessionId, next, ctx);
  return unchanged(next);
}

/** The head count and the votes the open level now needs. */
async function saveRoom(
  sessionId: string,
  state: GameState,
  ctx: GameActionContext,
): Promise<void> {
  await repo.updateSession(ctx.supabase, sessionId, {
    participant_count: state.participants.length,
  });
  await repo.openRound(ctx.supabase, {
    sessionId,
    level: state.currentLevel,
    votesNeeded: computeVotesNeeded(state),
  });
}

export async function changeFractalHost(
  sessionId: string,
  discordId: string,
  ctx: GameActionContext,
): Promise<void> {
  await repo.updateSession(ctx.supabase, sessionId, { facilitator_discord_id: discordId });
}

/** Closes a game. If every level was decided and only the saving stopped
 * partway, this finishes the save and returns the ranking.
 *
 * Otherwise it writes no fractal_scores at all: those rows are what a human
 * reads when building an onchain award, and an unfinished ranking is not one.
 * Levels already decided stay in discord_fractal_rounds.
 *
 * The status is 'completed' because ZAO OS knows only active, paused and
 * completed (spec 2026-09-01 section 5.2). 'paused' would show it as a live
 * game. The note says why there are no scores. discord_thread_id is cleared,
 * thread_id is kept: ZAO OS lists a recent game only with that link, and
 * treats it as unique, so keeping it could block the next /start here. */
export async function endFractal(game: OpenGame, ctx: GameActionContext): Promise<RescueOutcome> {
  const { sessionId, state } = game;
  if (isFinishPending(state) || (await repo.hasScores(ctx.supabase, sessionId))) {
    const settled = settleRound({ ...state, status: 'active' });
    if (!settled.sessionComplete) {
      throw new repo.SavedScoresMismatch(
        `Respect is already saved for session ${sessionId}, but its votes do not decide every level`,
      );
    }
    await refuseMismatch(sessionId, settled, ctx);
    const ranking = await saveOutcome(sessionId, state.currentLevel, settled, ctx);
    return { ...settled, ranking };
  }

  await repo.updateSession(ctx.supabase, sessionId, {
    status: 'completed',
    completed_at: new Date().toISOString(),
    notes: `Ended early by the host or an admin at level ${state.currentLevel}. No scores were saved.`,
    discord_thread_id: null,
  });
  return unchanged({ ...state, status: 'completed' });
}
