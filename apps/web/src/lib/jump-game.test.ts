import { describe, expect, it } from "vitest";
import { GAME, newGame, press, step } from "./jump-game";

/** Repeatable random numbers. */
const seeded = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

const play = (width: number, fps: number, seed: number, { round = 0, jumps = true } = {}) => {
  const game = newGame(round);
  const random = seeded(seed);
  for (let i = 0; i < 60 * fps && !game.over && !game.finish; i++) {
    const next = game.products.find((p) => p.x + p.width > GAME.dotX);
    if (jumps && next && game.y === 0 && next.x - GAME.dotX < 45) press(game);
    step(game, 1 / fps, width, random);
  }
  return game;
};

describe("the loading page game", () => {
  it("can be won in every round, in the time that the database needs to wake", () => {
    for (const width of [288, 440]) for (const fps of [60, 120]) for (const round of [0, 1, 9]) for (let seed = 1; seed <= 40; seed++) {
      const game = play(width, fps, seed, { round });
      expect(game, `width ${width}, fps ${fps}, round ${round}, seed ${seed}`).toMatchObject({ over: false, score: GAME.goal });
      expect(game.finish).toBeGreaterThan(0);
      expect(game.time).toBeGreaterThan(7);
      expect(game.time).toBeLessThan(16);
    }
  });

  it("ends by itself when nobody plays, so the workspace can open", () => {
    const game = play(440, 60, 1, { jumps: false });
    expect(game.over).toBe(true);
    expect(game.score).toBe(0);
  });

  it("counts a press just before the dot lands", () => {
    const game = newGame();
    game.gap = 9999;
    game.y = 5;
    game.speedY = -200;
    press(game);
    for (let i = 0; i < 5; i++) step(game, 1 / 60, 440);
    expect(game.speedY).toBeGreaterThan(0);
  });
});
