import { describe, expect, it } from 'vitest';
import { getVoteRule } from '@fractalbot/shared';
import { halfThreshold, majorityThreshold, thresholdFor } from '../lib/voteThreshold.js';
import { castVote, startSession, type GameState } from './session.js';

function game(n: number): GameState {
  return startSession({
    threadId: 't',
    meetingNumber: 1,
    groupNumber: 'g',
    participants: Array.from({ length: n }, (_, i) => ({
      discordId: `u${i + 1}`,
      displayName: `U${i + 1}`,
      wallet: null,
    })),
  });
}
const t = (s: number) => () => new Date(Date.UTC(2026, 11, 8, 12, 0, s));

describe('VOTE_RULE config', () => {
  it('defaults to strict_majority when unset or empty', () => {
    expect(getVoteRule({})).toBe('strict_majority');
    expect(getVoteRule({ VOTE_RULE: '' })).toBe('strict_majority');
  });
  it('accepts half_first', () => {
    expect(getVoteRule({ VOTE_RULE: 'half_first' })).toBe('half_first');
  });
  it('falls back to strict_majority on a typo, with a warning naming it', () => {
    const warnings: string[] = [];
    expect(getVoteRule({ VOTE_RULE: 'half' }, (m) => warnings.push(m))).toBe(
      'strict_majority',
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"half"');
  });
});

describe('R1 threshold = ceil(n/2) under half_first', () => {
  it.each([
    [2, 1, 2],
    [3, 2, 2],
    [4, 2, 3],
    [5, 3, 3],
    [6, 3, 4],
    [7, 4, 4],
    [8, 4, 5],
  ])('n=%i: half %i, strict %i', (n, half, strict) => {
    expect(halfThreshold(n)).toBe(half);
    expect(thresholdFor('half_first', n)).toBe(half);
    expect(thresholdFor('strict_majority', n)).toBe(strict);
    expect(majorityThreshold(n)).toBe(strict);
  });
});

describe('R2 first to reach half wins, under half_first', () => {
  const opts = (s: number) => ({ rule: 'half_first' as const, now: t(s) });

  it('locks at the vote that reaches half, before everyone has voted', () => {
    let s = game(6);
    // u1,u2 -> u5 ; u3,u4 -> u6 ; then u5 gets a third vote first
    s = castVote(s, 'u1', 'u5', opts(1)).state;
    s = castVote(s, 'u3', 'u6', opts(2)).state;
    s = castVote(s, 'u2', 'u5', opts(3)).state;
    s = castVote(s, 'u4', 'u6', opts(4)).state;
    const mid = castVote(s, 'u5', 'u5', opts(5));
    expect(mid.roundWinnerId).toBe('u5'); // 3 of 6 reached by u5 first
    // u6 would also have reached 3 with u6's next vote, but the rank is locked
    expect(mid.state.winners).toEqual([{ level: 6, discordId: 'u5' }]);
    expect(mid.state.votes).toEqual({});
    expect(mid.roundVoteLog?.map((e) => [e.index, e.voterDiscordId, e.candidateDiscordId])).toEqual([
      [1, 'u1', 'u5'],
      [2, 'u3', 'u6'],
      [3, 'u2', 'u5'],
      [4, 'u4', 'u6'],
      [5, 'u5', 'u5'],
    ]);
    expect(mid.roundVoteLog?.[0]?.at).toBe('2026-12-08T12:00:01.000Z');
    // The next round starts clean: u6 does not inherit a locked rank.
    expect(mid.state.voteLog).toEqual([]);
    const next = castVote(mid.state, 'u6', 'u6', opts(6));
    expect(next.roundWinnerId).toBeNull();
  });

  it('a 3-3 split goes to whoever reaches 3 first, in vote order', () => {
    let s = game(6);
    const order: [string, string][] = [
      ['u1', 'u5'], ['u2', 'u6'], ['u3', 'u5'], ['u4', 'u6'], ['u5', 'u6'], ['u6', 'u5'],
    ];
    let last = castVote(s, order[0]![0], order[0]![1], opts(0));
    s = last.state;
    for (const [i, [v, c]] of order.slice(1).entries()) {
      last = castVote(s, v, c, opts(i + 1));
      s = last.state;
      if (last.roundWinnerId) break;
    }
    // u6 reaches 3 at vote 5 (u2,u4,u5); u5 would only reach 3 at vote 6.
    expect(last.roundWinnerId).toBe('u6');
    expect(last.roundVoteLog).toHaveLength(5);
  });

  it('default rule still rejects a 3-3 split with no winner', () => {
    let s = game(6);
    const votes: [string, string][] = [
      ['u1', 'u5'], ['u2', 'u6'], ['u3', 'u5'], ['u4', 'u6'], ['u5', 'u6'], ['u6', 'u5'],
    ];
    let last = castVote(s, 'u1', 'u5');
    for (const [v, c] of votes.slice(1)) {
      s = last.state;
      last = castVote(s, v, c);
      expect(last.roundWinnerId).toBeNull();
    }
    expect(last.awaitingVoters).toEqual([]);
    expect(last.state.winners).toEqual([]);
    expect(last.roundVoteLog).toBeUndefined();
    expect(last.state.voteLog).toBeUndefined();
  });

  it('a changed vote counts in order and cannot lock for the old candidate', () => {
    let s = game(4);
    s = castVote(s, 'u1', 'u3', opts(1)).state;
    s = castVote(s, 'u1', 'u4', opts(2)).state; // moves away
    const r = castVote(s, 'u2', 'u3', opts(3)); // u3 has 1 of 2 needed
    expect(r.roundWinnerId).toBeNull();
    const r2 = castVote(r.state, 'u3', 'u3', opts(4));
    expect(r2.roundWinnerId).toBe('u3');
    expect(r2.roundVoteLog).toHaveLength(4);
  });
});
