import { describe, expect, it } from 'vitest';
import {
  buildTurns,
  parseIntroIds,
  partitionRoom,
  remainingMs,
  skipTurn,
  startTimer,
  tickTimer,
  type TimerEvent,
  type TimerPerson,
} from './introTimer.js';
import { castVote, finalRanking, startSession, voters, type Participant } from './session.js';
import { majorityThreshold } from '../lib/voteThreshold.js';

const MIN = 60_000;

function room(n: number): Participant[] {
  return Array.from({ length: n }, (_, i) => ({
    discordId: `u${i + 1}`,
    displayName: `User ${i + 1}`,
    wallet: null,
  }));
}

// 8 people: u1,u2 are intro-only, u3..u8 are the six presenters.
const eight = room(8);
const introIds = ['u1', 'u2'];

function people(): TimerPerson[] {
  const { presenters, intros } = partitionRoom(eight, introIds);
  return [
    ...presenters.map((p) => ({ ...p, role: 'presenter' as const })),
    ...intros.map((p) => ({ ...p, role: 'intro' as const })),
  ];
}

describe('timer: 8 people, 2 intro and 6 presenters', () => {
  it('runs all 8 turns with default 1 min intros and 4 min presenters', () => {
    const turns = buildTurns(people());
    expect(turns).toHaveLength(8);
    expect(turns.filter((t) => t.role === 'intro').every((t) => t.durationMs === 1 * MIN)).toBe(true);
    expect(turns.filter((t) => t.role === 'presenter').every((t) => t.durationMs === 4 * MIN)).toBe(true);
  });

  it('has no 6-person cap: 12 presenters all get a turn', () => {
    const many = room(12).map((p) => ({ ...p, role: 'presenter' as const }));
    expect(buildTurns(many)).toHaveLength(12);
  });

  it('puts the intro block first by default', () => {
    expect(buildTurns(people()).map((t) => t.discordId)).toEqual([
      'u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8',
    ]);
  });

  it('puts the intro block last when the host picks end', () => {
    const ids = buildTurns(people(), { introPosition: 'end' }).map((t) => t.discordId);
    expect(ids).toEqual(['u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u1', 'u2']);
  });

  it('honours configured durations', () => {
    const turns = buildTurns(people(), { presenterMs: 2 * MIN, introMs: 30_000 });
    expect(turns[0].durationMs).toBe(30_000);
    expect(turns[7].durationMs).toBe(2 * MIN);
  });

  it('rejects an empty room and duplicate ids', () => {
    expect(() => buildTurns([])).toThrow(RangeError);
    const p = people();
    expect(() => buildTurns([p[0], p[0]])).toThrow(/duplicate/);
  });
});

describe('timer clock (injected, no real time)', () => {
  it('announces the turn, warns once, rolls over without drift', () => {
    const turns = buildTurns(people());
    const t0 = 1_000_000;
    const started = startTimer(turns, t0);
    expect(started.events[0]).toMatchObject({ type: 'turn_started', index: 0 });
    expect(remainingMs(started.state, t0 + 15_000)).toBe(45_000);

    // 1 min intro: warning at 15s left, once.
    let r = tickTimer(started.state, t0 + 45_000);
    expect(r.events.map((e) => e.type)).toEqual(['warning']);
    r = tickTimer(r.state, t0 + 50_000);
    expect(r.events).toEqual([]);

    // A late tick (2s past) rolls to turn 2 and starts it exactly at t0+60s.
    r = tickTimer(r.state, t0 + 62_000);
    expect(r.events.map((e) => e.type)).toEqual(['turn_ended', 'turn_started']);
    expect(r.state.turnStartedAt).toBe(t0 + 60_000);
    expect(remainingMs(r.state, t0 + 62_000)).toBe(58_000);
  });

  it('a 4 minute presenter is warned at 60s left', () => {
    const turns = buildTurns(people(), { introPosition: 'end' });
    const started = startTimer(turns, 0);
    const r = tickTimer(started.state, 3 * MIN);
    const w = r.events.find((e) => e.type === 'warning') as Extract<TimerEvent, { type: 'warning' }>;
    expect(w.remainingMs).toBe(MIN);
  });

  it('runs to the end across all 8 turns, then finishes', () => {
    const turns = buildTurns(people());
    let { state } = startTimer(turns, 0);
    const total = turns.reduce((a, t) => a + t.durationMs, 0);
    expect(total).toBe(2 * MIN + 6 * 4 * MIN);
    const r = tickTimer(state, total + 1);
    state = r.state;
    expect(state.status).toBe('finished');
    expect(r.events.filter((e) => e.type === 'turn_ended')).toHaveLength(8);
    expect(r.events.at(-1)).toEqual({ type: 'finished' });
    expect(tickTimer(state, total + 5_000).events).toEqual([]);
  });

  it('skip moves to the next speaker now and finishes on the last', () => {
    const turns = buildTurns(people());
    const { state } = startTimer(turns, 0);
    const s = skipTurn(state, 10_000);
    expect(s.state.index).toBe(1);
    expect(s.state.turnStartedAt).toBe(10_000);
    let cur = s.state;
    for (let i = 0; i < 6; i++) cur = skipTurn(cur, 10_000).state;
    expect(cur.index).toBe(7);
    expect(skipTurn(cur, 10_000).state.status).toBe('finished');
  });
});

