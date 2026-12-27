import { useEffect, useRef, useState } from "react";
import { LETTERS } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { PlainScreen, useWaited } from "@/components/WaitScreen";
import { FINISH, GAME, ROUNDS, newGame, press, release, step, type Game } from "@/lib/jump-game";

const INK = "#191B19";
const PAPER = "#FBFAF7";
const DOT = "#1F7A7E";
/** The logotype at the size where its full stop is the dot of the game. It is 336 wide, its full stop is at 323. */
const LOGO = GAME.dotRadius / 13;

function draw(canvas: HTMLCanvasElement, game: Game) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const scale = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  // Setting a size clears the picture, so only when it is wrong. A new canvas is 300 by 150: check both sides.
  const wide = Math.round(width * scale);
  const high = Math.round(GAME.height * scale);
  if (canvas.width !== wide) canvas.width = wide;
  if (canvas.height !== high) canvas.height = high;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, GAME.height);
  ctx.fillStyle = INK;
  ctx.globalAlpha = 0.25;
  ctx.fillRect(0, GAME.ground, width, 1.5);
  ctx.globalAlpha = 1;
  const block = (x: number, y: number, w: number, h: number, r: number) => {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  };
  for (const { kind, x, width: w, height: h } of game.products) {
    const top = GAME.ground - h;
    ctx.fillStyle = INK;
    if (kind === "bottle") {
      block(x + 5, top, w - 10, 14, 2);
      block(x, top + 11, w, h - 11, 5);
    } else block(x, top, w, h, kind === "can" ? 5 : 2);
    // The label.
    ctx.fillStyle = PAPER;
    if (kind === "box") block(x + 5, top + 8, w - 10, 9, 1);
    else block(x + 3, top + h * 0.5, w - 6, h * 0.25, 1);
  }
  const r = GAME.dotRadius;
  let x = GAME.dotX;
  let y = game.y;
  let flat = game.over ? 0.4 : 0;
  if (game.finish) {
    const left = width / 2 - 168 * LOGO;
    const leap = Math.min(1, game.finish / (FINISH * 0.75));
    const rise = Math.min(1, game.finish / (FINISH * 0.5));
    ctx.save();
    ctx.globalAlpha = rise;
    ctx.fillStyle = INK;
    ctx.translate(left, GAME.ground - 100 * LOGO + (1 - rise) ** 2 * 30);
    ctx.scale(LOGO, LOGO);
    ctx.fill(new Path2D(LETTERS));
    ctx.restore();
    x += (left + 323 * LOGO - x) * leap;
    y = 4 * 105 * leap * (1 - leap);
    // The dot gives a little when it lands.
    if (leap === 1) flat = 0.4 * Math.max(0, 1 - (game.finish / FINISH - 0.75) / 0.25);
  }
  ctx.fillStyle = DOT;
  ctx.beginPath();
  ctx.ellipse(x, GAME.ground - y - r * (1 - flat), r * (1 + flat * 0.75), r * (1 - flat), 0, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * The page while the workspace loads. The database can need 30 seconds to wake, so a slow start offers a small game.
 * It stays behind a link: people who came to work must not meet it, or start it with a stray press.
 * A round in play is not cut off. After round 1 the workspace opens by itself. From round 2 people can keep trying,
 * and open it with the button. The game ends after the last round.
 */
export function LoadingWorkspace({ ready, onPlaying }: { ready: boolean; onPlaying: (playing: boolean) => void }) {
  const slow = useWaited(3000);
  const [open, setOpen] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const game = useRef(newGame());
  const [phase, setPhase] = useState<"start" | "playing" | "over" | "won">("start");
  const [score, setScore] = useState(0);
  const touch = window.matchMedia("(pointer: coarse)").matches;

  const rested = useRef(false);
  const key = touch ? "Tap" : "Press Space";
  const { round, goal } = game.current;
  const final = round === ROUNDS - 1;
  const count = `${final ? "Final round: " : round ? `Round ${round + 1}: ` : ""}${score} of ${goal}`;
  // The workspace opens by itself after round 1 only.
  const last = ready && !round;
  const hint = {
    start: `${key} to play. Hold to jump higher.`,
    playing: count,
    over: last ? `${count}.` : `${count}. ${key} to try again.`,
    won: last ? "You made it." : final ? `You won all ${ROUNDS} rounds.` : `You made it. ${key} for round ${round + 2}.`,
  }[phase];

  // The key or pointer that started the newest press. Only its own end lets go.
  const held = useRef<string | number | null>(null);
  const jump = (by: string | number | null) => {
    held.current = by;
    if (phase === "playing") return press(game.current);
    if (last || (final && phase === "won") || (phase !== "start" && !rested.current)) return;
    game.current = newGame(round + (phase === "won" ? 1 : 0));
    setScore(0);
    setPhase("playing");
    onPlaying(true);
  };
  // A short rest after a round: the last press must not start a new game, or land on the workspace.
  useEffect(() => {
    if (phase !== "over" && phase !== "won") return;
    rested.current = false;
    const rest = window.setTimeout(() => (rested.current = true), 500);
    const end = window.setTimeout(() => game.current.round === 0 && onPlaying(false), 1200);
    return () => {
      window.clearTimeout(rest);
      window.clearTimeout(end);
    };
  }, [phase, onPlaying]);

  useEffect(() => {
    if (!open || !canvas.current) return;
    const field = canvas.current;
    if (phase !== "playing") {
      const redraw = () => draw(field, game.current);
      redraw();
      window.addEventListener("resize", redraw);
      return () => window.removeEventListener("resize", redraw);
    }
    let last = performance.now();
    let frame = requestAnimationFrame(function next(now) {
      step(game.current, Math.max(0, now - last) / 1000, field.clientWidth);
      last = now;
      draw(field, game.current);
      setScore(game.current.score);
      if (game.current.over) setPhase("over");
      else if (game.current.finish >= FINISH) setPhase("won");
      else frame = requestAnimationFrame(next);
    });
    return () => cancelAnimationFrame(frame);
  }, [open, phase]);

  // The link is gone, so the keyboard moves to the game.
  useEffect(() => {
    if (open) canvas.current?.parentElement?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (![" ", "ArrowUp", "Enter"].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target instanceof HTMLButtonElement || (e.key === "Enter" && e.target === document.body)) return;
      e.preventDefault();
      if (!e.repeat) jump(e.code);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  // The press can end anywhere, also outside the field.
  useEffect(() => {
    const ends = ["pointerup", "pointercancel", "keyup", "blur"];
    const onEnd = (e: Event) => {
      const by = e instanceof KeyboardEvent ? e.code : e instanceof PointerEvent ? e.pointerId : held.current;
      if (by === held.current) release(game.current);
    };
    ends.forEach((name) => window.addEventListener(name, onEnd));
    return () => ends.forEach((name) => window.removeEventListener(name, onEnd));
  }, []);

  return (
    <PlainScreen centred>
      <div role="status" className="text-sm text-muted-foreground">
        <p>{ready ? "Your workspace is ready." : "Loading your workspace."}</p>
        {slow && !ready && <p className="mt-2">This can take a minute.</p>}
        {ready && <p className="mt-2">{round ? "Open it when you like." : "It opens after this round."}</p>}
      </div>
      {slow && !open && (
        <button
          type="button"
          className="mt-4 min-h-11 text-sm font-medium text-foreground underline underline-offset-4"
          onClick={() => setOpen(true)}
        >
          Play a game while you wait
        </button>
      )}
      {open && (
        <div
          role="button"
          tabIndex={0}
          aria-label="Play a jump game while you wait"
          aria-describedby="game-hint"
          className="relative mt-8 cursor-pointer touch-none select-none overflow-hidden rounded-[20px] bg-muted outline-none [-webkit-tap-highlight-color:transparent] [-webkit-touch-callout:none] focus-visible:ring-2 focus-visible:ring-[#1F7A7E]"
          style={{ height: GAME.height }}
          onPointerDown={(e) => e.button === 0 && jump(e.pointerId)}
          onContextMenu={(e) => e.preventDefault()}
          onClick={(e) => {
            // A click without a pointer, for example from a screen reader.
            if (e.detail !== 0) return;
            jump(null);
            release(game.current);
          }}
        >
          <canvas ref={canvas} aria-hidden="true" className="block h-full w-full" />
          <p id="game-hint" className="absolute inset-x-4 top-5 text-sm font-medium text-foreground">
            {hint}
          </p>
        </div>
      )}
      <p role="status" className="sr-only">
        {phase === "over" && `Game over. ${count}.`}
        {phase === "won" && (final ? `You won all ${ROUNDS} rounds.` : "You made it.")}
      </p>
      {ready && (
        <Button className="mt-6" onClick={() => onPlaying(false)}>
          Open workspace
        </Button>
      )}
    </PlainScreen>
  );
}
