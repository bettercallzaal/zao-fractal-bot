/** R3 test-run report: per-member camera-on for a session window. Read-only.
 * Run: npx tsx scripts/camera-report.ts <startIso> <endIso> [channelId]
 * Reads discord_bot_events (voice_* rows). Writes nothing, scores nothing. */

import { cameraReport, readAllPages, type CameraEvent } from '../src/lib/cameraReport.js';
import { getSupabaseClient } from '../src/lib/supabaseClient.js';
import type { VoiceEventType } from '../src/lib/voicePresence.js';

const [startIso, endIso, channelId] = process.argv.slice(2);
if (!startIso || !endIso) {
  console.error('usage: camera-report.ts <startIso> <endIso> [channelId]');
  process.exit(2);
}
const startMs = Date.parse(startIso);
const endMs = Date.parse(endIso);
if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
  console.error('bad window: need valid ISO times with end after start');
  process.exit(2);
}

// Fetch from the beginning of time up to the end: a member who joined before
// the window is still present at its start, so earlier events are needed.
// Read in pages so no event is dropped: one Supabase response is capped, so a
// single .limit() read could silently miss later events. Ordered by created_at
// then id so pages never overlap or skip rows that share a timestamp. Run it
// after the session: rows inserted inside the window during the read could shift pages.
const data = await readAllPages(async (from, to) => {
  let q = getSupabaseClient()
    .from('discord_bot_events')
    .select('id, event_type, discord_id, channel_id, created_at')
    .like('event_type', 'voice_%')
    .lte('created_at', endIso)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .range(from, to);
  if (channelId) q = q.eq('channel_id', channelId);
  const { data, error } = await q;
  return { data, error };
});

const events: CameraEvent[] = data.map((r) => ({
  discordId: r.discord_id as string,
  type: String(r.event_type).replace(/^voice_/, '') as VoiceEventType,
  channelId: r.channel_id as string | null,
  at: Date.parse(r.created_at as string),
}));

console.log('discord_id\tpresent_s\tcamera_on_s\tcamera_off_s\twhole_session');
for (const m of cameraReport(events, startMs, endMs)) {
  console.log(
    `${m.discordId}\t${m.presentSeconds}\t${m.cameraOnSeconds}\t${m.cameraOffSeconds}\t${m.cameraOnWholeTime ? 'yes' : 'no'}`,
  );
}
