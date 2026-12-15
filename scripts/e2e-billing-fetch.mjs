/* global fetch, AbortSignal */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const beforeConnect = new Set(["EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
const interrupted = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"]);

// Only the sandbox plan and dispute step uses this. HTTP responses and assertions
// belong to the caller, including the refusals that the test expects.
export async function billingFetch(url, init = {}) {
  const { origin, pathname } = new URL(url);
  const method = init.method ?? "GET";
  const stripePost = origin === "https://api.stripe.com" && method === "POST";
  if (stripePost) {
    init = { ...init, headers: { ...init.headers, "Idempotency-Key": randomUUID() } };
  }
  // A lost response does not tell us whether a Papa. change was committed.
  const replayable = stripePost || method === "GET" || method === "DELETE" || pathname.endsWith("/billing/change/preview");
  for (let attempt = 1; ; attempt++) {
    const timeout = AbortSignal.timeout(30_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      return await fetch(url, { ...init, signal });
    } catch (error) {
      init.signal?.throwIfAborted();
      const code = error.cause?.code ?? error.code;
      const temporary = beforeConnect.has(code) || (replayable && (interrupted.has(code) || error === timeout.reason));
      if (!temporary || attempt === 3) throw error;
      try {
        await delay(250 * attempt, undefined, { signal: init.signal ?? undefined });
      } catch (delayError) {
        init.signal?.throwIfAborted();
        throw delayError;
      }
    }
  }
}
