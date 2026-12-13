import { useEffect, useRef, useState } from "react";
import { Dropdown } from "@/components/Dropdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { memberName } from "@/lib/activity";
import { ApiRequestError, type PapaApiClient } from "@/lib/api-client";

function transferError(error: unknown, sending: boolean) {
  const code = error instanceof ApiRequestError ? error.code : undefined;
  if (code === "email_code_wrong") return "Check the six digits or ask for a new code.";
  if (code === "rate_limited") return "Too many codes. Try again in an hour.";
  if (code === "email_unverified") return "Verify your email address first.";
  if (code === "recovery_codes_required") return "Save your recovery codes first.";
  if (code === "forbidden") return "The roles may have changed. Reload People and check who can take ownership.";
  if (sending) return "We could not send the code. Try again.";
  return "We could not confirm the transfer. Check Activity before you try again.";
}

export function TransferOwnership({ api, orgId, workspace, members, onDone }: {
  api: PapaApiClient;
  orgId: string;
  workspace: string | null;
  members: { userSub: string; email: string; role: string; isYou: boolean }[];
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [targetSub, setTargetSub] = useState("");
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const codeInput = useRef<HTMLInputElement>(null);
  const choices = members.filter((m) => !m.isYou && ["member", "admin", "owner"].includes(m.role));
  const target = choices.find((m) => m.userSub === targetSub);

  useEffect(() => {
    if (sent && !busy) codeInput.current?.focus();
  }, [sent, busy]);

  if (!choices.length) return null;

  function changeOpen(next: boolean) {
    if (busy) return;
    if (result) return onDone();
    setOpen(next);
    setTargetSub("");
    setSent(false);
    setCode("");
    setConfirmation("");
    setError("");
  }

  const ready = code.length === 6 && confirmation === "TRANSFER";
  async function submit(sending: boolean) {
    if (busy || !target || (!sending && !ready)) return;
    setBusy(true);
    setError("");
    setCode("");
    try {
      if (sending) {
        setConfirmation("");
        await api.requestTransferCode(orgId, target.userSub);
        setSent(true);
      } else {
        const { emailsSent } = await api.transferOwnership(orgId, target.userSub, code, confirmation);
        setResult(emailsSent ? "We emailed you both." : "We could not reach both inboxes. Please tell your colleague.");
      }
    } catch (err) {
      setError(transferError(err, sending));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button variant="secondary" className="min-h-11">Transfer ownership</Button>
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="max-h-[90dvh] overflow-y-auto bg-card [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle>{result ? "Ownership transferred" : "Transfer ownership"}</DialogTitle>
          <DialogDescription>{workspace ?? "This workspace"}</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <p role="status" className="text-sm">You are now an Admin. {result}</p>
            <Button onClick={onDone} className="min-h-11">Done</Button>
          </>
        ) : (
          <form className="min-w-0 space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); void submit(!sent); }}>
            {sent && target ? (
              <p>Hand over to <strong>{memberName(target.email)}</strong>.</p>
            ) : (
              <div className="space-y-2">
                <label htmlFor="transfer-colleague">Who will take ownership?</label>
                <Dropdown
                  id="transfer-colleague"
                  ariaLabel="Who will take ownership?"
                  value={targetSub}
                  onChange={setTargetSub}
                  disabled={busy}
                  triggerClassName="h-auto min-h-11 [&_.truncate]:whitespace-normal [&_.truncate]:[overflow-wrap:anywhere]"
                  showFullOptions
                  options={[
                    { value: "", label: "Choose a colleague", disabled: true },
                    ...choices.map((m) => ({ value: m.userSub, label: memberName(m.email) })),
                  ]}
                />
              </div>
            )}
            <p>{target?.role === "owner" ? "They stay an Owner." : "Your colleague becomes an Owner."} You become an Admin. You can then leave this workspace. You can also delete your account once you have handed over any other workspace you own alone.</p>
            {sent && (
              <>
                <label className="block">
                  Six-digit email code
                  <Input ref={codeInput} className="mt-2 min-h-11" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                    value={code} disabled={busy} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
                </label>
                <p>The code lasts 10 minutes.</p>
                <label className="block">
                  Type TRANSFER to confirm
                  <Input className="mt-2 min-h-11" autoComplete="off" spellCheck={false} disabled={busy}
                    value={confirmation} onChange={(e) => setConfirmation(e.target.value)} />
                </label>
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={() => changeOpen(false)}>Cancel</Button>
              {sent && <Button type="button" variant="secondary" className="min-h-11" disabled={busy} onClick={() => void submit(true)}>Send again</Button>}
              <Button type="submit" variant={sent ? "destructive" : "primary"} className="min-h-11" disabled={busy || !target || (sent && !ready)}>
                {sent ? "Transfer ownership" : "Email me a code"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
