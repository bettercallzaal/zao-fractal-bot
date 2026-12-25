// Pure elimination-game engine. No I/O, no discord.js, no Supabase - see
// src/architecture.test.ts and spec section 3. Every function takes state and
// returns new state; nothing here mutates its input.
//
// Ported in behaviour from fractalbotapril2026 cogs/fractal/group.py, with one
// deliberate and load-bearing difference: the consensus rule in spec section
// 7.1. v1 read the tally after every vote and broke ties at random. This waits
// for every participant to vote and uses a strict majority, so a tie cannot
// arise and there is nothing to break. A split group does not resolve until
// somebody changes their mind, which is the intent rather than a deadlock.

import {
  getVoteRule,
  MAX_GROUP_MEMBERS,
  MIN_GROUP_MEMBERS,
  MIN_VOTERS,
  RESPECT_POINTS,
  STARTING_LEVEL,
  type VoteRule,
} from '@fractalbot/shared';
import { findRoundWinner, thresholdFor } from '../lib/voteThreshold.js';

export interface Participant {
  discordId: string;
  displayName: string;
  wallet: string | null;
}

export interface LevelWinner {
  level: number;
  discordId: string;
}

/** One cast vote in arrival order. Recorded only under half_first. */
export interface VoteLogEntry {
  /** 1-based position within the round. */
  index: number;
  voterDiscordId: string;
  candidateDiscordId: string;
  /** ISO time the vote was cast. */
  at: string;
}

export type SessionStatus = 'active' | 'completed' | 'paused';

export interface GameState {
  threadId: string;
  meetingNumber: number;
  groupNumber: string;
  status: SessionStatus;
  currentLevel: number;
  /** Every candidate: the room plus the async entrants. */
  participants: Participant[];
  /** The subset of `participants` who submitted async. They are ranked like
   * anyone else and never vote - spec 2026-09-02 section 2. Derivation runs
   * this way round, rather than holding two lists, because section 9 requires
   * the existing 16 tests to pass unmodified. */
  asyncEntrantIds: string[];
  /** Intro-only people (ORD-1895): in the room, they vote on the ranking but
   * are never candidates, never in `participants`, never ranked, and never in
   * a submission or award. Optional so older persisted/literal states stay
   * valid; read it through introVoters(). */
  introVoters?: Participant[];
  /** People taken out by the host after they had already won a level. The room
   * decided that level, so they stay in `participants` and keep it, but they no
   * longer vote and no round waits for them. */
  leftIds?: string[];
  winners: LevelWinner[];
  /** voterDiscordId -> candidateDiscordId, current round only. Key order is the
   * order the votes were cast (a changed vote moves to the end); settleRound
   * reads it to tell who reached half first. */
  votes: Record<string, string>;
  /** half_first only: ordered votes of the current round. In memory, cleared
   * when the rank locks; the locked round's log is on the VoteOutcome. */
  voteLog?: VoteLogEntry[];
}

export interface VoteOutcome {
  state: GameState;
  accepted: boolean;
  reason?: 'session_not_active' | 'not_participant' | 'not_candidate';
  previousCandidateId: string | null;
  roundWinnerId: string | null;
  /** Who the round is still waiting on. Empty and no winner means the group
   * has voted and not agreed - the round stays open on purpose. */
  awaitingVoters: string[];
  sessionComplete: boolean;
  /** half_first only: the full ordered vote log of the round that just locked. */
  roundVoteLog?: VoteLogEntry[];
}

export interface RankedMember {
  discordId: string;
  displayName: string;
  wallet: string | null;
  level: number;
  rank: number;
  respectPoints: number;
}

