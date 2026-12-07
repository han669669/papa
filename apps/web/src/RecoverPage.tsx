import { useState } from "react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readLiveAuthConfig, recoverLostAuthenticator } from "./lib/api-client.js";

/** /recover: a person who lost the phone switches the authenticator app off with one recovery code. No sign-in. */
export function RecoverPage() {
  const config = readLiveAuthConfig();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [done, setDone] = useState(false);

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
              <p className="mt-2 text-sm text-muted-foreground">Sign in with your password. Papa. then asks you to set up a new app and gives you new codes. Your old codes no longer work.</p>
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
                <p className="text-sm text-muted-foreground">No codes left? Papa. cannot switch it off for you. Nobody at Papa. can.</p>
              </form>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
