// One at a time per thread. Every handler that reads the live game, awaits the
// database and writes the game back must run inside this, or two of them start
// from the same old state and the later one erases the earlier one.
//
// In memory on purpose: one bot process owns a thread (migration 0007 is what
// guards against two), so nothing here needs to survive a restart.

const tails = new Map<string, Promise<void>>();

/** Runs `fn` after everything already queued for `threadId` has finished,
 * whether that work succeeded or threw. Other threads are not held up. Do not
 * call it for a thread from inside its own `fn`: it would wait on itself. */
export async function withThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
  const run = (tails.get(threadId) ?? Promise.resolve()).then(fn);
  // The stored tail never rejects, so one failure cannot jam the thread.
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(threadId, tail);
  try {
    return await run;
  } finally {
    if (tails.get(threadId) === tail) tails.delete(threadId);
  }
}