export function startSession(input: {
  threadId: string;
  meetingNumber: number;
  groupNumber: string;
  participants: Participant[];
  asyncEntrantIds?: string[];
  introVoters?: Participant[];
}): GameState {
  const asyncEntrantIds = input.asyncEntrantIds ?? [];
  const introVoters = input.introVoters ?? [];
  {
    const candidateIds = new Set(input.participants.map((p) => p.discordId));
    const seen = new Set<string>();
    for (const i of introVoters) {
      if (candidateIds.has(i.discordId) || seen.has(i.discordId)) {
        throw new RangeError(`introVoters: ${i.discordId} is already a participant or duplicated`);
      }
      seen.add(i.discordId);
    }
  }

  if (input.participants.length < MIN_GROUP_MEMBERS) {
    throw new RangeError(
      `A fractal needs at least ${MIN_GROUP_MEMBERS} members, got ${input.participants.length}`,
    );
  }

  // RESPECT_POINTS has exactly MAX_GROUP_MEMBERS entries and finalRanking pays
  // RESPECT_POINTS[index] ?? 0, so a seventh candidate would silently earn
  // nothing. Fail loudly instead. The seating layer also caps this; both are
  // wanted, because this is the last line before a real payout.
  if (input.participants.length > MAX_GROUP_MEMBERS) {
    throw new RangeError(
      `A fractal group holds at most ${MAX_GROUP_MEMBERS} candidates including async entrants, got ${input.participants.length}`,
    );
  }

  const ids = new Set(input.participants.map((p) => p.discordId));
  for (const id of asyncEntrantIds) {
    if (!ids.has(id)) {
      throw new RangeError(`asyncEntrantIds: ${id} is not a participant`);
    }
  }

  // The floor guards the VOTER count, not the candidate count. Without this,
  // one voter plus five async entrants gives a votesNeeded of 1 - one person
  // unilaterally ranking five absent people. Spec section 3.2. Derived the
  // same way voters() is - counting participants not in the async set -
  // rather than by subtracting lengths, so a duplicated id in
  // asyncEntrantIds cannot make this guard disagree with voters().
  const asyncIdSet = new Set(asyncEntrantIds);
  const voterCount =
    input.participants.filter((p) => !asyncIdSet.has(p.discordId)).length + introVoters.length;
  if (asyncEntrantIds.length > 0 && voterCount < MIN_VOTERS) {
    throw new RangeError(
      `A fractal with async entrants needs at least ${MIN_VOTERS} voters, got ${voterCount}`,
    );
  }

  return {
    threadId: input.threadId,
    meetingNumber: input.meetingNumber,
    groupNumber: input.groupNumber,
    status: 'active',
    currentLevel: STARTING_LEVEL,
    participants: input.participants,
    asyncEntrantIds,
    ...(introVoters.length > 0 ? { introVoters } : {}),
    winners: [],
    votes: {},
  };
}

/** Present in the room. The only people whose votes count and the only people
 * a round waits for. */
export function voters(state: GameState): Participant[] {
  const silent = new Set([...state.asyncEntrantIds, ...(state.leftIds ?? [])]);
  return [
    ...state.participants.filter((p) => !silent.has(p.discordId)),
    ...introVoters(state),
  ];
}

/** Intro-only people. Vote, never ranked. */
export function introVoters(state: GameState): Participant[] {
  return state.introVoters ?? [];
}

/** Ranked without attending. Votable-for, never voted-with. */
export function asyncEntrants(state: GameState): Participant[] {
  const isAsync = new Set(state.asyncEntrantIds);
  return state.participants.filter((p) => isAsync.has(p.discordId));
}

export function activeCandidates(state: GameState): Participant[] {
  const won = new Set(state.winners.map((w) => w.discordId));
  return state.participants.filter((p) => !won.has(p.discordId));
}

/** Strict majority of the VOTERS - everyone present, including members who
 * already hold a level, so the bar does not fall as the candidate pool
 * shrinks. Async entrants are excluded: counting them would raise the
 * threshold using people who cannot cast a vote, and every round they touched
 * would deadlock. That is the failure already recorded as the passing test
 * "known limitation: a silent member blocks the round". */
export function votesNeeded(state: GameState, rule: VoteRule = getVoteRule()): number {
  return thresholdFor(rule, voters(state).length);
}

export function awaitingVoters(state: GameState): string[] {
  return voters(state)
    .filter((p) => !(p.discordId in state.votes))
    .map((p) => p.discordId);
}

export function castVote(
  state: GameState,
  voterId: string,
  candidateId: string,
  opts: { rule?: VoteRule; now?: () => Date } = {},
): VoteOutcome {
  const rule = opts.rule ?? getVoteRule();
  const unchanged = (reason: VoteOutcome['reason']): VoteOutcome => ({
    state,
    accepted: false,
    reason,
    previousCandidateId: null,
    roundWinnerId: null,
    awaitingVoters: awaitingVoters(state),
    sessionComplete: false,
  });

  if (state.status !== 'active') return unchanged('session_not_active');
  if (!voters(state).some((p) => p.discordId === voterId)) return unchanged('not_participant');
  if (!activeCandidates(state).some((p) => p.discordId === candidateId)) {
    return unchanged('not_candidate');
  }

  const previousCandidateId = state.votes[voterId] ?? null;
  const { [voterId]: _replaced, ...others } = state.votes;
  const votes = { ...others, [voterId]: candidateId };
  const voted: GameState = { ...state, votes };

  if (rule === 'half_first') {
    return castHalfFirst(state, voted, voterId, candidateId, previousCandidateId, opts.now);
  }

  const stillOut = awaitingVoters(voted);
  if (stillOut.length > 0) {
    // The consensus rule: do not read the tally until the group has spoken.
    return {
      state: voted,
      accepted: true,
      previousCandidateId,
      roundWinnerId: null,
      awaitingVoters: stillOut,
      sessionComplete: false,
    };
  }

  const tally = new Map<string, number>();
  // Iterate voters rather than the votes map. The denominator on the next line
  // is the voter count, so a ballot from anyone who is not a voter would be
  // counted in the numerator and not in the denominator - a candidate could
  // clear the threshold on a ghost vote. castVote cannot currently insert such
  // a key, but a rehydrated session could carry one.
  for (const v of voters(voted)) {
    const choice = votes[v.discordId];
    if (choice === undefined) continue;
    tally.set(choice, (tally.get(choice) ?? 0) + 1);
  }

  // A strict majority means at most one candidate can clear, so this is the
  // winner or there is none. No tie is representable.
  const winnerId = findRoundWinner(tally, voters(state).length);
  if (!winnerId) {
    return {
      state: voted,
      accepted: true,
      previousCandidateId,
      roundWinnerId: null,
      awaitingVoters: [],
      sessionComplete: false,
    };
  }

  return {
    ...lockRank(state, winnerId),
    accepted: true,
    previousCandidateId,
    awaitingVoters: [],
  };
}

