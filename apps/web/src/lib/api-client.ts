/**
 * Browser OAuth 2.1 Authorization Code + PKCE (S256) client and typed REST client for Papa.
 * Reads configuration exclusively from Vite env vars (never hardcodes live endpoints or IDs).
 */

export interface LiveAuthConfig {
  apiUrl: string;
  cognitoDomain: string;
  clientId: string;
}

const TOKEN_STORAGE_KEY = "papa.auth.access_token";
const PKCE_VERIFIER_KEY = "papa.auth.pkce_verifier";
const PKCE_STATE_KEY = "papa.auth.pkce_state";

export function readLiveAuthConfig(): LiveAuthConfig | null {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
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
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export async function startCognitoPkceLogin(config: LiveAuthConfig): Promise<void> {
  const verifier = generateRandomUrlSafe(32);
  const state = generateRandomUrlSafe(16);
  const challenge = await sha256Base64Url(verifier);
  sessionStorage.setItem(PKCE_VERIFIER_KEY, verifier);
  sessionStorage.setItem(PKCE_STATE_KEY, state);

  const redirectUri = `${window.location.origin}/auth/callback`;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: "openid email papa/org",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  window.location.assign(`${config.cognitoDomain}/oauth2/authorize?${params.toString()}`);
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
  });
  if (!res.ok) return null;
  const payload = (await res.json()) as { access_token?: string };
  if (!payload.access_token) return null;
  sessionStorage.setItem(TOKEN_STORAGE_KEY, payload.access_token);
  return payload.access_token;
}

export class PapaApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly accessToken: string,
  ) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`API request failed (${res.status})`);
    }
    return (await res.json()) as T;
  }

  listOrgs() {
    return this.request<{ orgs: Array<{ id: string; name: string; slug: string; role: string }> }>("/v1/orgs");
  }

  listShares(orgId: string) {
    return this.request<{
      shares: Array<{ id: string; label: string; status: "active" | "revoked"; expiresAt: string }>;
    }>(`/v1/orgs/${orgId}/shares`);
  }

  createShare(orgId: string, batchId: string, label: string) {
    return this.request<{
      share: { id: string; label: string; status: "active" | "revoked" };
      token: string;
      reviewPath: string;
    }>(`/v1/orgs/${orgId}/shares`, {
      method: "POST",
      body: JSON.stringify({ batchId, label }),
    });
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
