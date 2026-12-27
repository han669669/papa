import { describe, expect, it } from "vitest";
import { newGame, press, release, step, type Game } from "./jump-game";

/** Repeatable random numbers. */
const seeded = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};
const copy = (game: Game): Game => ({ ...game, course: [...game.course], products: game.products.map((p) => ({ ...p })) });

/** Holds the press for `hold` seconds, until the dot lands. Returns the number of frames. */
function jump(game: Game, hold: number, width: number, fps = 60) {
  let frames = 0;
  let top = 0;
  press(game);
  do {
    if (frames / fps >= hold) release(game);
    step(game, 1 / fps, width);
    top = Math.max(top, game.y);
    frames++;
  } while (game.y > 0 && !game.over);
  release(game);
  return { frames, top };
}

/** Tries a wait, a tap and a hold from each moment on the ground, until one way leads to the finish. */
function win(first: Game, width: number): Game | undefined {
  const seen = new Set<number>();
  const open: [Game, number][] = [[first, 0]];
  for (let at = open.pop(); at; at = open.pop()) {
    if (seen.has(at[1])) continue;
    seen.add(at[1]);
    for (const hold of [0, 0.05, 0.4]) {
      const game = copy(at[0]);
      let frames = 1;
      if (hold) frames = jump(game, hold, width).frames;
      else step(game, 1 / 60, width);
      if (game.finish) return game;
      if (!game.over) open.push([game, at[1] + frames]);
    }
  }
}

const empty = () => ({ ...newGame(), course: [], gap: 99 });

describe("the loading page game", () => {
  it("can be won in every round, on the narrowest phone too", () => {
    for (const width of [288, 408]) for (const round of [0, 1, 2, 4, 9]) for (let seed = 1; seed <= 15; seed++) {
      expect(win(newGame(round, seeded(seed * 7919)), width), `width ${width}, round ${round}, seed ${seed}`).toBeDefined();
    }
  });

  it("has a first round that ends within the time that the database needs to wake", () => {
    for (let seed = 1; seed <= 15; seed++) {
      const time = win(newGame(0, seeded(seed * 7919)), 408)?.time;
      expect(time).toBeGreaterThan(7);
      expect(time).toBeLessThan(16);
    }
  });

  it("jumps higher when the press is held, the same on slow and fast screens", () => {
    for (const fps of [30, 60, 120]) {
      expect(jump(empty(), 0.05, 408, fps).top).toBeCloseTo(47, -0.5);
      expect(jump(empty(), 0.4, 408, fps).top).toBeCloseTo(89, -0.5);
    }
  });

  it("needs a held press for a bottle", () => {
    for (const [hold, over] of [[0.05, true], [0.4, false]] as const) {
      const game = { ...empty(), products: [{ kind: "bottle" as const, width: 18, height: 60, x: 125, passed: false }] };
      jump(game, hold, 408);
      expect(game.over).toBe(over);
    }
  });

  it("ends by itself when nobody plays, so the workspace can open", () => {
    const game = newGame(0, seeded(1));
    for (let i = 0; i < 600; i++) step(game, 1 / 60, 408);
    expect(game).toMatchObject({ over: true, score: 0 });
  });

  it("counts a press just before the dot lands", () => {
    const game = { ...empty(), y: 5, speedY: -200 };
    press(game);
    for (let i = 0; i < 5; i++) step(game, 1 / 60, 408);
    expect(game.speedY).toBeGreaterThan(0);
  });
});
