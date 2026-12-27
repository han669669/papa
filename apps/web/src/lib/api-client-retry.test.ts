import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PapaApiClient } from "./api-client";

/** Answers each request with the next status. The last one repeats. */
function answers(...statuses: number[]) {
  const send = vi.fn(async (_url: string, _init?: RequestInit) => {
    const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
    return Response.json(status === 200 ? { orgs: [] } : { error: "x" }, { status });
  });
  vi.stubGlobal("fetch", send);
  return send;
}

/** The status the call ended with, once every wait has passed. */
async function end(call: Promise<unknown>): Promise<number> {
  const status = call.then(() => 200, (err: { status: number }) => err.status);
  await vi.runAllTimersAsync();
  return status;
}

const api = () => new PapaApiClient("https://api.example.test", "token");

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("window", { dispatchEvent: () => true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the first read of the workspaces", () => {
  it.each([
    { name: "works at once", statuses: [200], requests: 1, ends: 200 },
    { name: "500, then works", statuses: [500, 200], requests: 2, ends: 200 },
    { name: "502, then works", statuses: [502, 200], requests: 2, ends: 200 },
    { name: "504, then works", statuses: [504, 200], requests: 2, ends: 200 },
    { name: "503 twice, then works", statuses: [503, 503, 200], requests: 3, ends: 200 },
    { name: "always 500", statuses: [500], requests: 2, ends: 500 },
    { name: "always 504", statuses: [504], requests: 2, ends: 504 },
    { name: "always 503", statuses: [503], requests: 3, ends: 503 },
    { name: "always 429", statuses: [429], requests: 3, ends: 429 },
    { name: "faults of both kinds share the limit", statuses: [503, 504, 503, 200], requests: 3, ends: 503 },
    { name: "401", statuses: [401], requests: 1, ends: 401 },
    { name: "403", statuses: [403], requests: 1, ends: 403 },
    { name: "404", statuses: [404], requests: 1, ends: 404 },
  ])("$name: $requests requests", async ({ statuses, requests, ends }) => {
    const send = answers(...statuses);
    expect(await end(api().listOrgs(() => true))).toBe(ends);
    expect(send).toHaveBeenCalledTimes(requests);
  });

  it.each([500, 503])("stops after %i when the session is stale", async (status) => {
    const send = answers(status, 200);
    expect(await end(api().listOrgs(() => false))).toBe(status);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stops when the session becomes stale during the wait", async () => {
    let current = true;
    const send = answers(503, 200);
    const call = end(api().listOrgs(() => current));
    current = false;
    expect(await call).toBe(503);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("every other request", () => {
  it.each([
    { status: 500, requests: 1 },
    { status: 504, requests: 1 },
    { status: 503, requests: 3 },
    { status: 429, requests: 3 },
  ])("a read that gets $status makes $requests requests", async ({ status, requests }) => {
    const send = answers(status);
    expect(await end(api().listOrgs())).toBe(status);
    expect(send).toHaveBeenCalledTimes(requests);
  });

  it.each([429, 500, 503, 504])("a change that gets %i is not sent again", async (status) => {
    const send = answers(status);
    expect(await end(api().createOrg("Test", "test"))).toBe(status);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
