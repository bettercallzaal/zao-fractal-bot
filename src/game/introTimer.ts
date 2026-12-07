// Pure turn timer for a fractal room (ORD-1895). No I/O, no discord.js, no
// real clock: every function that cares about time takes `now` (epoch ms), so
// tests drive it with a fake clock and the Discord adapter passes Date.now().
//
// Two roles share one timer:
//   - presenter: ranked, default 4 minutes.
//   - intro: intro-only. Speaks in a block at the start or end (host picks,
//     default start), default 1 minute. Never ranked and never in a
//     submission, but votes on the ranking (see session.ts introVoters).
//
// There is deliberately NO group-size cap here. The 6-person cap belongs to
// the ranking ladder (MAX_GROUP_MEMBERS, RESPECT_POINTS), not to who may take
// a turn.

export const DEFAULT_PRESENTER_MINUTES = 4;
export const DEFAULT_INTRO_MINUTES = 1;

export type TimerRole = 'intro' | 'presenter';
export type IntroPosition = 'start' | 'end';

export interface TimerPerson {
  discordId: string;
  displayName: string;
  role: TimerRole;
}

export interface Turn extends TimerPerson {
  durationMs: number;
}

export interface TimerOptions {
  presenterMs?: number;
  introMs?: number;
  introPosition?: IntroPosition;
}

export function minutesToMs(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new RangeError(`minutes must be a positive number, got ${minutes}`);
  }
  return Math.round(minutes * 60_000);
}

/** Order the room into turns: the intro block goes at the start or the end,
 * presenters keep their given order in between/after. Intros keep their given
 * order too. Throws on an empty room or a duplicated id. */
export function buildTurns(people: readonly TimerPerson[], opts: TimerOptions = {}): Turn[] {
  const presenterMs = opts.presenterMs ?? minutesToMs(DEFAULT_PRESENTER_MINUTES);
  const introMs = opts.introMs ?? minutesToMs(DEFAULT_INTRO_MINUTES);
  const position = opts.introPosition ?? 'start';
  if (presenterMs <= 0 || introMs <= 0) throw new RangeError('turn durations must be positive');
  if (people.length === 0) throw new RangeError('the timer needs at least one person');

  const seen = new Set<string>();
  for (const p of people) {
    if (seen.has(p.discordId)) throw new RangeError(`duplicate person ${p.discordId}`);
    seen.add(p.discordId);
  }

  const intros = people
    .filter((p) => p.role === 'intro')
    .map((p) => ({ ...p, durationMs: introMs }));
  const presenters = people
    .filter((p) => p.role === 'presenter')
    .map((p) => ({ ...p, durationMs: presenterMs }));
  return position === 'start' ? [...intros, ...presenters] : [...presenters, ...intros];
}

/** The ranking candidates and the intro-only voters, from one mixed room. An
 * id listed as intro that is not in the room is ignored. */
export function partitionRoom<T extends { discordId: string }>(
  room: readonly T[],
  introIds: Iterable<string>,
): { presenters: T[]; intros: T[] } {
  const intro = new Set(introIds);
  return {
    presenters: room.filter((p) => !intro.has(p.discordId)),
    intros: room.filter((p) => intro.has(p.discordId)),
  };
}

export interface TimerState {
  turns: Turn[];
  index: number;
  /** Epoch ms the current turn began. Each next turn starts exactly one
   * duration after the last, so a late tick does not drift the schedule. */
  turnStartedAt: number;
  warned: boolean;
  status: 'running' | 'finished';
}

export type TimerEvent =
  | { type: 'turn_started'; turn: Turn; index: number; total: number; remainingMs: number }
  | { type: 'warning'; turn: Turn; remainingMs: number }
  | { type: 'turn_ended'; turn: Turn; index: number }
  | { type: 'finished' };

export function startTimer(turns: Turn[], now: number): { state: TimerState; events: TimerEvent[] } {
  if (turns.length === 0) throw new RangeError('no turns to run');
  const state: TimerState = { turns, index: 0, turnStartedAt: now, warned: false, status: 'running' };
  return { state, events: [startedEvent(state)] };
}

/** How long before the end of a turn the warning fires: 60s for turns of two
 * minutes or more, otherwise 15s. A turn too short for either gets none. */
