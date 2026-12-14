import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.js";
import { BillingReturnPage } from "./BillingReturnPage.js";
import { EmailCodeDialog } from "./components/EmailCodeDialog.js";
import {
  getStoredAccessToken,
  readLiveAuthConfig,
  refreshSignedInMark,
  rememberConnectRequest,
  rememberInviteToken,
  rememberKeySetupToken,
  startCognitoPkceLogin
} from "./lib/api-client.js";
import { NotMePage, RecoverPage } from "./RecoverPage.js";
import { ReviewPage } from "./ReviewPage.js";

// A client review link is /r/<token>. It needs no sign-in, so it never loads the workspace.
const reviewToken = /^\/r\/([A-Za-z0-9_-]{16,128})\/?$/.exec(window.location.pathname)?.[1];

// An invite link is /invite/<token>. The token leaves the address bar at once and is used after sign-in.
const inviteToken = /^\/invite\/(papa_inv_[A-Za-z0-9_-]{32})\/?$/.exec(window.location.pathname)?.[1];
if (inviteToken) {
  rememberInviteToken(inviteToken);
  window.history.replaceState(null, "", "/");
}

// A key setup link from MCP is /key-setup/<token>. The token leaves the address bar at once and waits through sign-in.
const keySetupToken = /^\/key-setup\/(papa_ks_[A-Za-z0-9_-]{32})\/?$/.exec(window.location.pathname)?.[1];
if (keySetupToken) {
  rememberKeySetupToken(keySetupToken);
  window.history.replaceState(null, "", "/");
}

// An AI app that asks to connect lands on /connect?request=<sealed>. The request leaves the address bar at once
// and waits through the sign-in; the approval screen reads it after.
if (/^\/connect\/?$/.test(window.location.pathname)) {
  const request = new URLSearchParams(window.location.search).get("request");
  if (request && /^[A-Za-z0-9_-]{16,8192}$/.test(request)) rememberConnectRequest(request);
  window.history.replaceState(null, "", "/");
}

// "Sign in" on the site opens /sign-in: a signed-out person goes straight to the sign-in page, not to the sample
// workspace. A person who is signed in already just gets the workspace.
const liveAuth = readLiveAuthConfig();
if (liveAuth) refreshSignedInMark();
const goesToSignIn = /^\/sign-in\/?$/.test(window.location.pathname) && liveAuth !== null && !getStoredAccessToken();
if (/^\/sign-in\/?$/.test(window.location.pathname)) window.history.replaceState(null, "", "/");
if (goesToSignIn && liveAuth) {
  // If the sign-in cannot start (no Web Crypto, no browser storage), the workspace shows with its own Sign in button.
  // An unreachable sign-in page shows the browser's own error page.
  void startCognitoPkceLogin(liveAuth).catch(() => window.location.reload());
  // Back from the sign-in page can bring this empty page back from the browser's memory: load the workspace then.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) window.location.reload();
  });
}

// /recover needs no sign-in: the person cannot sign in without the phone they lost.
const isRecover = /^\/recover\/?$/.test(window.location.pathname);
// /not-me is opened from an email by a person who may be signed out everywhere.
const isNotMe = /^\/not-me\/?$/.test(window.location.pathname);

// Stripe's Checkout sends the Owner back to /billing/return?workspace=<id>. The page only reads the plan.
const isBillingReturn = /^\/billing\/return\/?$/.test(window.location.pathname);
const billingOrgId = isBillingReturn ? new URLSearchParams(window.location.search).get("workspace") : null;
const billingOrg = billingOrgId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(billingOrgId) ? billingOrgId : null;

createRoot(document.getElementById("root")!).render(
  <StrictMode>{goesToSignIn ? null : reviewToken ? <ReviewPage token={reviewToken} /> : isRecover ? <RecoverPage /> : isNotMe ? <NotMePage /> : isBillingReturn ? <BillingReturnPage orgId={billingOrg} /> : (
      <>
        <App />
        <EmailCodeDialog />
      </>
    )}
  </StrictMode>,
);
