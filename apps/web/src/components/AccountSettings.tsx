import { useEffect, useState } from "react";
import { Banner, BannerTitle } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ACCOUNT_RETURN_KEY, ApiRequestError, PapaApiClient, SIGN_IN_SETTINGS_SCOPE, startCognitoPkceLogin, type LiveAuthConfig } from "@/lib/api-client";
import { changePassword, claimsOf, requestEmailChange, verifyEmailChange } from "@/lib/sign-in-service";

const titles = { password: "Change password", email: "Change email", delete: "Delete account" };
type Action = keyof typeof titles;

// Only remember which form to reopen. No address, password or code goes into storage.
export function returningToAccount(): "email" | "password" | null {
  if (window.location.pathname !== "/auth/callback") return null;
  try {
    const action = sessionStorage.getItem(ACCOUNT_RETURN_KEY);
    return action === "email" || action === "password" ? action : null;
  } catch {
    return null;
  }
}

export function AccountSettings({ config, accessToken, initialAction, onResume, email, onEmail, onSignOut }: {
  config: LiveAuthConfig;
  accessToken: string;
  initialAction: Action | null;
  onResume: () => void;
  email?: string;
  onEmail: (email: string) => void;
  onSignOut: () => void;
}) {
  const [action, setAction] = useState<Action | null>(initialAction);
  useEffect(() => {
    if (!initialAction) return;
    sessionStorage.removeItem(ACCOUNT_RETURN_KEY);
    onResume();
  }, [initialAction, onResume]);
  return (
    <section className="min-w-0 space-y-4 rounded-[20px] bg-secondary p-5" aria-label="Account">
      <div>
        <h2 className="text-[17px] font-medium tracking-[-0.01em]">Account</h2>
        {email && !email.endsWith("@users.invalid") && <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{email}</p>}
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button className="min-h-11" variant="secondary" onClick={() => setAction("password")}>Change password</Button>
        <Button className="min-h-11" variant="secondary" onClick={() => setAction("email")}>Change email</Button>
        <Button className="min-h-11" variant="ghost" onClick={() => setAction("delete")}>Delete account</Button>
      </div>
      {action && <AccountDialog action={action} config={config} token={accessToken} onClose={() => setAction(null)}
        onSignOut={onSignOut} onEmail={onEmail} />}
    </section>
  );
}

