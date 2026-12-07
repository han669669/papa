import { useEffect, useState } from "react";
import { aiAppName } from "@papa/domain";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { PapaApiClient, readAiAppRequest, type LiveAuthConfig } from "@/lib/api-client";

type Access = "owner_equivalent" | "read_only";
const CHOICES: Array<{ value: Access; label: string; detail: string }> = [
  { value: "owner_equivalent", label: "Full access", detail: "Makes briefs, images and downloads for you." },
  { value: "read_only", label: "Read only", detail: "Looks, and changes nothing." },
];

/**
 * The approval screen. An AI app asked to connect; the person says here whether it may work in their workspace.
 * The server names the app from the sealed request, so nothing on this screen is typed.
 */
export function ConnectApp(props: {
  config: LiveAuthConfig;
  accessToken: string | null;
  orgId: string | null;
  request: string;
  onSignIn: () => void;
  /** Forgets the request. The screen leaves for the AI app, or for the workspace when the request is no longer good. */
  onLeave: () => void;
}) {
  const { config, accessToken, orgId, request } = props;
  const [app, setApp] = useState<string | null | undefined>(undefined);
  const [org, setOrg] = useState<{ name: string; role: string } | null>(null);
  const [access, setAccess] = useState<Access>("owner_equivalent");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    readAiAppRequest(config, request)
      .then((link) => !stale && setApp(link ? aiAppName(link) : null))
      .catch(() => !stale && setApp(null));
    return () => {
      stale = true;
    };
  }, [config, request]);

  useEffect(() => {
    if (!accessToken || !orgId) return;
    let stale = false;
    new PapaApiClient(config.apiUrl, accessToken)
      .listOrgs()
      .then(({ orgs }) => {
        const found = orgs.find((o) => o.id === orgId);
        if (!stale && found) setOrg({ name: found.name, role: found.role });
      })
      .catch(() => !stale && setNote("No connection. Reload the page."));
    return () => {
      stale = true;
    };
  }, [config, accessToken, orgId]);

  const query = new URLSearchParams({ request }).toString();
  const leaveTo = (path: "continue" | "deny") => {
    props.onLeave();
    window.location.assign(`${config.apiUrl}/oauth/${path}?${query}`);
  };

  async function allow() {
    if (busy || !accessToken || !orgId) return;
    setBusy(true);
    setNote(null);
    try {
      await new PapaApiClient(config.apiUrl, accessToken).approveAgent(orgId, request, access);
      leaveTo("continue");
    } catch {
      setNote("That did not work. Try again.");
      setBusy(false);
    }
  }

  const canAllow = org?.role === "owner" || org?.role === "admin";
  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center px-4 py-3 text-[#FBFAF7] sm:px-8">
        <Logo className="h-5 w-auto" dot="#85CED1" />
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          {app === undefined || (accessToken && !org && !note) ? (
            <p className="text-sm text-muted-foreground" role="status">
              One moment.
            </p>
          ) : app === null ? (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">This request is too old</h1>
              <p className="mt-2 text-sm text-muted-foreground">Go back to your AI app and connect again.</p>
              <Button
                className="mt-6"
                onClick={() => {
                  props.onLeave();
                  window.location.assign("/");
                }}
              >
                Open Papa.
              </Button>
            </>
          ) : !accessToken ? (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">{app} wants to work in Papa.</h1>
              <p className="mt-2 text-sm text-muted-foreground">Sign in to choose what it can do.</p>
              <div className="mt-6 flex flex-wrap gap-2">
                <Button onClick={props.onSignIn}>Sign in</Button>
                <Button variant="ghost" onClick={() => leaveTo("deny")}>
                  Not now
                </Button>
              </div>
            </>
          ) : !org ? (
            <p role="alert" className="text-sm text-destructive">
              {note}
            </p>
          ) : canAllow ? (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                Let {app} work in {org.name}?
              </h1>
              <p className="mt-2 text-sm text-muted-foreground">You can disconnect it in Settings at any time.</p>
              <fieldset className="mt-8 flex flex-col gap-2" disabled={busy}>
                <legend className="sr-only">Access</legend>
                {CHOICES.map((choice) => (
                  <label
                    key={choice.value}
                    className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-2xl border px-4 py-3 transition-colors ${
                      access === choice.value ? "border-foreground bg-secondary" : "border-border hover:bg-secondary"
                    }`}
                  >
                    <input
                      type="radio"
                      name="access"
                      value={choice.value}
                      checked={access === choice.value}
                      onChange={() => setAccess(choice.value)}
                      className="size-4 shrink-0 accent-[#191B19]"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-foreground">{choice.label}</span>
                      <span className="block text-[13px] text-muted-foreground">{choice.detail}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              {note && (
                <p role="alert" className="mt-4 text-sm text-destructive">
                  {note}
                </p>
              )}
              <div className="mt-6 flex flex-wrap gap-2">
                <Button disabled={busy} onClick={() => void allow()}>
                  {busy ? "Connecting" : "Allow"}
                </Button>
                <Button variant="ghost" disabled={busy} onClick={() => leaveTo("deny")}>
                  Not now
                </Button>
              </div>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                {app} wants to work in {org.name}
              </h1>
              <p className="mt-2 text-sm text-muted-foreground">
                Only an Owner or Admin can allow an AI app. If one of them already has, continue.
              </p>
              <div className="mt-6 flex flex-wrap gap-2">
                <Button onClick={() => leaveTo("continue")}>Continue</Button>
                <Button variant="ghost" onClick={() => leaveTo("deny")}>
                  Not now
                </Button>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
