// The minigame roster (SPEC §13.3). Pure data + arithmetic, shared by the
// server (reward curves) and the client (titles, rotation). Each game reports a
// raw integer score, which the server takes as given — scores are uncapped —
// and the curves translate it into the PLAY performance multiplier and the
// coin payout.

import { BATH_HYGIENE_BASE, type NeedKey } from "./tuning";

// Permanent storage keys, not names: event logs, wishes, quirks and records
// store them, so they never change, and neither does their order (a
// generation's favourite game is drawn by index). Four of them predate a
// rename (SPEC §13.3); the title on each roster entry is what players see.
export const MINIGAME_IDS = [
  "dustdash",
  "snackcatch",
  "bubblepop",
  "simon",
  "wheelsprint", // Wheel Rhythm
  "shuffle",
  "natsumi",
  "coffeerun", // Sneaky Brew
  "sausageparty", // Tea Party
  "sausaged", // Natsumi Says
] as const;
export type MinigameId = (typeof MINIGAME_IDS)[number];

/** Every run opens with a countdown before the game's clock starts (SPEC
 *  §13.3.1) — long enough to read a board you were handed at random. It lives
 *  here because both ends need the same number: the client paints it, and the
 *  server's game session has to outlive it before the first heartbeat. */
export const MINIGAME_COUNTDOWN_MS = 3_000;

export type MinigameDef = {
  id: MinigameId;
  title: string;
  emoji: string;
  /** score → PLAY performance percentage (50 = half joy, 150 = ceiling). The
   *  clamp bounds Makoto's joy, not the score. */
  performance: (score: number) => number;
  /** score → coins credited, with no ceiling. */
  coins: (score: number) => number;
  /** A second need the run restores beside PLAY's joy (SPEC §13.3). Scaled by
   *  the run's performance and shaped by the same curve and caretaker budget
   *  as any care, but it is not that need's action: no cooldown is set. */
  bonus?: { need: NeedKey; base: number };
};

/** Sneaky Brew's rules (SPEC §13.3.3), played by `sneakyBrewRules.ts`. */
export const SNEAKY_BREW = {
  runMs: 30_000,
  msPerCup: 700,
  maxPot: 5,
} as const;

const clampPerformance = (value: number): number => Math.max(50, Math.min(150, Math.round(value)));

export const MINIGAMES: Record<MinigameId, MinigameDef> = {
  dustdash: {
    id: "dustdash",
    title: "Dust Dash",
    emoji: "🏃",
    performance: (score) => clampPerformance(50 + score * 4),
    coins: (score) => score,
  },
  snackcatch: {
    id: "snackcatch",
    title: "Snack Catch",
    emoji: "🍙",
    performance: (score) => clampPerformance(50 + score * 5),
    coins: (score) => Math.round(score * 0.75),
  },
  bubblepop: {
    id: "bubblepop",
    title: "Bubble Bath Pop",
    emoji: "🫧",
    performance: (score) => clampPerformance(50 + score * 4),
    coins: (score) => Math.round(score * 0.5),
    bonus: { need: "hygiene", base: BATH_HYGIENE_BASE },
  },
  simon: {
    id: "simon",
    title: "Simon Squeaks",
    emoji: "🎵",
    performance: (score) => clampPerformance(50 + score * 13),
    coins: (score) => score * 2,
  },
  wheelsprint: {
    id: "wheelsprint",
    title: "Wheel Rhythm",
    emoji: "🎡",
    performance: (score) => clampPerformance(50 + score * 4),
    coins: (score) => Math.round(score * 0.6),
  },
  shuffle: {
    id: "shuffle",
    title: "Makoto Shuffle",
    emoji: "🥣",
    performance: (score) => clampPerformance(50 + score * 9),
    coins: (score) => score * 2,
  },
  natsumi: {
    id: "natsumi",
    title: "Natsumi's Watch",
    emoji: "👀",
    performance: (score) => clampPerformance(50 + score * 10),
    coins: (score) => score * 3,
  },
  coffeerun: {
    id: "coffeerun",
    title: "Sneaky Brew",
    emoji: "☕",
    performance: (score) => clampPerformance(50 + score * 5),
    coins: (score) => score,
  },
  sausageparty: {
    id: "sausageparty",
    title: "Tea Party",
    emoji: "🫖",
    performance: (score) => clampPerformance(50 + score * 4),
    coins: (score) => Math.round(score * 0.6),
  },
  sausaged: {
    id: "sausaged",
    title: "Natsumi Says",
    emoji: "🗣️",
    performance: (score) => clampPerformance(50 + score * 4),
    coins: (score) => Math.round(score * 1.5),
  },
};

export const isMinigameId = (value: unknown): value is MinigameId =>
  typeof value === "string" && (MINIGAME_IDS as readonly string[]).includes(value);

/** A game's secondary effect, or none. Stored events are cast rather than
 *  parsed, so an id the roster no longer knows (a renamed or retired game)
 *  must read as "no bonus" instead of throwing in the fold. */
export const minigameBonus = (id: string | undefined): MinigameDef["bonus"] =>
  isMinigameId(id) ? MINIGAMES[id].bonus : undefined;
