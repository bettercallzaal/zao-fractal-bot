import { describe, expect, it } from 'vitest';
import type { VoteRule } from '@fractalbot/shared';
import {
  addPerson,
  awaitingVoters,
  castVote,
  finalRanking,
  removePerson,
  settleRound,
  startSession,
  voters,
  votesNeeded,
  type GameState,
} from './session.js';

const person = (id: string) => ({ discordId: id, displayName: id, wallet: null });

const room = (n: number, extra: { intro?: string[]; async?: string[] } = {}): GameState =>
  startSession({
    threadId: 't',
    meetingNumber: 1,
    groupNumber: '1',
    participants: [
      ...Array.from({ length: n }, (_, i) => person(`p${i + 1}`)),
      ...(extra.async ?? []).map(person),
    ],
    asyncEntrantIds: extra.async,
    introVoters: extra.intro?.map(person),
  });

function vote(state: GameState, rule: VoteRule, ...pairs: [string, string][]): GameState {
  for (const [voter, candidate] of pairs) {
    const out = castVote(state, voter, candidate, { rule });
    expect(out.accepted).toBe(true);
    state = out.state;
  }
  return state;
}

// [people, needed] at 3 to 6 voters.
const NEEDED: Record<VoteRule, Record<number, number>> = {
  strict_majority: { 2: 2, 3: 2, 4: 3, 5: 3, 6: 4, 7: 4 },
  half_first: { 2: 1, 3: 2, 4: 2, 5: 3, 6: 3, 7: 4 },
};

describe.each(['strict_majority', 'half_first'] as const)('votes needed under %s', (rule) => {
  it.each([3, 4, 5, 6])('%i people: right at the start, after a remove and after an add', (n) => {
    const start = room(n);
    expect(votesNeeded(start, rule)).toBe(NEEDED[rule][n]);
    const fewer = removePerson(start, 'p1').state;
    expect(votesNeeded(fewer, rule)).toBe(NEEDED[rule][n - 1]);
    expect(votesNeeded(addPerson(fewer, person('late'), false).state, rule)).toBe(NEEDED[rule][n]);
    // Intro-only people raise the bar too, even when all ranked places are taken.
    expect(votesNeeded(addPerson(start, person('late'), true).state, rule)).toBe(
      NEEDED[rule][n + 1],
    );
  });

  it.each([3, 4, 5, 6])('%i people: the one everybody waited for is removed', (n) => {
    // Votes set directly: under half_first castVote would have ended the round.
    const votes = Object.fromEntries(
      Array.from({ length: n - 1 }, (_, i) => [`p${i + 1}`, 'p1']),
    );
    const out = settleRound(removePerson({ ...room(n), votes }, `p${n}`).state, rule);
    expect(out.roundWinnerId).toBe('p1');
    expect(out.sessionComplete).toBe(n === 3);
  });

  it('can still be played to the end after an add and a remove', () => {
    let state = addPerson(room(3), person('late'), false).state;
    state = removePerson(state, 'p2').state;
    while (state.status === 'active') {
      const target = state.participants.find(
        (p) => !state.winners.some((w) => w.discordId === p.discordId),
      )!.discordId;
      for (const v of voters(state)) {
        const out = castVote(state, v.discordId, target, { rule });
        expect(out.accepted).toBe(true);
        state = out.state;
        if (out.roundWinnerId) break;
      }
    }
    expect(finalRanking(state).map((r) => r.respectPoints)).toEqual([110, 68, 42]);
  });
});

