import { useEffect, useMemo, useRef, useState } from "react";
import qrcode from "qrcode-generator";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SIGN_IN_SETTINGS_SCOPE } from "@/lib/api-client";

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
 * An Owner or Admin sets up an authenticator app here before the workspace opens.
 * Three calls to the sign-in service: get a secret, prove a code from it, switch the second step on.
 */
export function MfaSetup(props: { accessToken: string; onDone: () => void; onSignInAgain: () => void; onSignOut: () => void }) {
  const { accessToken } = props;
  const canSetUp = (claimsOf(accessToken).scope ?? "").split(" ").includes(SIGN_IN_SETTINGS_SCOPE);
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
    if (!canSetUp || asked.current) return;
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
      props.onDone();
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
        <Button variant="ghost" size="compact" className="text-[#FBFAF7]" onClick={props.onSignOut}>
          Sign out
        </Button>
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          {!redirecting && (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Add a second sign-in step</h1>
              <p className="mt-2 text-sm text-muted-foreground">
                Owners and Admins hold the keys and the people of a workspace. A password alone is not enough.
              </p>
            </>
          )}

          {redirecting ? (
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
              <p className="text-sm text-muted-foreground">
                Papa. asks for a code each time you sign in. Lost the phone? Email han@heypapa.pro.
              </p>
            </form>
          )}
        </main>
      </div>
    </div>
  );
}
