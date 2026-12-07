import { useEffect, useState } from "react";
import { aiAppName } from "@papa/domain";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { ApiRequestError, PapaApiClient, readAiAppRequest, type LiveAuthConfig } from "@/lib/api-client";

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
  // undefined: not read yet. null: the request is too old. "failed": no answer came; the request is kept.
  const [app, setApp] = useState<string | null | undefined>(undefined);
  const [appTry, setAppTry] = useState(0);
  const [appFailed, setAppFailed] = useState(false);
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; role: string }>>([]);
  const [chosenOrgId, setChosenOrgId] = useState<string | null>(null);
  const [access, setAccess] = useState<Access>("owner_equivalent");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    readAiAppRequest(config, request)
      .then((link) => !stale && setApp(link ? aiAppName(link) : null))
      .catch(() => !stale && setAppFailed(true));
    return () => {
      stale = true;
    };
  }, [config, request, appTry]);

  useEffect(() => {
    if (!accessToken || !orgId) return;
    let stale = false;
    new PapaApiClient(config.apiUrl, accessToken)
      .listOrgs()
      .then((res) => !stale && setOrgs(res.orgs))
      .catch(() => !stale && setNote("No connection. Reload the page."));
    return () => {
      stale = true;
    };
  }, [config, accessToken, orgId]);

  // The workspace the app opened is the first choice. A person in several workspaces can pick another.
  const org = orgs.find((o) => o.id === (chosenOrgId ?? orgId)) ?? null;
  const query = new URLSearchParams({ request }).toString();
  const leaveTo = (path: "continue" | "deny") => {
    props.onLeave();
    window.location.assign(`${config.apiUrl}/oauth/${path}?${query}`);
  };

  async function allow() {
    if (busy || !accessToken || !org) return;
    setBusy(true);
    setNote(null);
    try {
      await new PapaApiClient(config.apiUrl, accessToken).approveAgent(org.id, request, access);
      leaveTo("continue");
    } catch (err) {
      // A request that is too old cannot be tried again: the person starts over in the AI app.
      if (err instanceof ApiRequestError && err.code === "request_expired") setApp(null);
      else if (err instanceof ApiRequestError && err.code === "app_in_other_workspace") {
        setNote(`${app} already works in another of your workspaces. An Owner or Admin there must disconnect it first, in Settings.`);
      } else setNote("That did not work. Try again.");
      setBusy(false);
    }
  }

  const canAllow = org?.role === "owner" || org?.role === "admin";
  const workspacePicker = orgs.length > 1 && org && (
    <label className="mt-6 block text-[13px] text-muted-foreground">
      Workspace
      <select
        value={org.id}
        disabled={busy}
        onChange={(e) => setChosenOrgId(e.target.value)}
        className="mt-1.5 flex h-11 w-full min-w-0 rounded-[10px] border border-input bg-card px-3 text-sm text-foreground shadow-xs"
      >
        {orgs.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center px-4 py-3 text-[#FBFAF7] sm:px-8">
        <Logo className="h-5 w-auto" dot="#85CED1" />
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          {appFailed ? (
            <>
              <p role="alert" className="text-sm text-destructive">
                No connection.
              </p>
              <Button
                className="mt-4"
                onClick={() => {
                  setAppFailed(false);
                  setAppTry((n) => n + 1);
                }}
              >
                Try again
              </Button>
            </>
          ) : app === undefined || (accessToken && !org && !note) ? (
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
              {workspacePicker}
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
              {workspacePicker}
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
