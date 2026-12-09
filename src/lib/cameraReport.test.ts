import { describe, expect, it } from 'vitest';
import { cameraReport, readAllPages, type CameraEvent } from './cameraReport.js';

const S = 1_000_000;
const sec = (n: number) => S + n * 1000;
const ev = (discordId: string, type: CameraEvent['type'], at: number): CameraEvent => ({
  discordId,
  type,
  channelId: 'c',
  at: sec(at),
});

describe('R3 camera on the whole time they were present', () => {
  it('yes: joined with camera on, never off, stayed to the end', () => {
    const r = cameraReport([ev('a', 'joined', 0), ev('a', 'camera_on', 0)], sec(0), sec(600));
    expect(r).toEqual([
      { discordId: 'a', presentSeconds: 600, cameraOnSeconds: 600, cameraOffSeconds: 0, cameraOnWholeTime: true },
    ]);
  });

  it('no: toggled off for a stretch, with on/off seconds', () => {
    const r = cameraReport(
      [ev('a', 'joined', 0), ev('a', 'camera_on', 0), ev('a', 'camera_off', 100), ev('a', 'camera_on', 130)],
      sec(0),
      sec(600),
    );
    expect(r[0]).toMatchObject({ cameraOnSeconds: 570, cameraOffSeconds: 30, cameraOnWholeTime: false });
  });

  it('no: joined with camera off then turned it on', () => {
    const r = cameraReport([ev('a', 'joined', 0), ev('a', 'camera_on', 60)], sec(0), sec(600));
    expect(r[0]).toMatchObject({ cameraOnSeconds: 540, cameraOffSeconds: 60, cameraOnWholeTime: false });
  });

  it('yes: joined late and left early still counts if camera on while present', () => {
    const r = cameraReport(
      [ev('a', 'joined', 100), ev('a', 'camera_on', 100), ev('a', 'left', 400)],
      sec(0),
      sec(600),
    );
    expect(r[0]).toMatchObject({ presentSeconds: 300, cameraOnSeconds: 300, cameraOnWholeTime: true });
  });

  it('leave and rejoin: off-camera second stay breaks whole-session', () => {
    const r = cameraReport(
      [
        ev('a', 'joined', 0), ev('a', 'camera_on', 0), ev('a', 'left', 200),
        ev('a', 'joined', 300), ev('a', 'left', 400),
      ],
      sec(0),
      sec(600),
    );
    expect(r[0]).toMatchObject({ presentSeconds: 300, cameraOnSeconds: 200, cameraOffSeconds: 100, cameraOnWholeTime: false });
  });

  it('member who joined before the window is clipped to it', () => {
    const r = cameraReport(
      [ev('a', 'joined', -500), ev('a', 'camera_on', -500)],
      sec(0),
      sec(600),
    );
    expect(r[0]).toMatchObject({ presentSeconds: 600, cameraOnSeconds: 600, cameraOnWholeTime: true });
  });

  it('absent members are not reported; members are independent', () => {
    const r = cameraReport(
      [ev('a', 'joined', 0), ev('a', 'camera_on', 0), ev('b', 'joined', 0), ev('z', 'joined', 700), ev('z', 'left', 800)],
      sec(0),
      sec(600),
    );
    expect(r.map((m) => [m.discordId, m.cameraOnWholeTime])).toEqual([['a', true], ['b', false]]);
  });
});

describe('readAllPages: the camera report never runs on a partial event list', () => {
  const pager = (total: number, fail?: number, serverCap = Infinity) => {
    const calls: Array<[number, number]> = [];
    const fetch = async (from: number, to: number) => {
      calls.push([from, to]);
      if (fail !== undefined && from >= fail) return { data: null, error: { message: 'boom' } };
      const last = Math.min(to, total - 1, from + serverCap - 1);
      const rows = Array.from({ length: Math.max(0, last - from + 1) }, (_, i) => from + i);
      return { data: rows, error: null };
    };
    return { calls, fetch };
  };

  it('reads past 10,000 rows: 25,001 rows in pages of 1000 all come back, in order', async () => {
    const p = pager(25_001);
    const rows = await readAllPages(p.fetch, 1000);
    expect(rows.length).toBe(25_001);
    expect(rows[0]).toBe(0);
    expect(rows[25_000]).toBe(25_000);
    expect(p.calls.length).toBe(27);
  });

  it('an exact multiple of the page size stops on the empty page', async () => {
    const p = pager(2000);
    expect((await readAllPages(p.fetch, 1000)).length).toBe(2000);
    expect(p.calls).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });

  it('a server cap below the page size does not end the read early: 1,200 rows, 500 per response', async () => {
    const p = pager(1200, undefined, 500);
    const rows = await readAllPages(p.fetch, 1000);
    expect(rows).toEqual(Array.from({ length: 1200 }, (_, i) => i));
    expect(p.calls).toEqual([[0, 999], [500, 1499], [1000, 1999], [1200, 2199]]);
  });

  it('no rows: one call, empty list', async () => {
    const p = pager(0);
    expect(await readAllPages(p.fetch, 1000)).toEqual([]);
  });

  it('a failed later page throws instead of returning the rows read so far', async () => {
    const p = pager(5000, 3000);
    await expect(readAllPages(p.fetch, 1000)).rejects.toThrow(/rows 3000-3999: boom/);
  });
});