export function warningLeadMs(durationMs: number): number {
  const lead = durationMs >= 120_000 ? 60_000 : 15_000;
  return durationMs > lead ? lead : 0;
}

export function remainingMs(state: TimerState, now: number): number {
  if (state.status === 'finished') return 0;
  const turn = state.turns[state.index];
  return Math.max(0, state.turnStartedAt + turn.durationMs - now);
}

function startedEvent(state: TimerState): TimerEvent {
  const turn = state.turns[state.index];
  return {
    type: 'turn_started',
    turn,
    index: state.index,
    total: state.turns.length,
    remainingMs: turn.durationMs,
  };
}

/** Advance to `now`. Emits a warning once per turn, and rolls over every turn
 * whose time has fully elapsed (a late tick may cross more than one). */
export function tickTimer(
  prev: TimerState,
  now: number,
): { state: TimerState; events: TimerEvent[] } {
  if (prev.status === 'finished') return { state: prev, events: [] };
  let state = prev;
  const events: TimerEvent[] = [];

  for (;;) {
    const turn = state.turns[state.index];
    const endsAt = state.turnStartedAt + turn.durationMs;
    if (now >= endsAt) {
      events.push({ type: 'turn_ended', turn, index: state.index });
      if (state.index + 1 >= state.turns.length) {
        state = { ...state, status: 'finished', warned: true };
        events.push({ type: 'finished' });
        break;
      }
      state = { ...state, index: state.index + 1, turnStartedAt: endsAt, warned: false };
      // Only announce a turn that is still current once we are done rolling.
      if (now < endsAt + state.turns[state.index].durationMs) events.push(startedEvent(state));
      continue;
    }
    const lead = warningLeadMs(turn.durationMs);
    if (!state.warned && lead > 0 && endsAt - now <= lead) {
      state = { ...state, warned: true };
      events.push({ type: 'warning', turn, remainingMs: endsAt - now });
    }
    break;
  }
  return { state, events };
}

/** Host skips the current speaker; the next turn starts now. */
export function skipTurn(
  prev: TimerState,
  now: number,
): { state: TimerState; events: TimerEvent[] } {
  if (prev.status === 'finished') return { state: prev, events: [] };
  const turn = prev.turns[prev.index];
  const events: TimerEvent[] = [{ type: 'turn_ended', turn, index: prev.index }];
  if (prev.index + 1 >= prev.turns.length) {
    events.push({ type: 'finished' });
    return { state: { ...prev, status: 'finished', warned: true }, events };
  }
  const state: TimerState = { ...prev, index: prev.index + 1, turnStartedAt: now, warned: false };
  events.push(startedEvent(state));
  return { state, events };
}

export function formatRemaining(ms: number): string {
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** One line per event, for the channel. */
export function describeEvent(e: TimerEvent): string {
  switch (e.type) {
    case 'turn_started': {
      const kind = e.turn.role === 'intro' ? 'Intro' : 'Presenter';
      return `${kind} ${e.index + 1} of ${e.total}: <@${e.turn.discordId}> - ${formatRemaining(e.remainingMs)} on the clock.`;
    }
    case 'warning':
      return `<@${e.turn.discordId}>: ${formatRemaining(e.remainingMs)} left.`;
    case 'turn_ended':
      return `Time. <@${e.turn.discordId}> is done.`;
    case 'finished':
      return 'All turns are done.';
  }
}

export function statusLine(state: TimerState, now: number): string {
  if (state.status === 'finished') return 'The timer has finished.';
  const turn = state.turns[state.index];
  return `Now: <@${turn.discordId}> (${turn.role}, turn ${state.index + 1} of ${state.turns.length}) - ${formatRemaining(remainingMs(state, now))} left.`;
}

/** Discord user ids out of free text such as "<@123> <@!456> 789". Order kept,
 * duplicates dropped. Used for the `intro` command option. */
export function parseIntroIds(text: string | null | undefined): string[] {
  if (!text) return [];
  const ids: string[] = [];
  for (const m of text.matchAll(/<@!?(\d{15,25})>|\b(\d{15,25})\b/g)) {
    const id = m[1] ?? m[2];
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}
