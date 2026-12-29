import { AsyncLocalStorage } from "node:async_hooks";

/**
 * One line in the log when a request finds the database asleep, to see what wakes it. The line holds one of these
 * fixed words and nothing else: no path, method, app, person, workspace, address, message or error text.
 */
export type WakeSource =
  | "mcp_connect"
  | "mcp_tools_list"
  | "mcp_tool_call"
  | "mcp_other"
  | "stripe_webhook"
  | "review_link"
  | "web_app"
  | "http_other"
  | "background";

const current = new AsyncLocalStorage<{ source: WakeSource; logged: boolean }>();

export function withWakeSource<T>(source: WakeSource, fn: () => T): T {
  return current.run({ source, logged: false }, fn);
}

/** The kind of request, from its path. The path itself can hold a review token, so it is never logged. */
export function httpWakeSource(path: string): WakeSource {
  if (path === "/mcp") return "mcp_other";
  if (path === "/v1/stripe/webhook") return "stripe_webhook";
  if (path.startsWith("/r/")) return "review_link";
  return path.startsWith("/v1/") ? "web_app" : "http_other";
}

/** Names the kind of MCP message. The caller chooses the method, so only a match with ours counts. */
export function setMcpWakeSource(payload: unknown): void {
  const state = current.getStore();
  if (!state) return;
  const method = (payload as { method?: unknown } | null)?.method;
  if (method === "tools/call") state.source = "mcp_tool_call";
  else if (method === "tools/list") state.source = "mcp_tools_list";
  else if (method === "initialize" || method === "notifications/initialized" || method === "ping") state.source = "mcp_connect";
}

let lastBackground = 0;

/**
 * At most one line for a request, and one a minute for work outside a request: the database sleeps only after five
 * idle minutes, so that misses no wake. A fault of the log never reaches the request.
 */
export function logDatabaseWake(): void {
  const state = current.getStore();
  if (state) {
    if (state.logged) return;
    state.logged = true;
  } else {
    if (Date.now() - lastBackground < 60_000) return;
    lastBackground = Date.now();
  }
  try {
    console.log(`db_wake source=${state?.source ?? "background"}`);
  } catch {
    // The request matters more than its log line.
  }
}
