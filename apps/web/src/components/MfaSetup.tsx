import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import qrcode from "qrcode-generator";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiRequestError, SIGN_IN_SETTINGS_SCOPE } from "@/lib/api-client";

/** The claims of an access token. Read for display and routing only: the sign-in service checks the token itself. */
function claimsOf(token: string): { iss?: string; scope?: string } {
  try {
    const part = token.split(".")[1] ?? "";
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { iss?: string; scope?: string };
  } catch {
    return {};
  }
}

const ASKED_KEY = "papa.auth.mfa_setup_asked";

/** True while a set-up is under way in this tab: the round trip to the sign-in service must come back to it. */
export function mfaSetupAsked(): boolean {
  try {
    return sessionStorage.getItem(ASKED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Call at sign-out: the flag belongs to one person's attempt, not to the tab. */
export function clearMfaSetupAsked(): void {
  try {
    sessionStorage.removeItem(ASKED_KEY);
  } catch {
    // No tab storage: nothing was kept.
  }
}

/** The sign-in service's own API, at the address that issued the token. Papa. never sees the secret. */
async function signInService(token: string, action: string, body: Record<string, unknown>) {
  const issuer = claimsOf(token).iss;
  if (!issuer) throw new Error("no issuer");
  const res = await fetch(`${new URL(issuer).origin}/`, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": `AWSCognitoIdentityProviderService.${action}`,
    },
    body: JSON.stringify({ AccessToken: token, ...body }),
  });
  const json = (await res.json().catch(() => ({}))) as { SecretCode?: string; __type?: string };
  return { ok: res.ok, type: json.__type, secret: json.SecretCode };
}

/**
 * An Owner or Admin sets up an authenticator app here, the first time they store a key, connect an AI app or
 * invite a person.
 * Three calls to the sign-in service: get a secret, prove a code from it, switch the second step on.
 */
export function MfaSetup(props: {
  accessToken: string;
  /** Makes ten new recovery codes. The old ones stop working. The first codes of an app need the inbox code. */
  makeCodes: (inboxCode?: string) => Promise<string[]>;
  /** Mails the inbox code to the person. */
  sendInboxCode: () => Promise<void>;
  /** The authenticator app is on already: show new recovery codes only. */
  codesOnly?: boolean;
  onDone: () => void;
  onSignInAgain: () => void;
  onSignOut: () => void;
  /** Leaves with no app set up. Absent when the screen shows recovery codes only. */
  onNotNow?: () => void;
}) {
  const { accessToken, makeCodes, codesOnly = false } = props;
  const [codes, setCodes] = useState<string[] | null>(null);
  const [codesFailed, setCodesFailed] = useState(false);
  const [showCodes, setShowCodes] = useState(codesOnly);
  // A new app: the server wants six digits from the inbox first. null: not asked for.
  const [inbox, setInbox] = useState<"sending" | "sent" | "failed" | "too_many" | null>(null);
  const { sendInboxCode } = props;
  const sendCode = useCallback(() => {
    setInbox("sending");
    sendInboxCode().then(
      () => setInbox("sent"),
      (err: unknown) => setInbox(err instanceof ApiRequestError && err.code === "rate_limited" ? "too_many" : "failed"),
    );
  }, [sendInboxCode]);
  const loadCodes = useCallback(() => {
    setCodesFailed(false);
    makeCodes()
      .then(setCodes)
      .catch((err: unknown) => {
        if (err instanceof ApiRequestError && err.code === "inbox_code_required") sendCode();
        else setCodesFailed(true);
      });
  }, [makeCodes, sendCode]);
  const codesAsked = useRef(false);
  useEffect(() => {
    if (!showCodes || codesAsked.current) return;
    codesAsked.current = true;
    loadCodes();
  }, [showCodes, loadCodes]);
  const canSetUp = codesOnly || (claimsOf(accessToken).scope ?? "").split(" ").includes(SIGN_IN_SETTINGS_SCOPE);
  const [secret, setSecret] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const asked = useRef(false);
  // An everyday token cannot change the sign-in. Ask once for one that can; the sign-in service still knows the
  // person, so this is a round trip with nothing to type. A second miss shows the button instead of a loop.
  const [redirecting] = useState(() => !canSetUp && sessionStorage.getItem(ASKED_KEY) !== "1");
  const { onSignInAgain } = props;
  const sent = useRef(false);
  useEffect(() => {
    if (!redirecting || sent.current) return;
    sent.current = true;
    sessionStorage.setItem(ASKED_KEY, "1");
    onSignInAgain();
  }, [redirecting, onSignInAgain]);

  useEffect(() => {
    if (!canSetUp || codesOnly || asked.current) return;
    asked.current = true;
    signInService(accessToken, "AssociateSoftwareToken", {})
      .then((res) => (res.ok && res.secret ? setSecret(res.secret) : setFailed(true)))
      .catch(() => setFailed(true));
  }, [accessToken, canSetUp]);

  const qr = useMemo(() => {
    if (!secret) return null;
    const link = `otpauth://totp/${encodeURIComponent("Papa.")}?secret=${secret}&issuer=${encodeURIComponent("Papa.")}`;
    const code = qrcode(0, "M");
    code.addData(link);
    code.make();
    const count = code.getModuleCount();
    let path = "";
    for (let y = 0; y < count; y += 1) for (let x = 0; x < count; x += 1) if (code.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
    return { count, path };
  }, [secret]);

  async function submit() {
    if (busy || code.length !== 6) return;
    setBusy(true);
    setNote(null);
    try {
      const proved = await signInService(accessToken, "VerifySoftwareToken", { UserCode: code, FriendlyDeviceName: "Authenticator app" });
      if (!proved.ok) {
        // The token ran out while the screen was open: a new sign-in is the only way on.
        if (proved.type === "NotAuthorizedException") return setFailed(true);
        setNote(
          proved.type === "EnableSoftwareTokenMFAException" || proved.type === "CodeMismatchException"
            ? "That code did not match. Try the next one."
            : "That did not work. Try again.",
        );
        return;
      }
      const on = await signInService(accessToken, "SetUserMFAPreference", {
        SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
      });
      if (!on.ok) {
        if (on.type === "NotAuthorizedException") return setFailed(true);
        setNote("That did not work. Try again.");
        return;
      }
      sessionStorage.removeItem(ASKED_KEY);
      setShowCodes(true);
    } catch {
      setNote("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center justify-between px-4 py-3 text-[#FBFAF7] sm:px-8">
        <Logo className="h-5 w-auto" dot="#85CED1" />
        {props.onNotNow && !showCodes ? (
          <Button variant="ghost" size="compact" className="text-[#FBFAF7]" onClick={props.onNotNow}>
            Not now
          </Button>
        ) : (
          <Button variant="ghost" size="compact" className="text-[#FBFAF7]" onClick={props.onSignOut}>
            Sign out
          </Button>
        )}
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          {!redirecting && !showCodes && (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Add an authenticator app</h1>
              <p className="mt-2 text-sm text-muted-foreground">
                One minute, once. It guards your keys, your AI apps and your people.
              </p>
            </>
          )}

          {showCodes && inbox && !codes ? (
            <InboxCode state={inbox} makeCodes={makeCodes} onCodes={setCodes} onSendAgain={sendCode} />
          ) : showCodes ? (
            <RecoveryCodes codes={codes} failed={codesFailed} onRetry={loadCodes} onDone={props.onDone} />
          ) : redirecting ? (
            <p className="text-sm text-muted-foreground">One moment</p>
          ) : !canSetUp || failed ? (
            <div className="mt-8">
              <p className="text-sm text-foreground">Sign in again to set it up.</p>
              <Button className="mt-4" onClick={props.onSignInAgain}>
                Sign in again
              </Button>
            </div>
          ) : (
            <form
              className="mt-8 flex flex-col gap-6"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <div>
                <p className="text-sm font-medium text-foreground">1. Scan this with an authenticator app</p>
                <div className="mt-3 flex h-[216px] w-[216px] items-center justify-center rounded-xl bg-white" data-testid="mfa-qr">
                  {qr ? (
                    <svg viewBox={`-4 -4 ${qr.count + 8} ${qr.count + 8}`} className="h-full w-full" shapeRendering="crispEdges" role="img" aria-label="QR code for your authenticator app">
                      <path d={qr.path} fill="#0B0C0B" />
                    </svg>
                  ) : (
                    <span className="text-sm text-[#5C5F5C]">Loading</span>
                  )}
                </div>
                {secret && (
                  <details className="mt-3 text-sm text-muted-foreground">
                    <summary className="inline-flex min-h-11 cursor-pointer items-center">Cannot scan? Type this key</summary>
                    <code className="block break-all rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground" data-testid="mfa-secret">
                      {secret}
                    </code>
                  </details>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="mfa-code">2. Type the 6-digit code it shows</Label>
                <Input
                  id="mfa-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  className="h-11 font-mono tracking-[0.3em]"
                  aria-invalid={note ? true : undefined}
                  aria-describedby={note ? "mfa-note" : undefined}
                />
                {note && (
                  <p id="mfa-note" role="alert" className="text-sm text-destructive">
                    {note}
                  </p>
                )}
              </div>
              <Button type="submit" disabled={busy || !secret || code.length !== 6} className="self-start">
                {busy ? "Checking" : "Turn it on"}
              </Button>
              <p className="text-sm text-muted-foreground">Papa. asks for a code each time you sign in. Next: your recovery codes.</p>
            </form>
          )}
        </main>
      </div>
    </div>
  );
}

/** Six digits from the person's inbox, before the recovery codes of a new app. A stranger with only the password cannot read them. */
function InboxCode(props: {
  state: "sending" | "sent" | "failed" | "too_many";
  makeCodes: (inboxCode?: string) => Promise<string[]>;
  onCodes: (codes: string[]) => void;
  onSendAgain: () => void;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setNote(null);
        props.makeCodes(code).then(props.onCodes, (err: unknown) => {
          setBusy(false);
          setNote(
            err instanceof ApiRequestError && err.code === "inbox_code_wrong"
              ? "That code did not match or is too old. Send a new one."
              : err instanceof ApiRequestError
                ? "That did not work. Try again."
                : "No connection. Try again.",
          );
        });
      }}
    >
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Check your email</h1>
        <p className="mt-2 text-sm text-muted-foreground" role={props.state === "failed" || props.state === "too_many" ? "alert" : undefined}>
          {props.state === "sending"
            ? "Sending a code to your email"
            : props.state === "failed"
              ? "We could not send the code. Send it again."
              : props.state === "too_many"
                ? "Too many codes. Try again in an hour."
                : "We sent 6 digits to your email. This proves the app is yours. They work for 10 minutes."}
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="inbox-code">Code from your email</Label>
        <Input
          id="inbox-code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          className="h-11 font-mono tracking-[0.3em]"
          aria-invalid={note ? true : undefined}
          aria-describedby={note ? "inbox-note" : undefined}
        />
        {note && (
          <p id="inbox-note" role="alert" className="text-sm text-destructive">
            {note}
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || code.length !== 6}>
          {busy ? "Checking" : "Show my recovery codes"}
        </Button>
        <Button type="button" variant="secondary" 
          disabled={props.state === "sending" || props.state === "too_many"}
          onClick={() => {
            // The new code ends the old one, so the old digits would only cost a try.
            setCode("");
            setNote(null);
            props.onSendAgain();
          }}
        >
          Send again
        </Button>
      </div>
    </form>
  );
}

/** Ten one-time codes, shown once. A person who loses the phone types one on the "Lost your phone?" page. */
function RecoveryCodes(props: { codes: string[] | null; failed: boolean; onRetry: () => void; onDone: () => void }) {
  const { codes } = props;
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const text = (codes ?? []).join("\n");
  return (
    <div>
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">Save your recovery codes</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        If you lose your phone, one of these gets you back in. Each works once. Papa. cannot show them again.
      </p>
      {props.failed ? (
        <div className="mt-8">
          <p role="alert" className="text-sm text-destructive">
            The codes did not load.
          </p>
          <Button className="mt-4" onClick={props.onRetry}>
            Try again
          </Button>
        </div>
      ) : !codes ? (
        <p className="mt-8 text-sm text-muted-foreground">Loading</p>
      ) : (
        <>
          <ul className="mt-6 grid grid-cols-1 gap-x-6 gap-y-2 rounded-xl sm:grid-cols-2 bg-muted px-4 py-4 font-mono text-sm text-foreground" data-testid="recovery-codes">
            {codes.map((code) => (
              <li key={code}>{code}</li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                navigator.clipboard.writeText(text).then(
                  () => {
                    setCopied(true);
                    setCopyFailed(false);
                  },
                  () => {
                    setCopied(false);
                    setCopyFailed(true);
                  },
                );
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
            <Button variant="secondary" asChild>
              <a href={`data:text/plain;charset=utf-8,${encodeURIComponent(`Papa. recovery codes\n\n${text}\n`)}`} download="papa-recovery-codes.txt">
                Download
              </a>
            </Button>
          </div>
          {copyFailed && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              Could not copy. Select the codes, or use Download.
            </p>
          )}
          <label className="mt-6 flex min-h-11 cursor-pointer items-center gap-3 text-sm text-foreground">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="h-5 w-5 accent-[#1F7A7E]" />
            I saved these codes
          </label>
          <Button className="mt-4" disabled={!saved} onClick={props.onDone}>
            Open the workspace
          </Button>
        </>
      )}
    </div>
  );
}
