import { useState } from "react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { askForUndoLink, readLiveAuthConfig, recoverLostAuthenticator, undoAuthenticator } from "./lib/api-client.js";

/** /recover: a person who lost the phone switches the authenticator app off with one recovery code. No sign-in. */
export function RecoverPage() {
  const config = readLiveAuthConfig();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [linkNote, setLinkNote] = useState<string | null>(null);

  async function askForLink() {
    if (busy) return;
    if (!config) return setLinkNote("This is the demo. There is nothing to recover here.");
    if (!email.includes("@")) return setLinkNote("Type your email above first.");
    setBusy(true);
    setLinkNote(null);
    try {
      const status = await askForUndoLink(config, email);
      setLinkNote(
        status === 200
          ? "If an app was added to that sign-in and never confirmed, a link is in the inbox now. It works for 1 hour."
          : status === 429
            ? "Too many tries. Try again in an hour."
            : "That did not work. Try again.",
      );
    } catch {
      setLinkNote("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (busy) return;
    if (!config) return setNote("This is the demo. There is nothing to recover here.");
    setBusy(true);
    setNote(null);
    try {
      const status = await recoverLostAuthenticator(config, email, code);
      if (status === 200) setDone(true);
      else if (status === 429) setNote("Too many tries. Try again in an hour.");
      else if (status === 400) setNote("That email and code do not match.");
      else setNote("That did not work. Try again.");
    } catch {
      setNote("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center px-4 py-3 text-[#FBFAF7] sm:px-8">
        <a href="/" aria-label="Papa." className="inline-flex h-11 items-center">
          <Logo className="h-5 w-auto" dot="#85CED1" />
        </a>
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          {done ? (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Your authenticator app is off</h1>
              <p className="mt-2 text-sm text-muted-foreground">Sign in with your password. Your old codes no longer work. An Owner or Admin sets up a new app next and gets new codes.</p>
              <Button className="mt-6" asChild>
                <a href="/">Sign in</a>
              </Button>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Lost your phone?</h1>
              <p className="mt-2 text-sm text-muted-foreground">
                Type one of the recovery codes you saved. It switches your authenticator app off. You still need your password.
              </p>
              <form
                className="mt-8 flex flex-col gap-5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <div className="flex flex-col gap-2">
                  <Label htmlFor="recover-email">Email</Label>
                  <Input id="recover-email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="h-11" />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="recover-code">Recovery code</Label>
                  <Input
                    id="recover-code"
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    required
                    maxLength={32}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    className="h-11 font-mono uppercase"
                    aria-invalid={note ? true : undefined}
                    aria-describedby={note ? "recover-note" : undefined}
                  />
                  {note && (
                    <p id="recover-note" role="alert" className="text-sm text-destructive">
                      {note}
                    </p>
                  )}
                </div>
                <Button type="submit" disabled={busy} className="self-start">
                  {busy ? "Checking" : "Switch it off"}
                </Button>
              </form>
              <div className="mt-10 border-t border-border pt-6">
                <h2 className="text-base font-semibold text-foreground">Asked for a code of an app you never added?</h2>
                <p className="mt-2 text-sm text-muted-foreground">
                  Somebody may have your password. We email a link that switches that app off. It works only for an app that was never confirmed from your inbox.
                </p>
                <Button type="button" variant="secondary" className="mt-4" disabled={busy} onClick={() => void askForLink()}>
                  Email me a link
                </Button>
                {linkNote && (
                  <p role="status" className="mt-3 text-sm text-foreground">
                    {linkNote}
                  </p>
                )}
                <p className="mt-6 text-sm text-muted-foreground">Set up the app yourself and have no codes left? Papa. cannot switch it off for you. Nobody at Papa. can.</p>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}

/** /not-me: the link in the email about an authenticator app. The secret is after the "#", so no server log holds it. */
export function NotMePage() {
  const config = readLiveAuthConfig();
  // Read once, then taken out of the address bar and the history.
  const [token] = useState(() => {
    const value = window.location.hash.slice(1);
    if (value) window.history.replaceState(null, "", window.location.pathname);
    return value;
  });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [done, setDone] = useState<{ newPasswordAsked: boolean } | null>(null);

  async function submit() {
    if (busy) return;
    if (!config) return setNote("This is the demo. There is nothing to switch off here.");
    setBusy(true);
    setNote(null);
    try {
      const res = await undoAuthenticator(config, token);
      if (res.status === 200) setDone(res);
      else if (res.status === 400) setNote("This link is used or too old.");
      else setNote("That did not work. Try again.");
    } catch {
      setNote("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center px-4 py-3 text-[#FBFAF7] sm:px-8">
        <a href="/" aria-label="Papa." className="inline-flex h-11 items-center">
          <Logo className="h-5 w-auto" dot="#85CED1" />
        </a>
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          {done ? (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">The authenticator app is off</h1>
              <p className="mt-2 text-sm text-muted-foreground">
                {done.newPasswordAsked
                  ? "Your old password no longer works. Sign in, and set a new one with the code we email you."
                  : "Set a new password now: on the sign-in page, choose Forgot your password."}{" "}
                Every other device is signed out within the hour. Then look at Activity in Settings for anything you did not do.
              </p>
              <Button className="mt-6" asChild>
                <a href="/">Sign in</a>
              </Button>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Switch the authenticator app off?</h1>
              <p className="mt-2 text-sm text-muted-foreground">
                Do this if you did not add it. It switches the app off, ends its recovery codes, signs every device out and asks for a new password.
              </p>
              <Button className="mt-6" disabled={busy || !token} onClick={() => void submit()}>
                {busy ? "One moment" : "Switch it off"}
              </Button>
              {(note || !token) && (
                <p role="alert" className="mt-3 text-sm text-destructive">
                  {note ?? "This link is not complete. Open it from the email again."}
                </p>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
