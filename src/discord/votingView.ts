// Vote buttons for one elimination round. Adapter layer: this file may import
// discord.js, and nothing under src/game or src/commands may.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { Participant } from '../game/session.js';

export const VOTE_BUTTON_PREFIX = 'fractal_vote';

/** The exact round a button belongs to. A click can arrive after its level was
 * decided, or from a game that has ended, and must not count for another. */
export interface VoteRound {
  threadId: string;
  sessionId: string;
  level: number;
}

/** fractal_vote:<threadId>:<sessionId>:<level>:<candidateDiscordId>. Discord
 * caps customId at 100 characters. The longest this gets is 93: two 20-digit
 * snowflakes, a 36-character session uuid, a one-digit level, the prefix and
 * four colons. */
export function voteButtonId(round: VoteRound, candidateDiscordId: string): string {
  return [VOTE_BUTTON_PREFIX, round.threadId, round.sessionId, round.level, candidateDiscordId].join(
    ':',
  );
}

export function isVoteButton(customId: string): boolean {
  return customId.startsWith(`${VOTE_BUTTON_PREFIX}:`);
}

/** Null for anything that is not a complete vote id, including the older
 * three-part ids that name no session or level. */
export function parseVoteButtonId(
  customId: string,
): (VoteRound & { candidateDiscordId: string }) | null {
  const [prefix, threadId, sessionId, level, candidateDiscordId, ...extra] = customId.split(':');
  if (prefix !== VOTE_BUTTON_PREFIX || extra.length > 0) return null;
  if (!threadId || !sessionId || !candidateDiscordId || !/^\d$/.test(level ?? '')) return null;
  return { threadId, sessionId, level: Number(level), candidateDiscordId };
}

/** Discord allows at most 5 buttons per row and 5 rows. A group is capped at 6
 * candidates including async entrants (MAX_GROUP_MEMBERS), so two rows always
 * suffice.
 *
 * Async entrants are marked twice over - a suffix and a different style -
 * because a voter picking between names has no other way to know that one of
 * them is not in the room. Spec 2026-09-02 section 7. */
export function buildVotingRows(
  round: VoteRound,
  candidates: Participant[],
  asyncEntrantIds: readonly string[] = [],
): ActionRowBuilder<ButtonBuilder>[] {
  const isAsync = new Set(asyncEntrantIds);
  const SUFFIX = ' (async)';
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];

  for (let i = 0; i < candidates.length; i += 5) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const c of candidates.slice(i, i + 5)) {
      const async = isAsync.has(c.discordId);
      // Trim the name, not the marker: an 80-character name must not push
      // "(async)" off the end of the label.
      const label = async
        ? c.displayName.slice(0, 80 - SUFFIX.length) + SUFFIX
        : c.displayName.slice(0, 80);
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(voteButtonId(round, c.discordId))
          .setLabel(label)
          .setStyle(async ? ButtonStyle.Secondary : ButtonStyle.Primary),
      );
    }
    rows.push(row);
  }
  return rows;
}
