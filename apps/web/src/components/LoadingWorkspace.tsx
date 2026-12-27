import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { PlainScreen, useWaited } from "@/components/WaitScreen";
import { GAME, newGame, press, step, type Game } from "@/lib/jump-game";

const INK = "#191B19";
const PAPER = "#FBFAF7";
const DOT = "#1F7A7E";

function draw(canvas: HTMLCanvasElement, game: Game) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const scale = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  if (canvas.width !== Math.round(width * scale)) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(GAME.height * scale);
  }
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
  // Flat after a hit.
  const r = GAME.dotRadius;
  ctx.fillStyle = DOT;
  ctx.beginPath();
  ctx.ellipse(GAME.dotX, GAME.ground - game.y - (game.over ? r * 0.6 : r), game.over ? r * 1.3 : r, game.over ? r * 0.6 : r, 0, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * The page while the workspace loads. The database can need 30 seconds to wake, so a slow start offers a small game.
 * A game in play is not cut off: the workspace opens when it ends, or at once with the button.
 */
export function LoadingWorkspace({ ready, onPlaying }: { ready: boolean; onPlaying: (playing: boolean) => void }) {
  const slow = useWaited(3000);
  const canvas = useRef<HTMLCanvasElement>(null);
  const game = useRef(newGame());
  const [phase, setPhase] = useState<"start" | "playing" | "over">("start");
  const [score, setScore] = useState(0);
  const touch = window.matchMedia("(pointer: coarse)").matches;

  const rested = useRef(false);
  const key = touch ? "Tap" : "Press Space";
  const hint = phase === "start" ? `${key} to play.` : ready ? `Score ${score}.` : `Score ${score}. ${key} to play again.`;

  const jump = () => {
    if (phase === "playing") return press(game.current);
    if (ready || (phase === "over" && !rested.current)) return;
    game.current = newGame();
    setScore(0);
    setPhase("playing");
    onPlaying(true);
  };
  // A short rest after a hit: the last press must not start a new game, or land on the workspace.
  useEffect(() => {
    if (phase !== "over") return;
    rested.current = false;
    const rest = window.setTimeout(() => (rested.current = true), 500);
    const end = window.setTimeout(() => onPlaying(false), 1200);
    return () => {
      window.clearTimeout(rest);
      window.clearTimeout(end);
    };
  }, [phase, onPlaying]);

  useEffect(() => {
    if (!slow || !canvas.current) return;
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
      else frame = requestAnimationFrame(next);
    });
    return () => cancelAnimationFrame(frame);
  }, [slow, phase]);

  useEffect(() => {
    if (!slow) return;
    const onKey = (e: KeyboardEvent) => {
      if (![" ", "ArrowUp", "Enter"].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target instanceof HTMLButtonElement || (e.key === "Enter" && e.target === document.body)) return;
      e.preventDefault();
      if (!e.repeat) jump();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <PlainScreen centred>
      <div role="status" className="text-sm text-muted-foreground">
        <p>{ready ? "Your workspace is ready." : "Loading your workspace."}</p>
        {slow && !ready && <p className="mt-2">This can take a minute.</p>}
        {ready && <p className="mt-2">It opens when your game ends.</p>}
      </div>
      {slow && (
        <div
          role="button"
          tabIndex={0}
          aria-label="Play a jump game while you wait"
          className="relative mt-8 cursor-pointer touch-none select-none overflow-hidden rounded-[20px] bg-muted outline-none [-webkit-tap-highlight-color:transparent] focus-visible:ring-2 focus-visible:ring-[#1F7A7E]"
          style={{ height: GAME.height }}
          onPointerDown={(e) => e.button === 0 && jump()}
          onClick={(e) => e.detail === 0 && jump()}
        >
          <canvas ref={canvas} aria-hidden="true" className="block h-full w-full" />
          <p className="absolute inset-x-4 top-5 text-sm font-medium text-foreground">
            {phase === "playing" ? score : hint}
          </p>
        </div>
      )}
      {ready && (
        <Button className="mt-6" onClick={() => onPlaying(false)}>
          Open workspace
        </Button>
      )}
    </PlainScreen>
  );
}
