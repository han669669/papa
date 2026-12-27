import type { ShareDecisionInput, OrgRole, ApprovalState, BriefIdea, CampaignStatus, ChangeCategory, ChangePoint, ChangeRequestStatus, CopyCase, Look, ProductionState, QaStatus, RejectKind, TargetMarket, Treatment, UpdateBrandInput } from "@papa/domain";
import type { BrandRoom, BriefRoom, ChangePreview, HousePlan, PlanState, PlanTarget } from "./plan-summary.js";

export interface AuditEvent {
  id: string;
  action: string;
  targetType: string;
  targetId: string;
  outcome?: string;
  metadata?: { shareLabel?: unknown; actorSub?: unknown; aiAppName?: unknown };
  createdAt: string;
}

/** What a refinement round leaves on an ad, and for a final, the draft and the round it was made from. */
export interface RefinedCreative {
  sourceDraftId: string | null;
  sourceRound: number | null;
  refinementRound: number;
  previousMediaKey: string | null;
  refinedScene: string | null;
  refinedHeadline: string | null;
  refinedSubline: string | null;
  /** On a draft: its number in the brief from 1, and its idea (from 0) with that idea's scene and words. */
  draftNumber?: number | null;
  ideaIndex?: number | null;
  ideaScene?: string | null;
  ideaHeadline?: string | null;
  ideaSubline?: string | null;
  ideaHeadlineCase?: CopyCase;
  ideaSublineCase?: CopyCase;
  ideaAccentWord?: string | null;
  ideaAccentColour?: string | null;
  /** The image's key. None: the draft has no image yet (a spare, or one not rendered). */
  mediaKey?: string | null;
}

/** One point a person asked to change on one ad. */
export interface ChangeRequest {
  id: string;
  creativeId: string;
  category: ChangeCategory;
  note: string | null;
  status: ChangeRequestStatus;
  /** "review_link": a client asked, and actor is the name of the link. */
  source: "workspace" | "review_link";
  actor: string;
  createdAt: string;
}

export interface Campaign {
  id: string;
  brandId: string;
  productId: string;
  name: string;
  targetMarket: TargetMarket;
  status: CampaignStatus;
}

/**
 * Browser OAuth 2.1 Authorization Code + PKCE (S256) client and typed REST client for Papa.
 * Reads configuration exclusively from Vite env vars (never hardcodes live endpoints or IDs).
 */

export interface LiveAuthConfig {
  apiUrl: string;
  cognitoDomain: string;
  clientId: string;
}

/** Switches a lost authenticator app off with one recovery code. Needs no sign-in. Answers the HTTP status. */
export async function recoverLostAuthenticator(config: LiveAuthConfig, email: string, code: string): Promise<number> {
  const res = await fetch(`${config.apiUrl}/v1/mfa/recover`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code }),
  });
  return res.status;
}