describe('parseIntroIds', () => {
  it('reads mentions and raw ids, de-duplicated', () => {
    expect(parseIntroIds('<@111111111111111111> <@!222222222222222222> 111111111111111111')).toEqual([
      '111111111111111111',
      '222222222222222222',
    ]);
    expect(parseIntroIds(null)).toEqual([]);
  });
});

describe('ranking with intro-only voters', () => {
  const { presenters, intros } = partitionRoom(eight, introIds);
  const newGame = () =>
    startSession({
      threadId: 't',
      meetingNumber: 1,
      groupNumber: '1',
      participants: presenters,
      introVoters: intros,
    });

  it('accepts 8 people: 6 candidates, 8 voters', () => {
    const s = newGame();
    expect(s.participants).toHaveLength(6);
    expect(voters(s)).toHaveLength(8);
  });

  it('vote threshold rule is unchanged: strict majority of the voters', () => {
    expect(majorityThreshold(8)).toBe(5);
    expect(majorityThreshold(6)).toBe(4);
  });

  it('an intro person can vote, and the round waits for them', () => {
    let s = newGame();
    for (const v of ['u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u2']) {
      const o = castVote(s, v, 'u3');
      expect(o.accepted).toBe(true);
      expect(o.roundWinnerId).toBeNull();
      s = o.state;
    }
    const last = castVote(s, 'u1', 'u3');
    expect(last.accepted).toBe(true);
    expect(last.roundWinnerId).toBe('u3');
  });

  it('an intro vote can decide the round', () => {
    // 4 presenters vote A, 4 (incl. 2 intro) ... threshold is 5 of 8.
    let s = newGame();
    const picks: Record<string, string> = {
      u1: 'u3', u2: 'u3', u3: 'u3', u4: 'u3', u5: 'u4', u6: 'u4', u7: 'u4', u8: 'u4',
    };
    let out = castVote(s, 'u1', 'u3');
    for (const [v, c] of Object.entries(picks)) {
      out = castVote(out.state, v, c);
    }
    expect(out.roundWinnerId).toBeNull();
    // u2 switches to u4: 5 of 8 for u4.
    out = castVote(out.state, 'u2', 'u4');
    expect(out.roundWinnerId).toBe('u4');
  });

  it('an intro person can never be voted for', () => {
    const s = newGame();
    const o = castVote(s, 'u3', 'u1');
    expect(o.accepted).toBe(false);
    expect(o.reason).toBe('not_candidate');
  });

  it('an intro person is never in the ranking or the submission', () => {
    let s = newGame();
    // Every voter picks the first remaining candidate each round.
    while (s.status === 'active') {
      const target = s.participants.find((p) => !s.winners.some((w) => w.discordId === p.discordId))!;
      let out = castVote(s, voters(s)[0].discordId, target.discordId);
      for (const v of voters(s).slice(1)) {
        if (out.roundWinnerId) break;
        out = castVote(out.state, v.discordId, target.discordId);
      }
      s = out.state;
    }
    const ranking = finalRanking(s);
    expect(ranking).toHaveLength(6);
    const ids = ranking.map((r) => r.discordId);
    expect(ids).not.toContain('u1');
    expect(ids).not.toContain('u2');
    expect(ranking.map((r) => r.respectPoints)).toEqual([110, 68, 42, 26, 16, 10]);
    expect(s.winners.map((w) => w.discordId)).not.toContain('u1');
  });

  it('presenters stay capped at 6 for the ladder', () => {
    expect(() =>
      startSession({ threadId: 't', meetingNumber: 1, groupNumber: '1', participants: room(7) }),
    ).toThrow(RangeError);
  });

  it('rejects an intro person who is also a candidate', () => {
    expect(() =>
      startSession({
        threadId: 't',
        meetingNumber: 1,
        groupNumber: '1',
        participants: presenters,
        introVoters: [presenters[0]],
      }),
    ).toThrow(/already a participant/);
  });
});
