// R3 (ORD-1975): camera-on per member for a whole session window. Pure
// tracking and a report only. It does NOT feed Respect scoring or awards: the
// 2x camera bonus is a proposal the fractal must vote on first.
//
// Built on summarizePresence (voicePresence.ts). Events come from the existing
// discord_bot_events log (voice_* rows); nothing new is stored.

import {
  summarizePresence,
  type VoiceEventType,
} from './voicePresence.js';

export interface CameraEvent {
  discordId: string;
  type: VoiceEventType;
  channelId: string | null;
  /** ms timestamp */
  at: number;
}

export interface MemberCameraReport {
  discordId: string;
  presentSeconds: number;
  cameraOnSeconds: number;
  cameraOffSeconds: number;
  /** Camera was on for every second they were present in the window, and they
   * were present at all. */
  cameraOnWholeTime: boolean;
}

/** Report each member over [startMs, endMs]. Presence is clipped to the window
 * (a member who joined before start counts from start; still present at end
 * counts to end). Events must be time-ordered per member; this sorts them. */
export function cameraReport(
  events: CameraEvent[],
  startMs: number,
  endMs: number,
): MemberCameraReport[] {
  const byMember = new Map<string, CameraEvent[]>();
  for (const e of events) {
    const list = byMember.get(e.discordId) ?? [];
    list.push(e);
    byMember.set(e.discordId, list);
  }

  const out: MemberCameraReport[] = [];
  for (const [discordId, list] of byMember) {
    const sorted = [...list].sort((a, b) => a.at - b.at);
    // Only events up to the window end; summarizePresence closes any open
    // interval at endMs.
    const upTo = sorted.filter((e) => e.at <= endMs);
    const intervals = summarizePresence(discordId, upTo, endMs);

    let presentMs = 0;
    let cameraMs = 0;
    for (const iv of intervals) {
      const from = Math.max(iv.joinedAt, startMs);
      const to = Math.min(iv.leftAt ?? endMs, endMs);
      if (to <= from) continue;
      presentMs += to - from;
      // summarizePresence gives total camera ms for the whole interval. Clip
      // by replaying only when the interval is cut by the window start.
      cameraMs += iv.joinedAt >= startMs ? iv.cameraOnMs : clippedCameraMs(sorted, iv, startMs, to);
    }
    if (presentMs === 0) continue;
    out.push({
      discordId,
      presentSeconds: Math.round(presentMs / 1000),
      cameraOnSeconds: Math.round(cameraMs / 1000),
      cameraOffSeconds: Math.round((presentMs - cameraMs) / 1000),
      cameraOnWholeTime: cameraMs === presentMs,
    });
  }
  return out.sort((a, b) => a.discordId.localeCompare(b.discordId));
}

/** Camera ms inside [from, to] for one interval that began before the window. */
function clippedCameraMs(
  sorted: CameraEvent[],
  iv: { joinedAt: number },
  from: number,
  to: number,
): number {
  let on: number | null = null;
  let total = 0;
  for (const e of sorted) {
    if (e.at < iv.joinedAt || e.at > to) continue;
    if (e.type === 'camera_on' && on === null) on = Math.max(e.at, from);
    if (e.type === 'camera_off' && on !== null) {
      total += Math.max(0, Math.max(e.at, from) - on);
      on = null;
    }
  }
  if (on !== null) total += Math.max(0, to - on);
  return total;
}

/** One page of rows from an ordered query: rows from..to inclusive, or an error. */
export type PageFetcher<T> = (from: number, to: number) => Promise<{ data: T[] | null; error: { message: string } | null }>;

/**
 * Read every row of an ordered query, page by page, until a page comes back
 * empty. The next page starts after the rows actually returned, so a server
 * that caps a response below pageSize cannot end the read early. A failed
 * page throws: the report never runs on a partial event list.
 */
export async function readAllPages<T>(fetchPage: PageFetcher<T>, pageSize = 1000): Promise<T[]> {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError(`pageSize must be a positive integer, got ${pageSize}`);
  const rows: T[] = [];
  for (let from = 0; ; ) {
    const { data, error } = await fetchPage(from, from + pageSize - 1);
    if (error) throw new Error(`event read failed at rows ${from}-${from + pageSize - 1}: ${error.message}`);
    const page = data ?? [];
    if (page.length === 0) return rows;
    rows.push(...page);
    from += page.length;
  }
}
