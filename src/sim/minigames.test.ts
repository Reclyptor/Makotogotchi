import { describe, expect, it } from "vitest";
import { MINIGAMES } from "./minigames";
import { BATH_HYGIENE_BASE } from "./tuning";

describe("minigame secondary effects", () => {
  it("only Bubble Bath Pop restores a second need", () => {
    const withBonus = Object.values(MINIGAMES).filter((game) => game.bonus);
    expect(withBonus.map((game) => game.id)).toEqual(["bubblepop"]);
    expect(MINIGAMES.bubblepop.bonus).toEqual({ need: "hygiene", base: BATH_HYGIENE_BASE });
  });
});

// Scores are uncapped (SPEC §13.3): the curves have to stay well-behaved at
// any score a run can report, not just the ones an old ceiling allowed.
describe("minigame reward curves", () => {
  const scores = [0, 1, 5, 12, 25, 60, 200, 5_000, 1_000_000];

  it("keeps performance inside the 50–150 economy band at any score", () => {
    for (const game of Object.values(MINIGAMES)) {
      for (const score of scores) {
        const performance = game.performance(score);
        expect(performance).toBeGreaterThanOrEqual(50);
        expect(performance).toBeLessThanOrEqual(150);
      }
      // A strong run reaches the joy ceiling — that is the fun contract — and
      // a better one stays there.
      expect(game.performance(25)).toBe(150);
      expect(game.performance(1_000_000)).toBe(150);
    }
  });

  it("pays whole coins that keep rising with the score", () => {
    for (const game of Object.values(MINIGAMES)) {
      let previous = -1;
      for (const score of scores) {
        const coins = game.coins(score);
        expect(Number.isInteger(coins)).toBe(true);
        expect(coins).toBeGreaterThanOrEqual(previous);
        previous = coins;
      }
      expect(game.coins(5_000)).toBeGreaterThan(game.coins(200));
    }
  });
});
