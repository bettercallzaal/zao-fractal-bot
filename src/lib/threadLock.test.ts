import { describe, expect, it } from 'vitest';
import { withThreadLock } from './threadLock.js';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

describe('withThreadLock', () => {
  it('runs work for one thread strictly in order', async () => {
    const log: string[] = [];
    const job = (name: string) => async () => {
      log.push(`${name} in`);
      await tick();
      log.push(`${name} out`);
    };
    await Promise.all([withThreadLock('t', job('a')), withThreadLock('t', job('b'))]);
    expect(log).toEqual(['a in', 'a out', 'b in', 'b out']);
  });

  it('an error reaches its own caller and still releases the lock', async () => {
    const failed = withThreadLock('t', async () => {
      await tick();
      throw new Error('boom');
    });
    const next = withThreadLock('t', async () => 'ran');
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ran');
  });

  it('does not make one thread wait for another', async () => {
    let release = () => {};
    const slow = withThreadLock('t1', () => new Promise<void>((resolve) => (release = resolve)));
    await expect(withThreadLock('t2', async () => 'ran')).resolves.toBe('ran');
    release();
    await slow;
  });
});