/** Asks for a link by email that switches off an app the person never added. Needs no sign-in. Answers the HTTP status. */
export async function askForUndoLink(config: LiveAuthConfig, email: string): Promise<number> {
  const res = await fetch(`${config.apiUrl}/v1/mfa/undo-link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  return res.status;
}

/** Uses a "This was not me" link. Needs no sign-in. `newPasswordAsked` is false when the person must reset the password themself. */
export async function undoAuthenticator(config: LiveAuthConfig, token: string): Promise<{ status: number; newPasswordAsked: boolean }> {
  const res = await fetch(`${config.apiUrl}/v1/mfa/undo`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const body = (await res.json().catch(() => ({}))) as { newPasswordAsked?: boolean };
  return { status: res.status, newPasswordAsked: body.newPasswordAsked === true };
}

/** The refusal an Owner or Admin gets on a device they have not proved from their inbox. */
export const EMAIL_CODE_REQUIRED = "email_code_required";
/** The app is on but no recovery code is left: the person makes new ones before the next sensitive act. */
export const RECOVERY_CODES_REQUIRED = "recovery_codes_required";
export const RECOVERY_CODES_REQUIRED_EVENT = "papa:recovery-codes-required";
/** Sent when a change is refused because of the brands of the plan, or because the workspace is read-only (its plan ended, or a payment is in dispute). Its `detail` is the API's `error` value and the mark of the sign-in the request was made with. */
export const BRAND_HOLD_EVENT = "papa:brand-hold";

let lastSignIn: { token: string; mark: string } | null = null;
/**
 * A name for a sign-in that says nothing of its token. Only the last token asked for is kept, so a token
 * that is no longer used is not held: two askings with the same token in a row give the same mark, and
 * any other token gives a new one.
 */
export function signInMark(token: string): string {
  if (lastSignIn?.token !== token) lastSignIn = { token, mark: crypto.randomUUID() };
  return lastSignIn.mark;
}

/** Lets the signed-in person change their own sign-in settings. The authenticator app set-up needs it. */
export const SIGN_IN_SETTINGS_SCOPE = "aws.cognito.signin.user.admin";
export const ACCOUNT_RETURN_KEY = "papa.account.return";
const UPGRADE_KEY = "papa.upgrade";

const TOKEN_STORAGE_KEY = "papa.auth.access_token";
const PKCE_VERIFIER_KEY = "papa.auth.pkce_verifier";
const PKCE_STATE_KEY = "papa.auth.pkce_state";

export const SITE_URL = import.meta.env?.VITE_PAPA_SITE_URL?.trim().replace(/\/+$/, "") || "https://heypapa.pro";

export function readLiveAuthConfig(): LiveAuthConfig | null {
  const env = import.meta.env ?? {};
  const apiUrl = env.VITE_PAPA_API_URL?.trim().replace(/\/+$/, "");
  const cognitoDomain = env.VITE_PAPA_COGNITO_DOMAIN?.trim().replace(/\/+$/, "");
  const clientId = env.VITE_PAPA_COGNITO_CLIENT_ID?.trim();
  if (!apiUrl || !cognitoDomain || !clientId) return null;
  return { apiUrl, cognitoDomain, clientId };
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function generateRandomUrlSafe(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return base64UrlEncode(new Uint8Array(digest));
}

const SIGNED_IN_COOKIE = "papa_signed_in";

/**
 * Tells the site, on the parent address of this workspace, that a person is signed in here, so its "Sign in" reads
 * "Open workspace". The mark is the figure 1 and nothing else: no token, no name. It ends with the sign-in itself.
 * A workspace with no "app." address (a local or a bare test address) shares no parent with a site and sets nothing.
 */
function markSignedIn(accessToken: string | null): void {
  try {
    const host = window.location.hostname;
    if (!host.startsWith("app.") || window.location.protocol !== "https:") return;
    let seconds = 0;
    if (accessToken) {
      const part = accessToken.split(".")[1] ?? "";
      const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: number };
      seconds = Math.max(0, Math.floor((claims.exp ?? 0) - Date.now() / 1000));
    }
    document.cookie = `${SIGNED_IN_COOKIE}=${seconds > 0 ? "1" : ""}; Domain=${host.slice(4)}; Path=/; Max-Age=${seconds}; Secure; SameSite=Lax`;
  } catch {
    // The mark only changes a label on the site: without it the site says "Sign in", which still works.
  }
}

/**
 * Sets the site's mark from the sign-in this tab holds, when the mark is missing. A mark that is there stays: another
 * tab may hold a newer sign-in, and this tab's older one must not cut that mark short.
 */
export function refreshSignedInMark(): void {
  const token = getStoredAccessToken();
  let marked = false;
  try {
    marked = new RegExp(`(?:^|; )${SIGNED_IN_COOKIE}=1(?:;|$)`).test(document.cookie);
  } catch {
    // No cookie access: markSignedIn does nothing either.
  }
  if (token && !marked) markSignedIn(token);
}

export function getStoredAccessToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearStoredAccessToken(): void {
  try {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(PKCE_VERIFIER_KEY);
    sessionStorage.removeItem(PKCE_STATE_KEY);
    sessionStorage.removeItem(ACCOUNT_RETURN_KEY);
    sessionStorage.removeItem(UPGRADE_KEY);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  markSignedIn(null);
}

/** Ends the sign-in service's own session too. Without this, "Sign in" would return the same account with no prompt. */
export function endCognitoSession(config: LiveAuthConfig): void {
  const params = new URLSearchParams({ client_id: config.clientId, logout_uri: `${window.location.origin}/` });
  window.location.assign(`${config.cognitoDomain}/logout?${params.toString()}`);
}

/**
 * Starts the sign-in. `forSignInSettings` asks for one more permission, used by the authenticator app
 * and Account: an everyday token must not be able to change the person's sign-in.
 */
export async function startCognitoPkceLogin(config: LiveAuthConfig, opts: { forSignInSettings?: boolean; forAccount?: boolean; screen?: "signup" } = {}): Promise<void> {
  const verifier = generateRandomUrlSafe(32);
  const state = generateRandomUrlSafe(16);
  const challenge = await sha256Base64Url(verifier);
  sessionStorage.setItem(PKCE_VERIFIER_KEY, verifier);
  sessionStorage.setItem(PKCE_STATE_KEY, state);
  if (!opts.forAccount) sessionStorage.removeItem(ACCOUNT_RETURN_KEY);

  const redirectUri = `${window.location.origin}/auth/callback`;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: opts.forSignInSettings || opts.forAccount ? `openid email papa/org ${SIGN_IN_SETTINGS_SCOPE}` : "openid email papa/org",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (opts.forAccount) params.set("prompt", "login");
  const endpoint = opts.screen === "signup" ? "/signup" : "/oauth2/authorize";
  window.location.assign(`${config.cognitoDomain}${endpoint}?${params.toString()}`);
}

export async function completeCognitoPkceCallback(config: LiveAuthConfig): Promise<string | null> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return getStoredAccessToken();

  const expectedState = sessionStorage.getItem(PKCE_STATE_KEY);
  const verifier = sessionStorage.getItem(PKCE_VERIFIER_KEY);
  sessionStorage.removeItem(PKCE_STATE_KEY);
  sessionStorage.removeItem(PKCE_VERIFIER_KEY);

  // Strip OAuth callback parameters from the browser address bar immediately.
  url.searchParams.delete("code");
  url.searchParams.delete("state");
  url.pathname = "/";
  window.history.replaceState({}, document.title, url.toString());

  if (!expectedState || expectedState !== state || !verifier) {
    return null;
  }

  const redirectUri = `${window.location.origin}/auth/callback`;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });

  const res = await fetch(`${config.cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    // With no answer, the person gets Sign in again and does not wait for ever.
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  const payload = (await res.json()) as { access_token?: string };
  if (!payload.access_token) return null;
  sessionStorage.setItem(TOKEN_STORAGE_KEY, payload.access_token);
  markSignedIn(payload.access_token);
  return payload.access_token;
}

/** One deleted brand, product or ad, as the list of deleted items names it. */
export interface DeletedItem {
  id: string;
  kind: "brand" | "product" | "creative";
  itemId: string;
  label: string;
  deletedAt: string;
  removeAfter: string;
}

/** One draft of a new brief, as the API returns it. */
export type CreatedDraft = {
  id: string;
  batchId: string;
  stage: "draft";
  treatment: Treatment;
  width: number;
  height: number;
  productionState: ProductionState;
  qaStatus: QaStatus;
  approvalState: ApprovalState;
  approvalNote?: string | null;
} & RefinedCreative;

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    /** The API's machine-readable `error` value, when the response had one. */
    readonly code?: string,
  ) {
    super(`API request failed (${status})`);
  }
}

