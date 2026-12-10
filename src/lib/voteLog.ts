// half_first test run (ORD-1975): append the ordered vote log of a locked rank
// to state/logs/. No DB migration - a JSONL file per session on the bot host,
// plus one console line. Best-effort: a log write failure must never block or
// reject a vote, so it is caught and reported, not thrown.

import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { VoteLogEntry } from '../game/session.js';

export const VOTE_LOG_DIR = join('state', 'logs');

export async function writeVoteLog(
  params: {
    sessionId: string;
    level: number;
    winnerDiscordId: string;
    entries: VoteLogEntry[];
  },
  dir: string = VOTE_LOG_DIR,
): Promise<void> {
  const line = JSON.stringify({
    sessionId: params.sessionId,
    level: params.level,
    lockedFor: params.winnerDiscordId,
    votes: params.entries,
  });
  console.log(`voteLog: ${line}`);
  try {
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, `vote-log-${params.sessionId}.jsonl`), `${line}\n`);
  } catch (err) {
    console.error('voteLog: file write failed (vote unaffected)', err);
  }
}
