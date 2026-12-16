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
} from "./lib/api-client.js";
import { NotMePage, RecoverPage } from "./RecoverPage.js";
import { ReviewPage } from "./ReviewPage.js";
import { SignInPage } from "./SignInPage.js";

const signInRoute = /^\/sign-in\/?$/.test(window.location.pathname);
const signup = signInRoute && new URLSearchParams(window.location.search).get("mode") === "signup";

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

// Keep the gateway URL on refresh and Back. A signed-in visitor goes straight to the workspace.
const liveAuth = readLiveAuthConfig();
if (liveAuth) refreshSignedInMark();
const goesToSignIn = signInRoute && !getStoredAccessToken();
if (signInRoute && !goesToSignIn) window.history.replaceState(null, "", "/");

// /recover needs no sign-in: the person cannot sign in without the phone they lost.
const isRecover = /^\/recover\/?$/.test(window.location.pathname);
// /not-me is opened from an email by a person who may be signed out everywhere.
const isNotMe = /^\/not-me\/?$/.test(window.location.pathname);

// Stripe's Checkout sends the Owner back to /billing/return?workspace=<id>. The page only reads the plan.
const isBillingReturn = /^\/billing\/return\/?$/.test(window.location.pathname);
const billingOrgId = isBillingReturn ? new URLSearchParams(window.location.search).get("workspace") : null;
const billingOrg = billingOrgId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(billingOrgId) ? billingOrgId : null;

createRoot(document.getElementById("root")!).render(
  <StrictMode>{goesToSignIn ? <SignInPage liveConfig={liveAuth} signup={signup} /> : reviewToken ? <ReviewPage token={reviewToken} /> : isRecover ? <RecoverPage /> : isNotMe ? <NotMePage /> : isBillingReturn ? <BillingReturnPage orgId={billingOrg} /> : (
      <>
        <App />
        <EmailCodeDialog />
      </>
    )}
  </StrictMode>,
);
