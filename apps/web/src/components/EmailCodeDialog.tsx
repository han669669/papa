import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiRequestError, setDeviceProver, type PapaApiClient } from "@/lib/api-client";

type Sent = "sending" | "sent" | "failed" | "too_many";

/**
 * Asks for the six digits from the person's inbox the first time this device does a sensitive act: a key, an AI
 * app, people or deleting the workspace. The act that was refused goes on by itself after the right code, and the
 * device is remembered for 30 days. It shows over any screen, so it is mounted once beside the app.
 */
export function EmailCodeDialog() {
  const [api, setApi] = useState<PapaApiClient | null>(null);
  const [sent, setSent] = useState<Sent>("sending");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const answer = useRef<((proved: boolean) => void) | null>(null);
  // Counts the questions, so the answer to one that was closed never ends the next.
  const asked = useRef(0);

  const send = useCallback((client: PapaApiClient) => {
    setSent("sending");
    setNote(null);
    client.sendEmailCode().then(
      () => setSent("sent"),
      (err: unknown) => setSent(err instanceof ApiRequestError && err.status === 429 ? "too_many" : "failed"),
    );
  }, []);

  useEffect(() => {
    setDeviceProver((client) => {
      asked.current += 1;
      setCode("");
      setBusy(false);
      setApi(client);
      send(client);
      return new Promise<boolean>((resolve) => {
        answer.current = resolve;
      });
    });
    return () => {
      setDeviceProver(null);
      answer.current?.(false);
    };
  }, [send]);

  function close(proved: boolean) {
    asked.current += 1;
    answer.current?.(proved);
    answer.current = null;
    setApi(null);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!api || code.length !== 6) return;
    setBusy(true);
    setNote(null);
    const question = asked.current;
    api.verifyEmailCode(code).then(
      () => question === asked.current && close(true),
      (err: unknown) => {
        if (question !== asked.current) return;
        setBusy(false);
        setCode("");
        setNote(
          err instanceof ApiRequestError && err.code === "email_code_wrong"
            ? "That code did not match or is too old. Send a new one."
            : err instanceof ApiRequestError
              ? "That did not work. Try again."
              : "No connection. Try again.",
        );
      },
    );
  }

  return (
    <Dialog open={api !== null} onOpenChange={(open) => !open && close(false)}>
      <DialogContent className="sm:max-w-sm">
        <form onSubmit={submit} className="flex flex-col gap-5">
          <DialogHeader>
            <DialogTitle>Check your email</DialogTitle>
            <DialogDescription role={sent === "failed" || sent === "too_many" ? "alert" : undefined}>
              {sent === "sending"
                ? "Sending a code to your email"
                : sent === "failed"
                  ? "We could not send the code. Send it again."
                  : sent === "too_many"
                    ? "Too many codes. Try again in an hour."
                    : "We sent 6 digits to your email. We ask once on a new device, then not for 30 days."}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="email-code">Code from your email</Label>
            <Input
              id="email-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              className="h-11 font-mono tracking-[0.3em]"
              aria-invalid={note ? true : undefined}
              aria-describedby={note ? "email-code-note" : undefined}
            />
            {note && (
              <p id="email-code-note" role="alert" className="text-sm text-destructive">
                {note}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-2">
            <Button type="submit" className="h-11 w-full" disabled={busy || code.length !== 6}>
              {busy ? "Checking" : "Continue"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="h-11 w-full"
              disabled={busy || sent === "sending" || sent === "too_many"}
              onClick={() => api && send(api)}
            >
              Send a new code
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
