/**
 * The rules of the small game on the loading page: the Papa. dot jumps over products. No drawing here.
 * The database needs 12 to 31 seconds to wake. A round takes about 12, so there is time to finish one.
 */
export const GAME = { height: 180, ground: 150, dotX: 44, dotRadius: 9, goal: 8 };
/** The finish, in seconds: the dot leaps to the end of the word Papa and becomes its full stop. */
export const FINISH = 1.1;
const GRAVITY = 2000;
const JUMP = 620;
const AIR_TIME = (2 * JUMP) / GRAVITY;
/** A press just before the dot lands still counts. */
const EARLY_PRESS = 0.12;
/** The dot may touch the outer pixels of a product. A near miss is a miss. */
const FORGIVEN = 3;

export const PRODUCTS = [
  { kind: "can", width: 20, height: 28 },
  { kind: "bottle", width: 16, height: 40 },
  { kind: "box", width: 26, height: 32 },
] as const;
type Product = (typeof PRODUCTS)[number] & { x: number; passed: boolean };

export interface Game {
  /** Height of the dot above the ground. */
  y: number;
  speedY: number;
  time: number;
  press: number;
  gap: number;
  products: Product[];
  made: number;
  score: number;
  over: boolean;
  /** Counts from 0. Each round starts faster. */
  round: number;
  /** Seconds since the last product was passed and the dot landed. */
  finish: number;
}

export const newGame = (round = 0): Game => ({
  y: 0, speedY: 0, time: 0, press: 0, gap: 0, products: [], made: 0, score: 0, over: false, round, finish: 0,
});

const speedOf = (game: Game) => Math.min(440, 240 + 50 * game.round + 8 * game.time);

export function press(game: Game) {
  game.press = EARLY_PRESS;
}

/** Moves the game on by `seconds`. `width` is the width of the field. */
export function step(game: Game, seconds: number, width: number, random: () => number = Math.random) {
  if (game.over) return;
  // After a hidden tab the first frame is very long. Do not jump through a product.
  const dt = Math.min(seconds, 1 / 30);
  if (game.finish > 0 || (game.score === GAME.goal && game.y === 0 && !game.products.length)) {
    game.finish += dt;
    return;
  }
  const speed = speedOf(game);
  game.time += dt;
  if (game.press > 0 && game.y === 0) {
    game.speedY = JUMP;
    game.press = 0;
  }
  game.press = Math.max(0, game.press - dt);
  if (game.y > 0 || game.speedY > 0) {
    game.speedY -= GRAVITY * dt;
    game.y = Math.max(0, game.y + game.speedY * dt);
    if (game.y === 0) game.speedY = 0;
  }
  game.gap -= speed * dt;
  if (game.gap <= 0 && game.made < GAME.goal) {
    game.made += 1;
    const product = PRODUCTS[Math.floor(random() * PRODUCTS.length)] ?? PRODUCTS[0];
    game.products.push({ ...product, x: width, passed: false });
    // Always room to land and jump again.
    game.gap = product.width + speed * (AIR_TIME + 0.3 + random() * 0.8);
  }
  const { dotX, dotRadius } = GAME;
  for (const p of game.products) {
    p.x -= speed * dt;
    const dx = Math.max(p.x + FORGIVEN - dotX, dotX - (p.x + p.width - FORGIVEN), 0);
    const dy = Math.max(game.y + dotRadius - (p.height - FORGIVEN), 0);
    if (dx * dx + dy * dy < dotRadius * dotRadius) game.over = true;
    if (!p.passed && p.x + p.width < dotX - dotRadius) {
      p.passed = true;
      game.score += 1;
    }
  }
  game.products = game.products.filter((p) => p.x + p.width > 0);
}