describe('removePerson', () => {
  it('drops their vote and the votes for them, and asks those voters again', () => {
    let state = vote(room(4), 'strict_majority', ['p1', 'p2'], ['p2', 'p3'], ['p3', 'p2']);
    state = removePerson(state, 'p2').state;
    expect(state.votes).toEqual({});
    expect(awaitingVoters(state)).toEqual(['p1', 'p3', 'p4']);
  });

  it('a level holder keeps the level and the Respect, and is not waited for', () => {
    let state = vote(room(3), 'strict_majority', ['p1', 'p1'], ['p2', 'p1'], ['p3', 'p1']);
    state = removePerson(state, 'p1').state;
    expect(voters(state).map((p) => p.discordId)).toEqual(['p2', 'p3']);
    expect(castVote(state, 'p1', 'p2').reason).toBe('not_participant');
    state = vote(state, 'strict_majority', ['p2', 'p3'], ['p3', 'p3']);
    expect(finalRanking(state).map((r) => [r.discordId, r.respectPoints])).toEqual([
      ['p1', 110],
      ['p3', 68],
      ['p2', 42],
    ]);
  });

  it('a level holder who comes back votes again and is not listed twice', () => {
    let state = vote(room(3), 'strict_majority', ['p1', 'p1'], ['p2', 'p1'], ['p3', 'p1']);
    state = removePerson(state, 'p1').state;
    expect(removePerson(state, 'p1').refused).toBe('not_in_group');
    state = addPerson(state, person('p1'), true).state;
    expect(voters(state).map((p) => p.discordId)).toEqual(['p1', 'p2', 'p3']);
    expect(state.participants).toHaveLength(3);
  });

  it('an intro-only voter can be removed, and was never ranked', () => {
    const state = room(2, { intro: ['i1'] });
    const out = removePerson(state, 'i1');
    expect(out.refused).toBeUndefined();
    expect(voters(out.state)).toHaveLength(2);
  });

  it('refuses a stranger, the last pair, and too few voters for async entrants', () => {
    expect(removePerson(room(3), 'nobody').refused).toBe('not_in_group');
    expect(removePerson(room(2), 'p1').refused).toBe('too_few_people');
    expect(removePerson(room(3, { async: ['a1'] }), 'p1').refused).toBe('too_few_voters');
  });

  it('one candidate left finishes the game by the usual last-place rule', () => {
    let state = vote(room(3), 'strict_majority', ['p1', 'p1'], ['p2', 'p1'], ['p3', 'p1']);
    state = removePerson(state, 'p3').state;
    const out = settleRound(state, 'strict_majority');
    expect(out.sessionComplete).toBe(true);
    expect(out.roundWinnerId).toBeNull();
    expect(finalRanking(out.state).map((r) => r.discordId)).toEqual(['p1', 'p2']);
  });
});

describe('the half_first vote log', () => {
  it('drops a removed person, and the locked log holds only votes that counted', () => {
    let state = vote(room(5), 'half_first', ['p5', 'p1'], ['p1', 'p5'], ['p2', 'p1']);
    state = removePerson(state, 'p5').state;
    expect(state.voteLog?.map((e) => [e.index, e.voterDiscordId])).toEqual([[1, 'p2']]);
    const out = castVote(state, 'p3', 'p1', { rule: 'half_first' });
    expect(out.roundVoteLog?.map((e) => [e.index, e.voterDiscordId])).toEqual([
      [1, 'p2'],
      [2, 'p3'],
    ]);
  });
});

describe('addPerson', () => {
  it('refuses a duplicate, an intro duplicate and a seventh ranked person', () => {
    expect(addPerson(room(3), person('p1'), false).refused).toBe('already_in_group');
    expect(addPerson(room(3, { intro: ['i1'] }), person('i1'), false).refused).toBe(
      'already_in_group',
    );
    expect(addPerson(room(6), person('late'), false).refused).toBe('group_full');
    expect(addPerson(room(6), person('late'), true).refused).toBeUndefined();
  });

  it('a late person can be voted for and has to be waited for', () => {
    let state = vote(room(3), 'strict_majority', ['p1', 'p2'], ['p2', 'p2']);
    state = addPerson(state, person('late'), false).state;
    expect(awaitingVoters(state)).toEqual(['p3', 'late']);
    expect(castVote(state, 'p3', 'late').accepted).toBe(true);
  });
});

describe('settleRound', () => {
  it('does nothing while paused, or while a strict round still waits for someone', () => {
    const state = { ...room(3), votes: { p1: 'p1', p2: 'p1', p3: 'p1' } };
    expect(settleRound({ ...state, status: 'paused' }, 'strict_majority').roundWinnerId).toBeNull();
    const waiting = { ...room(3), votes: { p1: 'p1', p2: 'p1' } };
    expect(settleRound(waiting, 'strict_majority').roundWinnerId).toBeNull();
  });

  it('strict: everyone voted and nobody has a majority, so it stays open', () => {
    const state = { ...room(4), votes: { p1: 'p1', p2: 'p1', p3: 'p2', p4: 'p2' } };
    expect(settleRound(state, 'strict_majority').roundWinnerId).toBeNull();
  });

  it('half_first: when a lower bar leaves two people on it, the first there wins', () => {
    // 5 voters need 3. p1 has 2 and p2 has 2; removing p5 makes the bar 2.
    const p2First = vote(room(5), 'half_first', ['p1', 'p1'], ['p2', 'p2'], ['p3', 'p2'], ['p4', 'p1']);
    expect(settleRound(removePerson(p2First, 'p5').state, 'half_first').roundWinnerId).toBe('p2');
  });

  it('half_first: a changed vote counts from when it was changed', () => {
    // p1 votes first, then switches last, so p2 got to 2 before p1 did.
    const state = vote(
      room(5),
      'half_first',
      ['p1', 'p3'],
      ['p2', 'p2'],
      ['p3', 'p1'],
      ['p4', 'p2'],
      ['p1', 'p1'],
    );
    expect(settleRound(removePerson(state, 'p5').state, 'half_first').roundWinnerId).toBe('p2');
  });
});
