/* global AbortController */
import { setImmediate } from "node:timers";
import { afterEach, expect, it, vi } from "vitest";
import { billingFetch } from "./e2e-billing-fetch.mjs";

const billing = "https://api.example.test/v1/orgs/test/billing";
const failure = (code) => new TypeError("fetch failed", { cause: { code } });
afterEach(() => vi.unstubAllGlobals());

it("uses the same key for a Stripe write after a lost response", async () => {
  const send = vi.fn().mockRejectedValueOnce(failure("UND_ERR_SOCKET")).mockResolvedValue({ status: 200 });
  vi.stubGlobal("fetch", send);
  await billingFetch("https://api.stripe.com/v1/payment_intents", { method: "POST", body: "amount=100" });
  const [first, second] = send.mock.calls.map(([, init]) => init);
  expect(first.headers["Idempotency-Key"]).toBeTruthy();
  expect(second.headers).toEqual(first.headers);
  expect(second.body).toBe(first.body);
});

it("retries a Papa. change when the connection was refused before sending", async () => {
  const send = vi.fn().mockRejectedValueOnce(failure("ECONNREFUSED")).mockResolvedValue({ status: 200 });
  vi.stubGlobal("fetch", send);
  const result = await billingFetch(billing + "/change", { method: "POST", body: "{}" });
  expect(result.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(2);
});

it("honours the caller's cancellation during a billing read", async () => {
  const controller = new AbortController();
  const send = vi.fn(async (_, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  });
  vi.stubGlobal("fetch", send);
  await expect(billingFetch(billing, { signal: controller.signal })).rejects.toBe(controller.signal.reason);
  expect(send).toHaveBeenCalledTimes(1);
});

it("preserves the caller's cancellation reason during retry backoff", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled by caller");
  const send = vi.fn().mockRejectedValue(failure("ECONNRESET"));
  vi.stubGlobal("fetch", send);
  const request = billingFetch(billing, { signal: controller.signal });
  setImmediate(() => controller.abort(reason));
  await expect(request).rejects.toBe(reason);
  expect(send).toHaveBeenCalledTimes(1);
});

it("stops after three failed billing reads", async () => {
  const error = failure("ECONNRESET");
  const send = vi.fn().mockRejectedValue(error);
  vi.stubGlobal("fetch", send);
  await expect(billingFetch(billing)).rejects.toBe(error);
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([409, 503])("passes HTTP %i to the original assertion immediately", async (status) => {
  const send = vi.fn().mockResolvedValue({ status });
  vi.stubGlobal("fetch", send);
  expect((await billingFetch(billing)).status).toBe(status);
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not replay an ambiguous plan change, a certificate failure or an assertion", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  send.mockRejectedValueOnce(failure("ECONNRESET"));
  await expect(billingFetch(billing + "/change", { method: "POST" })).rejects.toThrow("fetch failed");
  for (const error of [failure("CERT_HAS_EXPIRED"), new Error("unexpected plan")]) {
    send.mockRejectedValueOnce(error);
    await expect(billingFetch(billing)).rejects.toBe(error);
  }
  expect(send).toHaveBeenCalledTimes(3);
});
