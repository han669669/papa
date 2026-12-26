import { useEffect, useState } from "react";
import { aiAppName } from "@papa/domain";
import { Dropdown } from "@/components/Dropdown";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioItem } from "@/components/ui/radio-group";
import { ApiRequestError, PapaApiClient, readAiAppRequest, workspaceChoices, type LiveAuthConfig } from "@/lib/api-client";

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
  /** Back from the sign-in page, with its answer still on the way: do not ask for a sign-in again. */
  signingIn: boolean;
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
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; slug: string; role: string }> | null>(null);
  const [chosenOrgId, setChosenOrgId] = useState<string | null>(null);
  const [access, setAccess] = useState<Access>("owner_equivalent");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    readAiAppRequest(config, request)
      .then((link) => !stale && setApp(link ? aiAppName(link, config.apiUrl) : null))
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

  // Continue uses existing grants across workspaces. Only a new approval has a target.
  const manageable = orgs?.filter((o) => o.role === "owner" || o.role === "admin") ?? [];
  const approvalIds = new Set(manageable.map((o) => o.id));
  const choices = workspaceChoices(orgs ?? []).filter((o) => approvalIds.has(o.id));
  const firstChoice = choices[0];
  const org = choices.find((o) => o.id === (chosenOrgId ?? orgId));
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
      else setNote("That did not work. Try again.");
      setBusy(false);
    }
  }

  const workspacePicker = choices.length > 1 && org && (
    <div className="mt-6">
      <label htmlFor="connect-workspace" className="mb-1.5 block text-[13px] text-muted-foreground">
        Workspace
      </label>
      <Dropdown
        id="connect-workspace"
        value={org.id}
        disabled={busy}
        onChange={setChosenOrgId}
        options={choices.map((o) => ({ value: o.id, label: o.name }))}
        showFullOptions
        triggerClassName="h-11"
      />
    </div>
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
          ) : app === undefined || props.signingIn || (accessToken && !orgs && !note) ? (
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
          ) : !orgs ? (
            <p role="alert" className="text-sm text-destructive">
              {note}
            </p>
          ) : org ? (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">
                Let {app} work in {org.name}?
              </h1>
              <p className="mt-2 text-sm text-muted-foreground">You can disconnect it in Settings at any time.</p>
              {workspacePicker}
              <RadioGroup
                aria-label="Access"
                value={access}
                onValueChange={(next) => setAccess(next as Access)}
                inert={busy}
                className={`mt-8 w-full ${busy ? "opacity-60" : ""}`}
              >
                {CHOICES.map((choice, index) => (
                  <RadioItem key={choice.value} index={index} value={choice.value} label={`${choice.label}. ${choice.detail}`} className="min-h-11 text-foreground" />
                ))}
              </RadioGroup>
              {note && (
                <p role="alert" className="mt-4 text-sm text-destructive">
                  {note}
                </p>
              )}
              <div className="mt-6 flex flex-wrap gap-2">
                <Button disabled={busy} onClick={() => void allow()}>
                  {busy ? "Connecting" : "Allow"}
                </Button>
                {choices.length < orgs.length && (
                  <Button variant="ghost" disabled={busy} onClick={() => leaveTo("continue")}>
                    Use existing access
                  </Button>
                )}
                <Button variant="ghost" disabled={busy} onClick={() => leaveTo("deny")}>
                  Not now
                </Button>
              </div>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                {app} wants to work in Papa.
              </h1>
              <p className="mt-2 text-sm text-muted-foreground">
                Continue if an Owner or Admin has already approved this app. It can only use workspaces where it has access.
              </p>
              <div className="mt-6 flex flex-wrap gap-2">
                <Button onClick={() => leaveTo("continue")}>Continue</Button>
                {firstChoice && (
                  <Button variant="ghost" onClick={() => setChosenOrgId(firstChoice.id)}>
                    Approve a workspace
                  </Button>
                )}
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
