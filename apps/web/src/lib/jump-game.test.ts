import { describe, expect, it } from "vitest";
import { GAME, newGame, press, step } from "./jump-game";

/** Repeatable random numbers. */
const seeded = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

const play = (width: number, fps: number, seed: number, seconds: number, jumps = true) => {
  const game = newGame();
  const random = seeded(seed);
  for (let i = 0; i < seconds * fps && !game.over; i++) {
    const next = game.products.find((p) => p.x + p.width > GAME.dotX);
    if (jumps && next && game.y === 0 && next.x - GAME.dotX < 45) press(game);
    step(game, 1 / fps, width, random);
  }
  return game;
};

describe("the loading page game", () => {
  it("can always be won: a player who jumps in time never meets an impossible gap", () => {
    for (const width of [288, 440]) for (const fps of [60, 120]) for (let seed = 1; seed <= 20; seed++) {
      const game = play(width, fps, seed, 90);
      expect(game.over, `width ${width}, fps ${fps}, seed ${seed}, score ${game.score}`).toBe(false);
      expect(game.score).toBeGreaterThan(40);
    }
  });

  it("ends by itself when nobody plays, so the workspace can open", () => {
    const game = play(440, 60, 1, 10, false);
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
