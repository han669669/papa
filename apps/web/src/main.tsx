import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.js";
import { ReviewPage } from "./ReviewPage.js";

// A client review link is /r/<token>. It needs no sign-in, so it never loads the workspace.
const reviewToken = /^\/r\/([A-Za-z0-9_-]{16,128})\/?$/.exec(window.location.pathname)?.[1];

createRoot(document.getElementById("root")!).render(
  <StrictMode>{reviewToken ? <ReviewPage token={reviewToken} /> : <App />}</StrictMode>,
);