export type BrandSelection = { allBrands: boolean; brandIds: string[] };
export type MemberRole = OrgRole;
export type ReviewAd = {
  id: string;
  batchId: string;
  brandId: string;
  briefTitle: string;
  stage: "draft" | "final";
  approvalState: ApprovalState;
  imageVersion: string;
  imageUrl: string;
  canApprove: boolean;
};

/** An invite link is /invite/<token>. The token waits here through sign-in, in this tab only. */
const INVITE_KEY = "papa_invite_token";
// A browser can block storage or have it full. Then the value is absent, and the app still starts.
function storageGet(store: () => Storage, key: string): string | null {
  try {
    return store().getItem(key);
  } catch {
    return null;
  }
}
function storageSet(store: () => Storage, key: string, value: string | null): void {
  try {
    if (value === null) store().removeItem(key);
    else store().setItem(key, value);
  } catch {
    // Nothing to do: the value is a convenience.
  }
}
const tabStore = () => sessionStorage;
const browserStore = () => localStorage;

/** Keep only the chosen plan in this tab. A return from Stripe always needs a fresh quote. */
export function rememberUpgrade(choice: (PlanTarget & { orgId: string }) | null): void {
  storageSet(tabStore, UPGRADE_KEY, choice ? JSON.stringify(choice) : null);
}

export function storedUpgrade(): string | null {
  return storageGet(tabStore, UPGRADE_KEY);
}

export function rememberInviteToken(token: string): void {
  storageSet(tabStore, INVITE_KEY, token);
}
export function hasInviteToken(): boolean {
  return storageGet(tabStore, INVITE_KEY) !== null;
}
export function readInviteToken(): string | null {
  return storageGet(tabStore, INVITE_KEY);
}
export function forgetInviteToken(): void {
  storageSet(tabStore, INVITE_KEY, null);
}

/** The request of an AI app that waits for an answer on the approval screen. It lasts through the sign-in, in this tab. */
const CONNECT_KEY = "papa_connect_request";
export function rememberConnectRequest(request: string): void {
  storageSet(tabStore, CONNECT_KEY, request);
}
export function readConnectRequest(): string | null {
  return storageGet(tabStore, CONNECT_KEY);
}
export function forgetConnectRequest(): void {
  storageSet(tabStore, CONNECT_KEY, null);
}

/** A single-use key setup link opened from an AI app. Leaves the address bar at once and waits through sign-in. */
const KEY_SETUP_KEY = "papa_key_setup_token";
export function rememberKeySetupToken(token: string): void {
  storageSet(tabStore, KEY_SETUP_KEY, token);
}
export function hasKeySetupToken(): boolean {
  return storageGet(tabStore, KEY_SETUP_KEY) !== null;
}
export function readKeySetupToken(): string | null {
  return storageGet(tabStore, KEY_SETUP_KEY);
}
export function forgetKeySetupToken(): void {
  storageSet(tabStore, KEY_SETUP_KEY, null);
}
/**
 * The client link of the AI app that made this request. Null when the request is too old or is not ours.
 * It throws when the answer did not come, so the screen can offer another try and keep the request.
 */
export async function readAiAppRequest(config: LiveAuthConfig, request: string): Promise<string | null> {
  const send = () => fetch(`${config.apiUrl}/oauth/request?${new URLSearchParams({ request })}`);
  let res = await send();
  for (const waitMs of [300, 900]) {
    if (res.status !== 429 && res.status !== 503) break;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    res = await send();
  }
  if (res.status === 400) return null;
  if (!res.ok) throw new Error(`request -> ${res.status}`);
  const body = (await res.json()) as { clientLink?: unknown };
  return typeof body.clientLink === "string" ? body.clientLink : null;
}

/** Keep tabs independent. The browser preference is only a hint for a new tab. */
const ORG_KEY = "papa_active_org";
export function rememberOrgId(orgId: string): void {
  storageSet(tabStore, ORG_KEY, orgId);
  storageSet(browserStore, ORG_KEY, orgId);
}

export function openingOrgId(orgs: { id: string }[], joinedOrgId?: string): string | undefined {
  const wanted = joinedOrgId ?? storageGet(tabStore, ORG_KEY) ?? storageGet(browserStore, ORG_KEY);
  return orgs.find((org) => org.id === wanted)?.id ?? orgs[0]?.id;
}

/** New workspaces often share the default name. Use the unique slug to tell them apart. */
export function workspaceChoices(orgs: { id: string; name: string; slug: string }[]) {
  const counts = new Map<string, number>();
  for (const { name } of orgs) counts.set(name, (counts.get(name) ?? 0) + 1);
  return orgs.map(({ id, name, slug }) => ({
    id,
    name: counts.get(name) === 1 ? name : `${name} (${slug})`,
  }));
}

/** Invalidate requests before navigating. A fresh document resets every form, modal and workspace list. */
export function reloadWorkspace(session: { current: number }, orgId?: string): void {
  session.current++;
  if (orgId) rememberOrgId(orgId);
  window.location.reload();
}

/**
 * The secret of a device the person proved with a code from their inbox. The server keeps only its hash, bound to
 * the person, and ends it after 30 days. It stays through a sign-out: that is what "remembered" means.
 * It is no sign-in: alone it opens nothing, and with a sign-in it only skips the email code.
 */