function AccountDialog({ action, config, token, onClose, onSignOut, onEmail }: {
  action: Action;
  config: LiveAuthConfig;
  token: string;
  onClose: () => void;
  onSignOut: () => void;
  onEmail: (email: string) => void;
}) {
  const api = new PapaApiClient(config.apiUrl, token);
  const [sent, setSent] = useState(false);
  const [verified, setVerified] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const deleting = action === "delete";
  function requiresLogin() {
    if (deleting) return false;
    const claims = claimsOf(token);
    if (!(claims.scope ?? "").split(" ").includes(SIGN_IN_SETTINGS_SCOPE)) return true;
    // For email, ask for a fresh sign-in before sending the code. Allow time to read the email afterwards.
    return action === "email" && Date.now() - (claims.auth_time ?? 0) * 1000 > 5 * 60_000;
  }
  const [needsLogin, setNeedsLogin] = useState(requiresLogin);

  async function savePassword(data: FormData) {
    const failure = await changePassword(token, String(data.get("current")), String(data.get("next")));
    if (failure) return setError(failure);
    // Cognito only runs the password reset trigger for forgotten passwords.
    try {
      await api.forgetDevices();
      setResult("Password changed. We’ll ask for a code again on every device.");
    } catch {
      setResult("Password changed. We could not forget your devices. Use Forget devices in Settings.");
    }
  }

  async function saveEmail() {
    if (!verified) {
      const failure = await verifyEmailChange(token, code);
      if (failure) return setError(failure);
      setVerified(true);
    }
    try {
      const current = await api.syncAccountEmail();
      if (current.email !== email) return setError("We could not confirm the new address in your workspaces. Try again.");
      onEmail(current.email);
      setResult("Email changed. Use your new address next time you sign in.");
    } catch {
      setError("Your email is verified. Try again to update your workspaces.");
    }
  }

  async function submit(form: HTMLFormElement, resend = false) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      if (needsLogin) {
        sessionStorage.setItem(ACCOUNT_RETURN_KEY, action);
        return await startCognitoPkceLogin(config, { forAccount: true });
      }
      if (action === "password") return await savePassword(new FormData(form));
      if (!sent || resend) {
        if (deleting) await api.requestDeletionCode();
        else {
          if (requiresLogin()) return setNeedsLogin(true);
          const address = email.trim().toLowerCase();
          const failure = await requestEmailChange(token, address);
          if (failure) return setError(failure);
          setEmail(address);
        }
        setSent(true);
        setCode("");
        return;
      }
      if (action === "email") return await saveEmail();
      const removal = await api.deleteAccount(code, confirmation);
      if (removal.removalPending) {
        setResult("You have left every workspace. We’ll finish deleting your account automatically.");
      } else onSignOut();
    } catch (err) {
      const reason = err instanceof ApiRequestError ? err.code : undefined;
      if (reason === "sole_owner") {
        setSent(false);
        setConfirmation("");
        setError("You are the only Owner of a workspace. In People, choose Transfer ownership or delete the workspace first.");
      } else if (reason === "email_code_wrong") setError("Check the six digits or ask for a new code.");
      else if (reason === "rate_limited") setError("Too many codes. Try again in an hour.");
      else if (reason === "mail_failed") setError("We could not send the code. Try again.");
      else setError("We could not confirm that. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const finish = deleting && result ? onSignOut : onClose;
  const needsCode = !needsLogin && sent && !verified;
  const disabled = busy || (needsCode && (code.length !== 6 || (deleting && confirmation !== "DELETE")));
  const submitLabel = needsLogin ? "Sign in again" : action === "password" ? titles.password
    : !sent ? "Send code" : deleting ? titles.delete : verified ? "Try again" : "Verify email";

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) finish(); }}>
      <DialogContent showCloseButton={false} className="max-h-[90dvh] overflow-y-auto bg-card [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle>{titles[action]}</DialogTitle>
          <DialogDescription className={result ? "sr-only" : undefined}>
            {deleting ? "You’ll leave all your workspaces and lose access on every device. You cannot undo this."
              : needsLogin ? "Sign in again to make this change. We’ll bring you back here."
              : action === "password" ? "Use at least 12 characters, with a capital letter, a small letter and a number."
              : "Keep using your current email until you verify the new address."}
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <p role="status" className="text-sm">{result}</p>
            <Button className="min-h-11" onClick={finish}>{deleting ? "Sign out" : "Done"}</Button>
          </>
        ) : (
          <form className="min-w-0 space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); void submit(e.currentTarget); }}>
            {!needsLogin && action === "password" && (
              <>
                <label className="block">Current password
                  <Input required name="current" type="password" autoComplete="current-password" className="mt-2 min-h-11" />
                </label>
                <label className="block">New password
                  <Input required name="next" type="password" autoComplete="new-password" className="mt-2 min-h-11" />
                </label>
              </>
            )}
            {!needsLogin && action === "email" && !sent && (
              <label className="block">New email address
                <Input required type="email" autoComplete="email" value={email} disabled={busy}
                  className="mt-2 min-h-11" onChange={(e) => setEmail(e.target.value)} />
              </label>
            )}
            {deleting && !sent && <p>We’ll send a code to your email. It lasts 10 minutes.</p>}
            {needsCode && (
              <label className="block">
                {deleting ? "Enter the six digits we sent to your email." : `Enter the six digits we sent to ${email}.`}
                <Input required autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code}
                  className="mt-2 min-h-11" disabled={busy} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
              </label>
            )}
            {deleting && sent && (
              <label className="block">Type DELETE to confirm
                <Input required autoComplete="off" value={confirmation} className="mt-2 min-h-11"
                  disabled={busy} onChange={(e) => setConfirmation(e.target.value)} />
              </label>
            )}
            {error && <Banner status="error" role="alert"><BannerTitle>{error}</BannerTitle></Banner>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={onClose}>Cancel</Button>
              {needsCode && <Button type="button" variant="secondary" className="min-h-11" disabled={busy}
                onClick={(e) => void submit(e.currentTarget.form!, true)}>Send again</Button>}
              <Button type="submit" variant={deleting && sent ? "destructive" : "primary"} className="min-h-11"
                disabled={disabled}>{submitLabel}</Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
