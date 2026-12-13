/** The claims of an access token. Read for display and routing only: the sign-in service checks the token itself. */
export function claimsOf(token: string): { iss?: string; scope?: string; auth_time?: number } {
  try {
    const part = token.split(".")[1] ?? "";
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return {};
  }
}

/** The sign-in service's own API, at the address that issued the token. Papa. never sees the secret. */
export async function signInService(token: string, action: string, body: Record<string, unknown>) {
  const issuer = claimsOf(token).iss;
  if (!issuer || new URL(issuer).origin !== "https://cognito-idp.ap-southeast-2.amazonaws.com") {
    throw new Error("Unknown sign-in service");
  }
  const res = await fetch(`${new URL(issuer).origin}/`, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": `AWSCognitoIdentityProviderService.${action}`,
    },
    body: JSON.stringify({ AccessToken: token, ...body }),
  });
  const json = (await res.json().catch(() => ({}))) as { SecretCode?: string; __type?: string };
  return { ok: res.ok, type: json.__type?.split("#").pop(), secret: json.SecretCode };
}

export async function changePassword(token: string, current: string, next: string) {
  const response = await signInService(token, "ChangePassword", { PreviousPassword: current, ProposedPassword: next });
  if (response.ok) return;
  if (response.type === "NotAuthorizedException") return "Check your current password. If it is correct, sign in again.";
  if (response.type === "InvalidPasswordException" || response.type === "InvalidParameterException") {
    return "Use at least 12 characters, with a capital letter, a small letter and a number.";
  }
  if (response.type === "PasswordHistoryPolicyViolationException") return "Choose a password you have not used before.";
  return "We could not change your password. Try again later.";
}

export async function requestEmailChange(token: string, email: string) {
  const response = await signInService(token, "UpdateUserAttributes", {
    UserAttributes: [{ Name: "email", Value: email }],
  });
  if (!response.ok) return emailError(response.type);
}

export async function verifyEmailChange(token: string, code: string) {
  const response = await signInService(token, "VerifyUserAttribute", { AttributeName: "email", Code: code });
  if (!response.ok) return emailError(response.type);
}

function emailError(type?: string) {
  if (type === "AliasExistsException" || type === "UsernameExistsException") return "That email address is already in use.";
  if (type === "InvalidParameterException") return "Check the email address and try again.";
  if (type === "CodeDeliveryFailureException") return "We could not send the code. Try again.";
  if (type === "CodeMismatchException") return "Check the six digits and try again.";
  if (type === "ExpiredCodeException") return "That code has expired. Ask for a new one.";
  if (type === "NotAuthorizedException") return "Sign in again to change your email.";
  return "We could not confirm the change. Try again later.";
}