/** Gives the open level to `winnerId` and moves to the next one, or ends the
 * game when only one person is left without a level. */
function lockRank(
  state: GameState,
  winnerId: string,
): { state: GameState; roundWinnerId: string; sessionComplete: boolean } {
  const winners = [...state.winners, { level: state.currentLevel, discordId: winnerId }];
  const nextLevel = state.currentLevel - 1;
  const complete = state.participants.length - winners.length <= 1 || nextLevel < 1;
  return {
    state: {
      ...state,
      votes: {},
      ...(state.voteLog ? { voteLog: [] } : {}),
      winners,
      currentLevel: nextLevel,
      status: complete ? 'completed' : state.status,
    },
    roundWinnerId: winnerId,
    sessionComplete: complete,
  };
}

/** half_first (ORD-1975): evaluate after EVERY vote, in arrival order. The
 * vote that lifts a candidate to ceil(n/2) locks the rank right then; a later
 * candidate who also reaches half never gets it because the round is already
 * over and the next round starts with an empty tally. Only the candidate who
 * just received this vote can newly reach the threshold (a changed vote only
 * lowers the previous candidate), so that is the one checked. */
function castHalfFirst(
  state: GameState,
  voted: GameState,
  voterId: string,
  candidateId: string,
  previousCandidateId: string | null,
  now: () => Date = () => new Date(),
): VoteOutcome {
  const log: VoteLogEntry[] = [
    ...(state.voteLog ?? []),
    {
      index: (state.voteLog?.length ?? 0) + 1,
      voterDiscordId: voterId,
      candidateDiscordId: candidateId,
      at: now().toISOString(),
    },
  ];
  const voterList = voters(voted);
  let count = 0;
  for (const v of voterList) if (voted.votes[v.discordId] === candidateId) count += 1;

  if (count < thresholdFor('half_first', voterList.length)) {
    return {
      state: { ...voted, voteLog: log },
      accepted: true,
      previousCandidateId,
      roundWinnerId: null,
      awaitingVoters: awaitingVoters(voted),
      sessionComplete: false,
    };
  }

  return {
    ...lockRank(state, candidateId),
    accepted: true,
    previousCandidateId,
    awaitingVoters: [],
    roundVoteLog: log,
  };
}

export type RosterRefusal =
  | 'already_in_group'
  | 'group_full'
  | 'not_in_group'
  | 'too_few_people'
  | 'too_few_voters';

/** A person joining after the start. Ranked people compete for the levels that
 * are still open; intro-only people vote and are not ranked. Someone who holds
 * a level and left simply gets their vote back. */
export function addPerson(
  state: GameState,
  person: Participant,
  introOnly: boolean,
): { state: GameState; refused?: RosterRefusal } {
  const id = person.discordId;
  if (state.leftIds?.includes(id)) {
    return { state: { ...state, leftIds: state.leftIds.filter((x) => x !== id) } };
  }
  if ([...state.participants, ...introVoters(state)].some((p) => p.discordId === id)) {
    return { state, refused: 'already_in_group' };
  }
  if (introOnly) return { state: { ...state, introVoters: [...introVoters(state), person] } };
  // Same cap as startSession: RESPECT_POINTS has no seventh entry.
  if (state.participants.length >= MAX_GROUP_MEMBERS) return { state, refused: 'group_full' };
  return { state: { ...state, participants: [...state.participants, person] } };
}

/** Takes a person out. Their vote stops counting, and votes for them are
 * dropped so those voters are asked again. Follow with settleRound: the round
 * may have been waiting only for this person. */
