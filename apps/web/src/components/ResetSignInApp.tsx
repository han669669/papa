import { useEffect, useRef, useState } from "react";
import { memberName } from "@/lib/activity";
import { ApiRequestError, type PapaApiClient } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

function resetError(error: unknown, sendCode: boolean) {
  const code = error instanceof ApiRequestError ? error.code : undefined;
  if (code === "email_unverified") return "Verify your email address first.";
  if (code === "email_code_wrong") return "Check the six digits or ask for a new code.";
  if (code === "rate_limited") return "Too many codes. Try again in an hour.";
  if (code === "mfa_not_on") return "This person’s sign-in app is already off.";
  if (code === "recovery_codes_required") return "Save your own recovery codes first.";
  if (code === "forbidden") return "Check that you are still an Owner and this person is an Owner or Admin.";
  if (sendCode) return "We could not send the code. Try again.";
  return "We could not confirm the reset. Check Activity before you ask for a new code.";
}

export function ResetSignInApp({ api, orgId, member, onReset }: {
  api: PapaApiClient;
  orgId: string;
  member: { userSub: string; email: string };
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const codeInput = useRef<HTMLInputElement>(null);
  const name = memberName(member.email);

  useEffect(() => {
    if (sent && !busy) codeInput.current?.focus();
  }, [sent, busy]);

  async function submit(sendCode: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    setCode("");
    try {
      if (sendCode) {
        await api.requestResetCode(orgId, member.userSub);
        setSent(true);
      } else {
        const { emailSent } = await api.resetMemberMfa(orgId, member.userSub, code);
        setResult(emailSent ? "We emailed them. They can sign in with their password." : "We could not email them. Please tell them straight away.");
        onReset();
      }
    } catch (err) {
      setError(resetError(err, sendCode));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (busy) return;
      setOpen(next);
      setSent(false);
      setCode("");
      setResult("");
      setError("");
    }}>
      <DialogTrigger asChild>
        <Button size="compact" variant="secondary" className="min-h-11" aria-label={`Reset sign-in app for ${name}`}>Reset sign-in app</Button>
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="max-h-[90dvh] overflow-y-auto bg-card [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle>{result ? "Sign-in app reset" : "Reset sign-in app?"}</DialogTitle>
          <DialogDescription>{name}</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <p role="status" className="text-sm">{result}</p>
            <Button className="min-h-11" onClick={() => setOpen(false)}>Done</Button>
          </>
        ) : (
          <form className="min-w-0 space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); void submit(!sent); }}>
            <p>First check that this person lost both their phone and their recovery codes.</p>
            <p>This switches off their authenticator app for all workspaces, cancels their codes and signs them out on all devices. We’ll email them straight away.</p>
            {sent && (
              <label className="block">
                Enter the six digits we sent to your email. The code lasts 10 minutes.
                <Input ref={codeInput} className="mt-2 min-h-11" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                  value={code} disabled={busy} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
              </label>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
              {sent && <Button type="button" variant="secondary" className="min-h-11" disabled={busy} onClick={() => void submit(true)}>Send again</Button>}
              <Button type="submit" variant={sent ? "destructive" : "primary"} className="min-h-11" disabled={busy || (sent && code.length !== 6)}>
                {sent ? "Reset sign-in app" : "Email me a code"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
