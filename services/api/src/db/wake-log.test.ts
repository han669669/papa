import { RDSDataClient, type ExecuteStatementCommand } from "@aws-sdk/client-rds-data";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiApp } from "../app.js";
import { PgPapaStore } from "../store/repository.js";
import { createDataApiDb } from "./rls.js";
import { withWakeSource } from "./wake-log.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";

const ORIGIN = "https://api.example.test";
const TOKEN = "secret-access-token";
const SUB = "secret-user-sub";
const ORG = "11111111-1111-4111-8111-111111111111";
const LINE = /^db_wake source=(mcp_connect|mcp_tools_list|mcp_tool_call|mcp_other|stripe_webhook|review_link|web_app|http_other|background)$/;

let asleep: number;
let lines: unknown[][];

function resuming() {
  // The real message names the cluster. It must not reach the log either.
  return Object.assign(new Error("secret-cluster is resuming"), { name: "DatabaseResumingException" });
}

function database() {
  return createDataApiDb({ resourceArn: "secret-arn", secretArn: "secret-arn", database: "test" });
}

function api() {
  return createApiApp({
    stage: "test",
    region: "ap-southeast-2",
    store: new PgPapaStore(database(), createTestEnvelopeVault()),
    verifyToken: async (token) => (token === TOKEN ? { sub: SUB, scope: "papa/org", clientId: "secret-client" } : null),
  });
}

async function settle<T>(work: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(30_000);
  return work;
}

function mcp(body: unknown, headers: Record<string, string> = {}) {
  return settle(Promise.resolve(api().request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })));
}

beforeEach(() => {
  vi.useFakeTimers();
  asleep = 1;
  lines = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args));
  }
  vi.spyOn(RDSDataClient.prototype, "send").mockImplementation(async (command) => {
    if (asleep > 0) {
      asleep -= 1;
      throw resuming();
    }
    return (command as ExecuteStatementCommand).input.sql ? { records: [] } : { transactionId: "tx" };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the log of what wakes the database", () => {
  it.each([
    ["initialize", "mcp_connect"],
    ["notifications/initialized", "mcp_connect"],
    ["ping", "mcp_connect"],
    ["tools/list", "mcp_tools_list"],
    ["tools/call", "mcp_tool_call"],
    ["resources/list", "mcp_other"],
  ])("names the MCP message %s as %s and keeps the answer the same", async (method, source) => {
    const body = { jsonrpc: "2.0", id: 1, method, params: { name: "workspaces_list" } };
    const woke = await mcp(body);
    expect(lines).toEqual([[`db_wake source=${source}`]]);
    lines = [];
    const awake = await mcp(body);
    expect(lines).toEqual([]);
    expect([woke.status, await woke.text()]).toEqual([awake.status, await awake.text()]);
  });

  it("writes one line for one request, however often the database answers that it is still waking", async () => {
    asleep = 5;
    await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(lines).toEqual([["db_wake source=mcp_tools_list"]]);
    lines = [];
    // One request can also start several reads at once, and each of them meets the sleeping database.
    asleep = 3;
    const read = async () => void (await database().execute(sql`SELECT 1`));
    await settle(withWakeSource("web_app", () => Promise.all([read(), read(), read()])));
    expect(lines).toEqual([["db_wake source=web_app"]]);
  });

  it("never writes text a caller sent, whatever they put in the request", async () => {
    const evil = "secret\n2026-01-01 stripe_webhook_failed plan_check_run_failed \u001b[31m${jndi:ldap://secret}";
    const bodies: unknown[] = [
      { jsonrpc: "2.0", id: evil, method: evil, params: { [evil]: evil } },
      { jsonrpc: "2.0", id: 1, method: `initialize\n${evil}` },
      { jsonrpc: "2.0", id: 1, method: `notifications/${evil}` },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: evil, arguments: { prompt: evil } } },
      { jsonrpc: "2.0", id: 1, method: "__proto__" },
      { jsonrpc: "2.0", id: 1, method: "constructor" },
      { jsonrpc: "2.0", id: 1, method: { toString: evil } },
      { jsonrpc: "2.0", id: 1, method: [evil] },
      { jsonrpc: "2.0", id: 1 },
      [evil],
      null,
      7,
    ];
    for (const body of bodies) {
      asleep = 1;
      await mcp(body, { "user-agent": "secret-agent", "x-forwarded-for": "secret-ip", cookie: "secret=1" });
    }
    expect(lines.length).toBeGreaterThan(8);
    for (const line of lines) {
      expect(line).toHaveLength(1);
      expect(line[0]).toMatch(LINE);
    }
  });

  it.each([
    [`/v1/orgs?note=secret`, "web_app"],
    [`/v1/orgs/${ORG}/brands`, "web_app"],
    [`/r/secret-review-token`, "review_link"],
  ])("names %s by its kind only", async (path, source) => {
    await settle(Promise.resolve(api().request(`${ORIGIN}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } })));
    expect(lines).toEqual([[`db_wake source=${source}`]]);
  });

  it("writes nothing for a caller with no valid sign-in, a public route, or an awake database", async () => {
    const app = api();
    const call = (path: string, init?: RequestInit) => settle(Promise.resolve(app.request(`${ORIGIN}${path}`, init)));
    const post = (authorization?: string): RequestInit => ({
      method: "POST", headers: authorization ? { authorization } : {}, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
    });
    expect((await call("/mcp", post())).status).toBe(401);
    expect((await call("/mcp", post("Bearer forged"))).status).toBe(401);
    expect((await call("/v1/orgs")).status).toBe(401);
    expect((await call("/health")).status).toBe(200);
    expect((await call("/no-such-page")).status).toBe(404);
    expect(asleep).toBe(1);
    asleep = 0;
    await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspaces_list" } });
    expect(lines).toEqual([]);
  });

  it("keeps two requests at the same time apart", async () => {
    asleep = 2;
    const app = api();
    const send = (method: string) => Promise.resolve(app.request(`${ORIGIN}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
    }));
    await settle(Promise.all([send("initialize"), send("tools/list")]));
    expect(lines.flat().sort()).toEqual(["db_wake source=mcp_connect", "db_wake source=mcp_tools_list"]);
  });

  it("names work outside a request as background, once a wake, and leaves other database faults alone", async () => {
    // Drizzle starts a query only when something waits for it.
    const query = async () => void (await database().execute(sql`SELECT 1`));
    await settle(query());
    expect(lines).toEqual([["db_wake source=background"]]);
    lines = [];
    // A queue worker can handle many records while the database still wakes. The next wake is at least 5 minutes later.
    vi.setSystemTime(Date.now() + 300_000);
    asleep = 4;
    await settle(Promise.all([query(), query(), query()]).then(query));
    expect(lines).toEqual([["db_wake source=background"]]);
    lines = [];
    // Past the limit of one line a minute, so that the limit cannot hide a line for another fault.
    vi.setSystemTime(Date.now() + 300_000);
    vi.spyOn(RDSDataClient.prototype, "send").mockRejectedValue(Object.assign(new Error("secret"), { name: "BadRequestException" }));
    await expect(database().execute(sql`SELECT 1`)).rejects.toThrow();
    expect(lines).toEqual([]);
  });

  it("never lets a fault of the log break the request", async () => {
    vi.spyOn(console, "log").mockImplementation(() => { throw new Error("no log"); });
    expect((await mcp({ jsonrpc: "2.0", id: 1, method: "initialize" })).status).toBe(403);
  });
});