export function removePerson(
  state: GameState,
  id: string,
): { state: GameState; refused?: RosterRefusal } {
  const ranked = state.participants.some((p) => p.discordId === id);
  const intro = introVoters(state).some((p) => p.discordId === id);
  if ((!ranked && !intro) || state.leftIds?.includes(id)) return { state, refused: 'not_in_group' };

  const holdsLevel = state.winners.some((w) => w.discordId === id);
  const next: GameState = {
    ...state,
    participants: holdsLevel
      ? state.participants
      : state.participants.filter((p) => p.discordId !== id),
    asyncEntrantIds: holdsLevel
      ? state.asyncEntrantIds
      : state.asyncEntrantIds.filter((x) => x !== id),
    ...(intro ? { introVoters: introVoters(state).filter((p) => p.discordId !== id) } : {}),
    ...(holdsLevel ? { leftIds: [...(state.leftIds ?? []), id] } : {}),
    votes: Object.fromEntries(
      Object.entries(state.votes).filter(([voter, candidate]) => voter !== id && candidate !== id),
    ),
    // Same for the log of the open level, so the record of a decided level
    // lists only votes that could count towards it.
    ...(state.voteLog
      ? {
          voteLog: state.voteLog
            .filter((e) => e.voterDiscordId !== id && e.candidateDiscordId !== id)
            .map((e, i) => ({ ...e, index: i + 1 })),
        }
      : {}),
  };

  // The same floors startSession sets, so a host cannot remove their way into
  // a game that could never have been started.
  if (next.participants.length < MIN_GROUP_MEMBERS) return { state, refused: 'too_few_people' };
  const count = voters(next).length;
  if (count < 1 || (next.asyncEntrantIds.length > 0 && count < MIN_VOTERS)) {
    return { state, refused: 'too_few_voters' };
  }
  return { state: next };
}

/** Every level is decided and voting is on, yet the game is still open. That
 * only happens when the last save stopped partway: it needs finishing, not
 * more votes. */
export function isFinishPending(state: GameState): boolean {
  return state.status === 'active' && activeCandidates(state).length <= 1;
}

export interface SettleOutcome {
  state: GameState;
  roundWinnerId: string | null;
  sessionComplete: boolean;
  roundVoteLog?: VoteLogEntry[];
}

/** Re-reads the votes already cast against the room as it is now. castVote only
 * looks when somebody votes, so without this a round that was waiting for one
 * person would stay stuck after that person is removed. It only counts votes
 * the room cast, but who is in the room changes the bar, so adding or removing
 * someone can change the result. It does nothing while paused. */
export function settleRound(state: GameState, rule: VoteRule = getVoteRule()): SettleOutcome {
  const open: SettleOutcome = { state, roundWinnerId: null, sessionComplete: false };
  if (state.status !== 'active') return open;
  if (activeCandidates(state).length <= 1) {
    // One person left for the last place. Nothing to vote on; finalRanking
    // places them, the same as at the end of any game.
    return { ...open, state: { ...state, votes: {}, status: 'completed' }, sessionComplete: true };
  }
  if (rule === 'strict_majority' && awaitingVoters(state).length > 0) return open;

  // Votes are replayed in the order they were cast. A strict majority has one
  // possible winner. Under half_first a lower bar can leave two people on it,
  // and the one who got there first takes the rank.
  const needed = votesNeeded(state, rule);
  const canVote = new Set(voters(state).map((p) => p.discordId));
  const tally = new Map<string, number>();
  for (const [voter, candidate] of Object.entries(state.votes)) {
    if (!canVote.has(voter)) continue;
    const count = (tally.get(candidate) ?? 0) + 1;
    tally.set(candidate, count);
    if (count < needed) continue;

    return {
      ...lockRank(state, candidate),
      ...(state.voteLog?.length ? { roundVoteLog: state.voteLog } : {}),
    };
  }
  return open;
}

/** Ranked highest level first, with the Respect each member earned. The one
 * member never voted a level takes the next level down, as in group.py
 * end_fractal. */
export function finalRanking(state: GameState): RankedMember[] {
  if (state.status !== 'completed') {
    throw new Error('finalRanking: session is not complete');
  }
  const byId = new Map(state.participants.map((p) => [p.discordId, p]));
  const ordered = [...state.winners].sort((a, b) => b.level - a.level);

  const leftover = activeCandidates(state);
  const lowestAssigned = ordered.length > 0 ? ordered[ordered.length - 1].level : STARTING_LEVEL + 1;
  ordered.push(
    ...leftover.map((p, i) => ({ level: lowestAssigned - 1 - i, discordId: p.discordId })),
  );

  return ordered.map((w, index) => {
    const p = byId.get(w.discordId);
    if (!p) throw new Error(`finalRanking: no participant for ${w.discordId}`);
    return {
      discordId: p.discordId,
      displayName: p.displayName,
      wallet: p.wallet,
      level: w.level,
      rank: index + 1,
      respectPoints: RESPECT_POINTS[index] ?? 0,
    };
  });
}