const DEVICE_KEY = "papa_device";
/** This tab's copy: a browser that refuses to store still gets through the act it was asked a code for. */
let tabDeviceToken: string | null = null;
function readDeviceToken(): string | null {
  return storageGet(browserStore, DEVICE_KEY) ?? tabDeviceToken;
}
function keepDeviceToken(token: string | null): void {
  tabDeviceToken = token;
  storageSet(browserStore, DEVICE_KEY, token);
}

/** Asks the person for the code from their inbox. True once the device is proved. */
export type DeviceProver = (api: PapaApiClient) => Promise<boolean>;
let deviceProver: DeviceProver | null = null;
let proving: Promise<boolean> | null = null;
export function setDeviceProver(prover: DeviceProver | null): void {
  deviceProver = prover;
}

export class PapaApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly accessToken: string,
  ) {}

  review(orgId: string) {
    return this.request<{ brands: { id: string; name: string }[]; creatives: ReviewAd[] }>(`/v1/orgs/${orgId}/review`);
  }

  decideReview(orgId: string, creativeId: string, decision: ShareDecisionInput) {
    return this.request<{ creative: Pick<ReviewAd, "id" | "approvalState"> }>(`/v1/orgs/${orgId}/review/${creativeId}/decision`, {
      method: "POST", body: JSON.stringify(decision),
    });
  }

  /** The plan of a workspace and its state, or null when it has none. */
  getBilling(orgId: string) {
    return this.request<{ billing: PlanState | null; house: HousePlan | null; locked: boolean; readOnly?: boolean; disputed?: boolean; trial: boolean; brands?: BrandRoom; briefs: BriefRoom }>(`/v1/orgs/${orgId}/billing`);
  }

  /** The Owner's pick: these brands stay open and every other brand of the workspace is paused. */
  setOpenBrands(orgId: string, open: string[]) {
    return this.request<{ brands: BrandRoom }>(`/v1/orgs/${orgId}/billing/brands`, { method: "PUT", body: JSON.stringify({ open }) });
  }

  /** The address of Stripe's Checkout for this plan. Owner only, with the email code. It gives no plan. */
  startCheckout(orgId: string, plan: "solo" | "team" | "agency") {
    return this.request<{ url: string }>(`/v1/orgs/${orgId}/billing/checkout`, { method: "POST", body: JSON.stringify({ plan }) });
  }

  /** The address of Stripe's own page for card, invoices and cancel. Owner only, with the email code. */
  openBillingPortal(orgId: string) {
    return this.request<{ url: string }>(`/v1/orgs/${orgId}/billing/portal`, { method: "POST" });
  }

  /** Stripe's amount and date for a change of plan. Owner only. It changes nothing. */
  previewPlanChange(orgId: string, target: PlanTarget) {
    return this.request<ChangePreview>(`/v1/orgs/${orgId}/billing/change/preview`, { method: "POST", body: JSON.stringify(target) });
  }

  /** Makes the change for the amount the preview showed. `billing` is not there when Stripe's message still has to bring the state. */
  changePlan(orgId: string, target: PlanTarget, shown: ChangePreview) {
    const { when, amount, prorationDate, at, paymentMethodToken } = shown;
    return this.request<{ billing?: PlanState | null; confirming?: boolean }>(`/v1/orgs/${orgId}/billing/change`, {
      method: "POST",
      body: JSON.stringify({ ...target, when, amount, prorationDate, at, paymentMethodToken }),
    });
  }

  /** Undoes a change that waits for the end of the paid month. */
  undoPlanChange(orgId: string) {
    return this.request<{ billing?: PlanState | null; confirming?: boolean }>(`/v1/orgs/${orgId}/billing/change/undo`, { method: "POST" });
  }

  /** `firstRead` adds one more try after a server fault. It says whether the answer is still wanted. */
  private async request<T>(path: string, init: RequestInit = {}, firstRead?: () => boolean): Promise<T> {
    const send = () =>
      fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${this.accessToken}`,
          ...(readDeviceToken() ? { "x-papa-device": readDeviceToken()! } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
    let res = await send();
    // A read is safe to repeat. The gateway answers 429 or 503 when it is briefly out of capacity.
    const isRead = (init.method ?? "GET") === "GET";
    let faultTries = firstRead ? 1 : 0;
    for (const waitMs of [300, 900]) {
      if (!isRead) break;
      if (res.status === 429 || res.status === 503) await new Promise((resolve) => setTimeout(resolve, waitMs));
      else if (![500, 502, 504].includes(res.status) || faultTries-- === 0) break;
      if (firstRead && !firstRead()) break;
      res = await send();
    }
    if (!res.ok) {
      let body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      // The act waits for the code from the inbox, then goes on by itself. Nothing was written by the refused try.
      if (res.status === 403 && body?.error === EMAIL_CODE_REQUIRED && deviceProver && !path.startsWith("/v1/security/")) {
        // Acts refused in the same moment share one question.
        proving ??= deviceProver(this).finally(() => {
          proving = null;
        });
        if (await proving) {
          res = await send();
          if (res.ok) return (await res.json()) as T;
          body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        }
      }
      // Any request can meet this (a role can change mid-session), so the app hears it in one place.
      if (res.status === 403 && body?.error === RECOVERY_CODES_REQUIRED) window.dispatchEvent(new Event(RECOVERY_CODES_REQUIRED_EVENT));
      // Any change can meet this, so the app says why in one place.
      const held =
        (res.status === 409 && (body?.error === "brands_over_limit" || body?.error === "brand_paused")) ||
        // Read-only: the plan of the workspace ended, or a payment of it is in dispute. A client is told only that it is for viewing.
        (res.status === 402 && (body?.error === "plan_ended" || body?.error === "payment_disputed")) ||
        (res.status === 403 && body?.error === "view_only");
      if (held) {
        window.dispatchEvent(new CustomEvent(BRAND_HOLD_EVENT, { detail: { error: body?.error, signIn: signInMark(this.accessToken) } }));
      }
      throw new ApiRequestError(res.status, typeof body?.error === "string" ? body.error : undefined);
    }
    return (await res.json()) as T;
  }

  /**
   * The first read of a visit can run out of time while the database wakes, so it passes `firstRead` and is asked once
   * more before the person is signed out. One read makes three requests at most.
   */
  listOrgs(firstRead?: () => boolean) {
    return this.request<{
      accountEmail?: string;
      orgs: Array<{ id: string; name: string; slug: string; role: MemberRole }>;
      closed?: Array<{ id: string; name: string; slug: string; removeAfter: string }>;
    }>("/v1/orgs", {}, firstRead);
  }

  /** Deletes a workspace: closed at once, kept for 30 days. */
  closeOrg(orgId: string, confirmSlug: string) {
    return this.request<{ ok: true; removeAfter: string }>(`/v1/orgs/${orgId}`, { method: "DELETE", body: JSON.stringify({ confirmSlug }) });
  }

  /** Deletes one brand, product or ad: hidden at once, kept for 30 days. */
  deleteItem(orgId: string, kind: "brand" | "product" | "creative", itemId: string) {
    const path = { brand: "brands", product: "products", creative: "creatives" }[kind];
    return this.request<{ deleted: DeletedItem }>(`/v1/orgs/${orgId}/${path}/${itemId}`, { method: "DELETE" });
  }

  listDeletedItems(orgId: string) {
    return this.request<{ deleted: DeletedItem[]; truncated: boolean }>(`/v1/orgs/${orgId}/deleted`);
  }

  restoreDeletedItem(orgId: string, deletedId: string) {
    return this.request<{ restored: DeletedItem }>(`/v1/orgs/${orgId}/deleted/${deletedId}/restore`, { method: "POST" });
  }

  restoreOrg(orgId: string) {
    return this.request<{ ok: true }>(`/v1/orgs/${orgId}/restore`, { method: "POST" });
  }

  /** Removes a deleted workspace for good, before its 30 days end. */
  removeClosedOrg(orgId: string, confirmSlug: string) {
    return this.request<{ ok: true }>(`/v1/orgs/${orgId}/closed`, { method: "DELETE", body: JSON.stringify({ confirmSlug }) });
  }

  createOrg(name: string, slug: string) {
    return this.request<{ org: { id: string; name: string; slug: string; role: MemberRole } }>("/v1/orgs", {
      method: "POST",
      body: JSON.stringify({ name, slug }),
    });
  }

  listBrands(orgId: string) {
    return this.request<{ allBrands: boolean; brands: Array<{ id: string; name: string; slug: string; fontFamily?: string | null; accentColour?: string | null; noLogo?: boolean; excludedPhrases?: string[]; pausedAt?: string | null }> }>(
      `/v1/orgs/${orgId}/brands`,
    );
  }

  updateBrand(orgId: string, brandId: string, input: UpdateBrandInput) {
    return this.request<{ brand: { id: string; name: string; slug: string; fontFamily: string | null; accentColour: string | null; noLogo: boolean; excludedPhrases: string[] } }>(
      `/v1/orgs/${orgId}/brands/${brandId}`,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  createBrand(orgId: string, name: string, slug: string) {
    return this.request<{ brand: { id: string; name: string; slug: string } }>(`/v1/orgs/${orgId}/brands`, {
      method: "POST",
      body: JSON.stringify({ name, slug }),
    });
  }

  listProducts(orgId: string) {
    return this.request<{
      products: Array<{ id: string; brandId: string; name: string; productUrl?: string | null; labelText?: string | null }>;
    }>(`/v1/orgs/${orgId}/products`);
  }

  /** Saves the words on the product's front label, line by line; null clears them. */
  updateProductLabel(orgId: string, productId: string, labelText: string | null) {
    return this.request<{ product: { id: string; labelText: string | null } }>(`/v1/orgs/${orgId}/products/${productId}`, {
      method: "PATCH",
      body: JSON.stringify({ labelText }),
    });
  }

  createProduct(orgId: string, brandId: string, name: string, slug: string) {
    return this.request<{ product: { id: string; brandId: string; name: string; productUrl?: string | null } }>(
      `/v1/orgs/${orgId}/products`,
      { method: "POST", body: JSON.stringify({ brandId, name, slug }) },
    );
  }

  listFacts(orgId: string, brandId: string) {
    return this.request<{
      facts: Array<{ id: string; brandId: string; claim: string; sourceUrl?: string | null; verified: boolean }>;
    }>(`/v1/orgs/${orgId}/brands/${brandId}/facts`);
  }

  addFact(orgId: string, brandId: string, claim: string, sourceUrl?: string) {
    return this.request<{
      fact: { id: string; brandId: string; claim: string; sourceUrl?: string | null; verified: boolean };
    }>(`/v1/orgs/${orgId}/brands/${brandId}/facts`, {
      method: "POST",
      body: JSON.stringify({ claim, ...(sourceUrl ? { sourceUrl } : {}) }),
    });
  }

  listCampaigns(orgId: string) {
    return this.request<{ campaigns: Campaign[] }>(`/v1/orgs/${orgId}/campaigns`);
  }

  createCampaign(
    orgId: string,
    input: { id: string; brandId: string; productId: string; name: string; targetMarket: TargetMarket },
  ) {
    return this.request<{ campaign: Campaign }>(`/v1/orgs/${orgId}/campaigns`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  listBatches(orgId: string) {
    return this.request<{
      batches: Array<{
        id: string;
        brandId: string;
        title: string;
        treatment: "wild" | "headline";
        prompt: string;
        headline: string | null;
        subline: string | null;
      }>;
    }>(`/v1/orgs/${orgId}/batches`);
  }

  listCreatives(orgId: string) {
    return this.request<{
      creatives: Array<{
        id: string;
        batchId: string;
        stage: "draft" | "final";
        treatment: Treatment;
        width: number;
        height: number;
        productionState: ProductionState;
        qaStatus: QaStatus;
        approvalState: ApprovalState;
        approvalNote?: string | null;
        rejectKinds?: string[];
        failureReason?: string | null;
        createdAt?: string;
      } & RefinedCreative>;
    }>(`/v1/orgs/${orgId}/creatives`);
  }

  createBatch(
    orgId: string,
    input: {
      brandId: string;
      productId: string;
      treatment: Treatment;
      title: string;
      headline?: string;
      ideas?: BriefIdea[];
      prompt: string;
      look?: Look;
      campaignId?: string;
      /** 2, 6 or 10. With none, the brief makes 2 drafts. */
      draftCount?: 2 | 6 | 10;
    },
  ) {
    return this.request<{
      batch: { id: string; title: string; treatment: Treatment; prompt: string; headline: string | null; subline: string | null };
      /** Every draft of the brief, in order. No image is made yet. */
      drafts: CreatedDraft[];
      /** @deprecated The first draft, from before a brief made several. Use `drafts`. */
      draft: CreatedDraft;
    }>(`/v1/orgs/${orgId}/batches`, { method: "POST", body: JSON.stringify(input) });
  }

  queueRender(orgId: string, creativeId: string) {
    return this.request<{ job: { id: string; status: string } }>(
      `/v1/orgs/${orgId}/creatives/${creativeId}/render`,
      { method: "POST" },
    );
  }

  /** "previous" is the image before the refinement round. */
  getCreativeMedia(orgId: string, creativeId: string, version: "current" | "previous" = "current") {
    return this.request<{ url: string; mediaKey: string; expiresInSeconds: number }>(
      `/v1/orgs/${orgId}/creatives/${creativeId}/media${version === "previous" ? "?version=previous" : ""}`,
    );
  }

  /** One refinement round on a draft: the revised scene or words, and the open change requests it answers. */
  refineCreative(
    orgId: string,
    creativeId: string,
    input: { scene?: string; headline?: string; subline?: string; changeRequestIds: string[] },
  ) {
    return this.request<{ job: { id: string }; creative: { id: string; productionState: ProductionState } & RefinedCreative }>(
      `/v1/orgs/${orgId}/creatives/${creativeId}/refine`,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  setApproval(
    orgId: string,
    creativeId: string,
    approvalState: "approved" | "changes_requested" | "rejected" | "pending",
    reviewedMediaKey?: string,
    ask?: { note?: string; changes?: ChangePoint[]; rejectKinds?: RejectKind[] },
  ) {
    return this.request<{
      creative: {
        id: string;
        productionState: ProductionState;
        qaStatus: QaStatus;
        approvalState: ApprovalState;
        approvalNote?: string | null;
        rejectKinds?: string[];
      };
    }>(`/v1/orgs/${orgId}/creatives/${creativeId}/approval`, {
      method: "POST",
      body: JSON.stringify({ approvalState, reviewedMediaKey, ...ask }),
    });
  }

  listChangeRequests(orgId: string, creativeId: string) {
    return this.request<{ changeRequests: ChangeRequest[] }>(
      `/v1/orgs/${orgId}/change-requests?creativeId=${encodeURIComponent(creativeId)}`,
    );
  }

  resolveChangeRequest(orgId: string, changeRequestId: string, status: ChangeRequestStatus) {
    return this.request<{ changeRequest: ChangeRequest }>(`/v1/orgs/${orgId}/change-requests/${changeRequestId}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    });
  }

  promoteFinal(orgId: string, creativeId: string) {
    return this.request<{
      creative: {
        id: string;
        batchId: string;
        stage: "final";
        treatment: Treatment;
        width: number;
        height: number;
        productionState: ProductionState;
        qaStatus: QaStatus;
        approvalState: ApprovalState;
        approvalNote?: string | null;
        sourceDraftId: string | null;
        sourceRound: number | null;
      };
    }>(`/v1/orgs/${orgId}/creatives/${creativeId}/promote-final`, { method: "POST" });
  }

  listByok(orgId: string) {
    return this.request<{ providers: Array<{ provider: "parallel" | "fal"; keyHint: string; updatedAt: string }> }>(
      `/v1/orgs/${orgId}/byok`,
    );
  }

  saveByok(orgId: string, provider: "parallel" | "fal", apiKey: string) {
    return this.request<{ credential: { provider: "parallel" | "fal"; keyHint: string; updatedAt: string } }>(
      `/v1/orgs/${orgId}/byok/${provider}`,
      { method: "PUT", body: JSON.stringify({ apiKey }) },
    );
  }

  resolveKeySetupLink(token: string) {
    return this.request<{ orgId: string; provider: "parallel" | "fal"; expiresAt: string }>(
      "/v1/key-setup/resolve",
      { method: "POST", body: JSON.stringify({ token }) },
    );
  }

  consumeKeySetupLink(token: string, provider: "parallel" | "fal", apiKey: string) {
    return this.request<{ credential: { provider: "parallel" | "fal"; keyHint: string; updatedAt: string }; orgId: string }>(
      "/v1/key-setup/consume",
      { method: "POST", body: JSON.stringify({ token, provider, apiKey }) },
    );
  }

  deleteByok(orgId: string, provider: "parallel" | "fal") {
    return this.request<{ ok: true }>(`/v1/orgs/${orgId}/byok/${provider}`, { method: "DELETE" });
  }

  listGrants(orgId: string) {
    return this.request<{
      grants: Array<{
        id: string;
        clientIdUrl: string;
        scopeMode: "owner_equivalent" | "read_only";
        status: "active" | "revoked";
      }>;
    }>(`/v1/orgs/${orgId}/agent-grants`);
  }

  createGrant(orgId: string, clientIdUrl: string, scopeMode: "owner_equivalent" | "read_only") {
    return this.request<{
      grant: {
        id: string;
        clientIdUrl: string;
        scopeMode: "owner_equivalent" | "read_only";
        status: "active" | "revoked";
      };
    }>(`/v1/orgs/${orgId}/agent-grants`, {
      method: "POST",
      body: JSON.stringify({ clientIdUrl, scopeMode }),
    });
  }

  /** Allows the AI app that made this request to work in the workspace. */
  approveAgent(orgId: string, request: string, scopeMode: "owner_equivalent" | "read_only") {
    return this.request<{ grant: { id: string } }>(`/v1/orgs/${orgId}/agent-grants/approve`, {
      method: "POST",
      body: JSON.stringify({ request, scopeMode }),
    });
  }

  revokeGrant(orgId: string, grantId: string) {
    return this.request<{ grant: { id: string; status: "revoked" } }>(
      `/v1/orgs/${orgId}/agent-grants/${grantId}/revoke`,
      { method: "POST" },
    );
  }

  listAuditEvents(orgId: string, before?: string) {
    const query = before ? `?before=${encodeURIComponent(before)}` : "";
    return this.request<{ events: AuditEvent[]; nextBefore?: string }>(`/v1/orgs/${orgId}/audit${query}`);
  }

  listVisualReferences(orgId: string, brandId: string) {
    return this.request<{
      references: Array<{
        id: string;
        brandId: string;
        productId: string | null;
        kind: "product_lock" | "packaging" | "logo" | "lifestyle" | "other";
        label: string;
        mediaKey: string;
        contentType: string;
        width: number | null;
        height: number | null;
        aspectRatio: string | null;
        status: "pending_upload" | "verified" | "rejected";
        createdAt: string;
      }>;
    }>(`/v1/orgs/${orgId}/brands/${brandId}/references`);
  }

  createVisualReference(
    orgId: string,
    brandId: string,
    input: {
      productId?: string;
      kind: "product_lock" | "packaging" | "logo" | "lifestyle" | "other";
      label: string;
      contentType: "image/png" | "image/jpeg" | "image/webp";
    },
  ) {
    return this.request<{
      reference: {
        id: string;
        brandId: string;
        productId: string | null;
        kind: "product_lock" | "packaging" | "logo" | "lifestyle" | "other";
        label: string;
        mediaKey: string;
        contentType: string;
        status: "pending_upload" | "verified" | "rejected";
      };
      uploadUrl: string | null;
    }>(`/v1/orgs/${orgId}/brands/${brandId}/references`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  verifyVisualReference(orgId: string, brandId: string, refId: string) {
    return this.request<{
      reference: {
        id: string;
        width: number | null;
        height: number | null;
        aspectRatio: string | null;
        status: "pending_upload" | "verified" | "rejected";
      };
    }>(`/v1/orgs/${orgId}/brands/${brandId}/references/${refId}/verify`, { method: "POST" });
  }

  deleteVisualReference(orgId: string, brandId: string, refId: string) {
    return this.request<{ ok: true }>(`/v1/orgs/${orgId}/brands/${brandId}/references/${refId}`, {
      method: "DELETE",
    });
  }

  searchWorkspace(orgId: string, q: string, brandId?: string) {
    const qs = new URLSearchParams({ q });
    if (brandId) qs.set("brandId", brandId);
    return this.request<{
      hits: Array<{
        entityType: string;
        entityId: string;
        brandId: string | null;
        title: string;
        snippet: string;
      }>;
      engine: string;
    }>(`/v1/orgs/${orgId}/search?${qs.toString()}`);
  }

  /** How many recovery codes the signed-in person can still use, and whether their authenticator app is on. */
  countRecoveryCodes() {
    return this.request<{ remaining: number; on: boolean }>("/v1/mfa/recovery-codes");
  }

  /** Makes ten new recovery codes and ends the old ones. They are shown once. */
  /** The first codes of an app need the code from the person's inbox; the API answers `inbox_code_required` without it. */
  makeRecoveryCodes(inboxCode?: string) {
    return this.request<{ codes: string[] }>("/v1/mfa/recovery-codes", {
      method: "POST",
      ...(inboxCode ? { body: JSON.stringify({ inboxCode }) } : {}),
    });
  }

  /** Mails six digits to the person, to prove this device before a sensitive act. */
  sendEmailCode() {
    return this.request<{ sent: true }>("/v1/security/email-code", { method: "POST" });
  }

  /** Proves this device with the six digits. The device is then remembered for 30 days. */
  async verifyEmailCode(code: string): Promise<void> {
    const res = await this.request<{ deviceToken: string }>("/v1/security/email-code/verify", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
    keepDeviceToken(res.deviceToken);
  }

  /** Every device of this person is asked for a code again. */
  async forgetDevices(): Promise<void> {
    await this.request<{ ok: true }>("/v1/security/devices", { method: "DELETE" });
    keepDeviceToken(null);
  }

  /** Mails six digits to the person's sign-in address. */
  sendInboxCode() {
    return this.request<{ sent: true }>("/v1/mfa/inbox-code", { method: "POST" });
  }

  listMembers(orgId: string) {
    return this.request<{
      members: Array<Partial<BrandSelection> & { userSub: string; email: string; role: MemberRole; isYou: boolean }>;
      invites: Array<{ id: string; email: string; role: MemberRole; expiresAt: string }>;
      yourRole: MemberRole;
    }>(`/v1/orgs/${orgId}/members`);
  }

  createInvite(orgId: string, email: string, role: MemberRole) {
    return this.request<{
      invite: { id: string; email: string; role: MemberRole; expiresAt: string };
      invitePath: string;
      /** True when Papa. sent the invite by email. */
      emailSent?: boolean;
    }>(`/v1/orgs/${orgId}/invites`, { method: "POST", body: JSON.stringify({ email, role }) });
  }

  revokeInvite(orgId: string, inviteId: string) {
    return this.request<{ invite: { id: string } }>(`/v1/orgs/${orgId}/invites/${inviteId}`, { method: "DELETE" });
  }

  syncAccountEmail() {
    return this.request<{ email: string }>("/v1/account/email", { method: "POST" });
  }

  requestDeletionCode() {
    return this.request<{ sent: true }>("/v1/account/delete", {
      method: "POST", body: JSON.stringify({ action: "send_code" }),
    });
  }

  async deleteAccount(code: string, confirmation: string) {
    const result = await this.request<{ ok: true; removalPending?: boolean }>("/v1/account/delete", {
      method: "POST", body: JSON.stringify({ action: "delete", code, confirmation }),
    });
    keepDeviceToken(null);
    return result;
  }

  requestTransferCode(orgId: string, targetUserSub: string) {
    return this.request<{ sent: true }>(`/v1/orgs/${orgId}/transfer-ownership`, {
      method: "POST", body: JSON.stringify({ action: "send_code", targetUserSub }),
    });
  }

  transferOwnership(orgId: string, targetUserSub: string, code: string, confirmation: string) {
    return this.request<{ ok: true; emailsSent: boolean }>(`/v1/orgs/${orgId}/transfer-ownership`, {
      method: "POST", body: JSON.stringify({ action: "transfer", targetUserSub, code, confirmation }),
    });
  }

  requestResetCode(orgId: string, userSub: string) {
    return this.request<{ sent: true }>(`/v1/orgs/${orgId}/members/${encodeURIComponent(userSub)}/reset-mfa`, {
      method: "POST", body: JSON.stringify({ action: "send_code" }),
    });
  }

  resetMemberMfa(orgId: string, userSub: string, code: string) {
    return this.request<{ ok: true; emailSent: boolean }>(`/v1/orgs/${orgId}/members/${encodeURIComponent(userSub)}/reset-mfa`, {
      method: "POST", body: JSON.stringify({ action: "reset", code }),
    });
  }

  setMemberBrands(orgId: string, userSub: string, selection: BrandSelection) {
    return this.request<{ member: BrandSelection }>(`/v1/orgs/${orgId}/members/${encodeURIComponent(userSub)}/brands`, {
      method: "PUT",
      body: JSON.stringify(selection),
    });
  }

  setMemberRole(orgId: string, userSub: string, role: MemberRole) {
    return this.request<{ member: { userSub: string; role: MemberRole } }>(
      `/v1/orgs/${orgId}/members/${encodeURIComponent(userSub)}`,
      { method: "PATCH", body: JSON.stringify({ role }) },
    );
  }

  removeMember(orgId: string, userSub: string) {
    return this.request<{ ok: true }>(`/v1/orgs/${orgId}/members/${encodeURIComponent(userSub)}`, { method: "DELETE" });
  }

  acceptInvite(token: string) {
    return this.request<{ orgId: string; role: MemberRole }>("/v1/invites/accept", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
  }

  listShares(orgId: string) {
    return this.request<{
      shares: Array<{
        id: string;
        label: string;
        status: "active" | "revoked";
        canApprove: boolean;
        expiresAt: string;
        /** False for a link made before Papa. kept links to copy again. */
        copyable?: boolean;
      }>;
    }>(`/v1/orgs/${orgId}/shares`);
  }

  createShare(orgId: string, batchId: string, label: string, canApprove = true) {
    return this.request<{
      share: { id: string; label: string; status: "active" | "revoked"; canApprove: boolean };
      token: string;
      reviewPath: string;
    }>(`/v1/orgs/${orgId}/shares`, {
      method: "POST",
      body: JSON.stringify({ batchId, label, canApprove }),
    });
  }

  /** The review link again. Refused (409) for a link that is off, has run out, or was not kept. */
  copyShareLink(orgId: string, shareId: string) {
    return this.request<{ token: string; reviewPath: string }>(`/v1/orgs/${orgId}/shares/${shareId}/link`);
  }

  revokeShare(orgId: string, shareId: string) {
    return this.request<{ share: { id: string; status: "revoked" } }>(
      `/v1/orgs/${orgId}/shares/${shareId}/revoke`,
      { method: "POST" },
    );
  }

  listExports(orgId: string) {
    return this.request<{
      exports: Array<{ id: string; scope: "org_snapshot" | "batch_pack"; status: string; createdAt: string }>;
    }>(`/v1/orgs/${orgId}/exports`);
  }

  createExport(orgId: string, scope: "org_snapshot" | "batch_pack", batchId?: string) {
    return this.request<{
      export: { id: string; scope: "org_snapshot" | "batch_pack"; status: string; createdAt: string };
      downloadUrl: string | null;
    }>(`/v1/orgs/${orgId}/exports`, {
      method: "POST",
      body: JSON.stringify(batchId ? { scope, batchId } : { scope }),
    });
  }

  getExportDownload(orgId: string, exportId: string) {
    return this.request<{ downloadUrl: string; expiresInSeconds: number }>(
      `/v1/orgs/${orgId}/exports/${exportId}/download`,
    );
  }
}
