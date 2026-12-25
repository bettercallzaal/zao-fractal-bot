# ZAO Fractal Bot (fresh rebuild)

Discord bot for running the weekly ZAO Fractal Respect Game. Ground-up rebuild
of [fractalbotapril2026](https://github.com/bettercallzaal/fractalbotapril2026),
built on the stack decisions in ZAOOS research
[doc 982](https://github.com/bettercallzaal/ZAOOS/tree/main/research/governance/982-fresh-fractal-bot-rebuild-stack),
which in turn is grounded in [doc 981](https://github.com/bettercallzaal/ZAOOS/tree/main/research/governance/981-fractal-bot-synthesis)
(the full synthesis of the old bot + the whitepaper + verified on-chain state).

**New to this project, or an agent picking it up cold?** Read `docs/history/README.md` first -
it points to a sourced timeline of ZAO Fractal's own history, the broader fractal-governance
movement it inherits from, and a structured JSON version of the same, plus a note on which other
fractal-related docs across the estate to trust and which to treat as stale.

## Stack

- **discord.js** (TypeScript) - not discord.py. Shares a language with the ZAOOS
  web app and the ZOE agent, so Respect-scoring logic can be a single shared
  implementation instead of two independently-maintained ones (the exact gap
  flagged in doc 981).
- **viem** for all Optimism reads/writes - no raw JSON-RPC calls.
- **`@ordao/orclient`** for OREC/Respect contract integration.
- **Supabase** for persistence - same tables ZAOOS already uses
  (`fractal_sessions`, `fractal_scores`, `respect_members`). No local JSON
  files.
- **Vitest** - tests from commit 1, not bolted on later.

## What's carried forward from fractalbotapril2026

- Elimination-voting mechanic (level 6 -> 1, majority threshold) -
  `src/lib/voteThreshold.ts`.
- Fibonacci Respect point table `[110, 68, 42, 26, 16, 10]` - `src/config.ts`.
- The Respect-weight formula, ported to match the ZAOOS app's
  `computeRespectWeight()` exactly - `src/lib/respectWeight.ts`.

## What's deliberately different

- No JSON-file persistence layer.
- One Respect-weight implementation shared in spirit with ZAOOS (see
  `src/lib/respectWeight.ts`'s doc comment) instead of two independent ones.
- Test coverage required for new logic, starting with vote math and the
  Respect formula (`src/lib/*.test.ts`).
- Multi-signer OREC submission is a design requirement, not an afterthought -
  the current bot's 94%-single-relayer bottleneck (doc 975/977) should not be
  reproduced here.

## Getting started

```bash
npm install
cp .env.example .env   # fill in DISCORD_TOKEN at minimum
npm test                # run the test suite
npm run dev             # start the bot (requires DISCORD_TOKEN)
```

## Fixing a running fractal

`/fractal`, inside the thread, for that game's host or a server admin. Everyone else is refused.
Every change is posted in the thread with the name of the person who made it.

- `status`: who has voted, who has not, and the levels so far (only you see it).
- `pause` and `resume`: no votes count while paused.
- `reset_votes`: clears the votes for the current level.
- `add`: someone who came late, ranked or intro-only.
- `remove`: someone who left. Their vote stops counting and the votes needed are worked out again.
  A level they already won stays theirs.
- `host`: hands the game to someone else in the group.
- `end`: closes the game so `/start` can run there again. No Respect is saved, unless every level
  was already decided and only the saving had stopped partway. Then it finishes the save.

If everyone has voted and the level does not move, run `pause` then `resume`. That counts the votes
again. No command sets a result by hand, but adding or removing people changes who votes and how many
votes are needed, so a host can affect a result. That is why each change is announced.

## Subsystems and Architecture Status (Updated 2026-11-01)

Following Zaal's binding architectural ruling on 2026-09-01, the bot is structured into two distinct subsystems:

### Subsystem 1: Respect Game Core (BUILT, NOT YET LIVE)
- **Status:** Built and tested in this repo, not yet running the weekly game. The bot answering commands in the ZAO Discord is still v1, `fractalbotapril2026`. Where the cutover stands: [docs/deploy/v2-safe-deploy-plan.md](docs/deploy/v2-safe-deploy-plan.md).
- **Components:**
  - Breakout circle seating and Fibonacci award split (`src/game/session.ts`, `seating.ts`, `split.ts`).
  - Automated roster capture and member resolution across Discord, wallet, and Farcaster (`src/game/rosterCapture.ts`).
  - Voice channel presence tracking and automatic camera detection (+10 points).
  - Embedded fractal and ecosystem knowledge lookup (`src/lib/fractalKnowledge.ts`).
  - Local loopback HTTP API (`127.0.0.1:8080`) and Supabase persistence.
  - Comprehensive unit test coverage across all pure game mechanics.

### Subsystem 2: Hats Protocol, Teams, and Governance (DEFERRED ROADMAP)
- **Status:** Formally deferred in roadmap.
- **Scope:**
  - Hats Protocol Tree 226 on Optimism role verification and sync.
  - Team assignments, working groups, and project boards.
  - On-chain OREC proposal submission and multi-signer relayer flows.
- **Context:** The Python bot v1 (`fractalbotapril2026`), still live until the v2 cutover, couples these features into monolithic cogs, triggering rate-limit bans and notification loops. Per Zaal's ruling ("v1 stays down. v2 takes the game. Its hats, proposals, and events cogs return later as v2 subsystems"), Subsystem 2 will be reintroduced as cleanly isolated modules only after Subsystem 1 settles in live weekly ceremonies. That ruling is the end state; v1 still runs until the cutover.
