import { describe, expect, it } from 'vitest';
import { cameraReport, type CameraEvent } from './cameraReport.js';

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
