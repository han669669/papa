/**
 * The rules of the small game on the loading page: the Papa. dot jumps over products. No drawing here.
 * The database needs 12 to 31 seconds to wake. A round takes about 12, so there is time to finish the first one.
 * Round 1 is easy. From round 2 the products differ in height and stand closer, so the length of each jump matters.
 */
export const GAME = { height: 180, ground: 150, dotX: 44, dotRadius: 9 };
/** The game ends after this many rounds. */
export const ROUNDS = 10;
/** The finish, in seconds: the dot leaps to the end of the word Papa and becomes its full stop. */
export const FINISH = 1.1;
const GRAVITY = 2000;
const JUMP = 440;
/** A tap of up to HOP seconds is a low hop. The dot keeps rising while the press is held, up to HOLD. */
const HOP = 0.1;
const HOLD = 0.28;
/** Seconds in the air for the lowest and the highest jump. */
const LOW_JUMP = 0.44;
const HIGH_JUMP = 0.7;
/** Steps of this length keep the jumps the same on slow and fast screens. */
const TICK = 1 / 120;
/** A press just before the dot lands still counts. */
const EARLY_PRESS = 0.12;
/** The dot may touch the outer pixels of a product. A near miss is a miss. */
const FORGIVEN = 3;

const PRODUCTS = {
  can: { kind: "can", width: 20, height: 21, grows: 18 },
  box: { kind: "box", width: 26, height: 18, grows: 19 },
  /** Too tall for a hop. */
  bottle: { kind: "bottle", width: 18, height: 60, grows: 16 },
} as const;
type Product = { kind: keyof typeof PRODUCTS; width: number; height: number };

export interface Game {
  /** Height of the dot above the ground. */
  y: number;
  speedY: number;
  time: number;
  /** Seconds that an early press still counts. */
  press: number;
  held: boolean;
  /** Seconds since the dot left the ground, while the press is held. */
  rise: number | null;
  /** The products to come, with the seconds to the one after. */
  course: { product: Product; gap: number }[];
  gap: number;
  products: (Product & { x: number; passed: boolean })[];
  score: number;
  over: boolean;
  /** Counts from 0. */
  round: number;
  /** The number of products in this round. */
  goal: number;
  /** Seconds since the last product was passed and the dot landed. */
  finish: number;
}

/** From 0 in round 1 towards 1. It never gets there, so each round is harder and can still be won. */
const hardness = (round: number) => 1 - 0.42 ** round;

export function newGame(round = 0, random: () => number = Math.random): Game {
  const hard = hardness(round);
  const goal = 8 + 4 * round;
  const course = Array.from({ length: goal }, () => {
    const { kind, width, height, grows } = PRODUCTS[round && random() < 0.45 ? "bottle" : random() < 0.5 ? "can" : "box"];
    const jump = round && kind !== "bottle" ? LOW_JUMP : HIGH_JUMP;
    // Room to land and jump again.
    const room = round ? 0.16 - 0.12 * hard + random() * (0.3 - 0.2 * hard) : 0.4 + random() * 0.7;
    return { product: { kind, width, height: height + grows * hard }, gap: jump + room };
  });
  return { y: 0, speedY: 0, time: 0, press: 0, held: false, rise: null, course, gap: 0, products: [], score: 0, over: false, round, goal, finish: 0 };
}

const speedOf = (game: Game) => 240 + 170 * hardness(game.round) + (game.round ? 0 : 5 * game.time);

export function press(game: Game) {
  game.press = EARLY_PRESS;
  game.held = true;
}

export function release(game: Game) {
  game.held = false;
  game.rise = null;
}

/** Moves the game on by `seconds`. `width` is the width of the field. */
export function step(game: Game, seconds: number, width: number) {
  // After a hidden tab the first frame is very long. Do not jump through a product.
  const ticks = Math.max(1, Math.round(Math.min(seconds, 1 / 30) / TICK));
  for (let i = 0; i < ticks && !game.over; i++) tick(game, Math.min(seconds, 1 / 30) / ticks, width);
}

function tick(game: Game, dt: number, width: number) {
  if (game.finish > 0 || (game.score === game.goal && game.y === 0 && !game.products.length)) {
    game.finish += dt;
    return;
  }
  const speed = speedOf(game);
  game.time += dt;
  if (game.press > 0 && game.y === 0) {
    game.speedY = JUMP;
    game.press = 0;
    game.rise = game.held ? 0 : null;
  }
  game.press = Math.max(0, game.press - dt);
  if (game.y > 0 || game.speedY > 0) {
    if (game.rise !== null) game.rise += dt;
    const lifted = game.rise !== null && game.rise > HOP && game.rise <= HOLD;
    if (!lifted) game.speedY -= GRAVITY * dt;
    game.y = Math.max(0, game.y + game.speedY * dt);
    if (game.y === 0) game.speedY = 0;
  }
  game.gap -= dt;
  const next = game.gap <= 0 && game.course.shift();
  if (next) {
    game.products.push({ ...next.product, x: width, passed: false });
    game.gap = next.gap;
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
