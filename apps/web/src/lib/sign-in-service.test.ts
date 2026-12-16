import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changePassword, requestEmailChange, verifyEmailChange } from "./sign-in-service";
import { startCognitoPkceLogin } from "./api-client";

const origin = "https://cognito-idp.ap-southeast-2.amazonaws.com";
const token = `test.${btoa(JSON.stringify({ iss: origin + "/test" }))}.test`;

function service(type?: string) {
  const send = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json(type ? { __type: "service#" + type, message: "private detail" } : {}, { status: type ? 400 : 200 }));
  vi.stubGlobal("fetch", send);
  return send;
}

afterEach(() => vi.unstubAllGlobals());

it.each(["/oauth2/authorize", "/signup"])("binds %s to this tab's PKCE verifier and callback", async (path) => {
  const assign = vi.fn<(url: string) => void>();
  const saved = new Map<string, string>();
  vi.stubGlobal("window", { location: { origin: "https://app.example.test", assign } });
  vi.stubGlobal("sessionStorage", { setItem: saved.set.bind(saved), removeItem: saved.delete.bind(saved) });
  const config = { apiUrl: "https://api.example.test", cognitoDomain: "https://auth.example.test", clientId: "web" };
  await startCognitoPkceLogin(config, path === "/signup" ? { screen: "signup" } : undefined);
  const url = new URL(assign.mock.calls[0][0]);
  const verifier = saved.get("papa.auth.pkce_verifier")!;
  expect(verifier).toMatch(/^[\w-]{43}$/);
  expect(saved.get("papa.auth.pkce_state")).toMatch(/^[\w-]{22}$/);
  expect(url.origin + url.pathname).toBe(config.cognitoDomain + path);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: "https://app.example.test/auth/callback",
    scope: "openid email papa/org",
    state: saved.get("papa.auth.pkce_state"),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
});

describe("Account sign-in settings", () => {
  it("sends both passwords only to the issuing service and preserves spaces", async () => {
    const send = service();
    expect(await changePassword(token, " old ", " new ")).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(origin + "/", expect.objectContaining({
      method: "POST", redirect: "error",
      headers: expect.objectContaining({ "x-amz-target": "AWSCognitoIdentityProviderService.ChangePassword" }),
      body: JSON.stringify({ AccessToken: token, PreviousPassword: " old ", ProposedPassword: " new " }),
    }));
  });

  it.each([
    ["NotAuthorizedException", "current password"],
    ["InvalidPasswordException", "12 characters"],
    ["PasswordHistoryPolicyViolationException", "not used before"],
  ])("gives plain guidance for %s", async (type, help) => {
    service(type);
    const result = await changePassword(token, "old", "new");
    expect(result).toContain(help);
    expect(result).not.toContain("private detail");
  });

  it("rejects an unknown sign-in service before sending anything", async () => {
    const send = service();
    const unknown = `test.${btoa(JSON.stringify({ iss: "https://example.test" }))}.test`;
    await expect(changePassword(unknown, "old", "new")).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("requests an email update and confirms it separately, preserving a leading zero", async () => {
    const send = service();
    expect(await requestEmailChange(token, "new@example.test")).toBeUndefined();
    expect(await verifyEmailChange(token, "012345")).toBeUndefined();
    const calls = send.mock.calls.map(([, init]) => ({
      action: new Headers(init.headers).get("x-amz-target"),
      body: JSON.parse(String(init.body)),
    }));
    expect(calls).toEqual([
      { action: "AWSCognitoIdentityProviderService.UpdateUserAttributes",
        body: { AccessToken: token, UserAttributes: [{ Name: "email", Value: "new@example.test" }] } },
      { action: "AWSCognitoIdentityProviderService.VerifyUserAttribute",
        body: { AccessToken: token, AttributeName: "email", Code: "012345" } },
    ]);
  });

  it("explains when the email code could not be sent", async () => {
    service("CodeDeliveryFailureException");
    expect(await requestEmailChange(token, "new@example.test")).toBe("We could not send the code. Try again.");
  });

  it.each(["AliasExistsException", "UsernameExistsException"])("handles %s at either step", async (type) => {
    service(type);
    expect(await requestEmailChange(token, "used@example.test")).toContain("already in use");
    expect(await verifyEmailChange(token, "012345")).toContain("already in use");
  });

  it.each([["CodeMismatchException", "six digits"], ["ExpiredCodeException", "expired"]])("handles %s", async (type, message) => {
    service(type);
    expect(await verifyEmailChange(token, "012345")).toContain(message);
  });
});
