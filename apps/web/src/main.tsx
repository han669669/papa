import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.js";
import { rememberInviteToken } from "./lib/api-client.js";
import { RecoverPage } from "./RecoverPage.js";
import { ReviewPage } from "./ReviewPage.js";

// A client review link is /r/<token>. It needs no sign-in, so it never loads the workspace.
const reviewToken = /^\/r\/([A-Za-z0-9_-]{16,128})\/?$/.exec(window.location.pathname)?.[1];

// An invite link is /invite/<token>. The token leaves the address bar at once and is used after sign-in.
const inviteToken = /^\/invite\/(papa_inv_[A-Za-z0-9_-]{32})\/?$/.exec(window.location.pathname)?.[1];
if (inviteToken) {
  rememberInviteToken(inviteToken);
  window.history.replaceState(null, "", "/");
}

// /recover needs no sign-in: the person cannot sign in without the phone they lost.
const isRecover = /^\/recover\/?$/.test(window.location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>{reviewToken ? <ReviewPage token={reviewToken} /> : isRecover ? <RecoverPage /> : <App />}</StrictMode>,
);
