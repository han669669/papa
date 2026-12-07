import { describe, expect, it } from "vitest";
import { createSignInEventHandler, SIGN_IN_NOT_QUEUED } from "./sign-in-events.js";

const SUB = "3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b";

function setUp(clear?: (sub: string) => Promise<void>) {
  const queued: string[] = [];
  const cleared: string[] = [];
  const signedIn: string[] = [];
  const warned: string[] = [];
  let pruned = 0;
  const run = createSignInEventHandler({
    enqueue: async (sub, kind) => void queued.push(`${kind}:${sub}`),
    store: {
      clearTrustedDevices: clear ?? (async (sub) => void cleared.push(sub)),
      recordSignIn: async (sub) => void signedIn.push(sub),
      pruneAuditEvents: async () => (pruned += 1),
    },
    warn: (line) => void warned.push(line),
  });
  return { run, queued, cleared, signedIn, warned, pruned: () => pruned };
}

const fromSignIn = (triggerSource: string, sub: string | undefined) => ({
  triggerSource,
  request: { userAttributes: { sub, email: "person@example.com" } },
});

describe("a new password forgets the remembered devices", () => {
  it("queues the person after a new password, and gives the sign-in service its event back", async () => {
    const { run, queued, cleared } = setUp();
    const event = fromSignIn("PostConfirmation_ConfirmForgotPassword", SUB);
    expect(await run(event)).toBe(event);
    expect(queued).toEqual([`new_password:${SUB}`]);
    expect(cleared).toEqual([]);
  });

  it("does nothing at sign-up, or for an event with no person", async () => {
    const { run, queued } = setUp();
    await run(fromSignIn("PostConfirmation_ConfirmSignUp", SUB));
    await run(fromSignIn("PostConfirmation_ConfirmForgotPassword", undefined));
    await run(fromSignIn("PostConfirmation_ConfirmForgotPassword", "'; DROP TABLE trusted_devices; --"));
    await run({});
    expect(queued).toEqual([]);
  });

  it("forgets the devices of each person on the queue, and drops a body with no person", async () => {
    const { run, queued, cleared } = setUp();
    await run({ Records: [{ body: JSON.stringify({ userSub: SUB }) }, { body: "{}" }, {}, { body: JSON.stringify({ userSub: 7 }) }] });
    expect(cleared).toEqual([SUB]);
    expect(queued).toEqual([]);
  });

  it("fails when the database fails, so the queue tries again", async () => {
    const { run } = setUp(async () => {
      throw new Error("database asleep");
    });
    await expect(run({ Records: [{ body: JSON.stringify({ userSub: SUB }) }] })).rejects.toThrow("database asleep");
  });

  it("fails when the queue refuses the person, so the function's error alarm sees it", async () => {
    const run = createSignInEventHandler({
      enqueue: async () => {
        throw new Error("queue down");
      },
      store: { clearTrustedDevices: async () => {}, recordSignIn: async () => {}, pruneAuditEvents: async () => 0 },
    });
    await expect(run(fromSignIn("PostConfirmation_ConfirmForgotPassword", SUB))).rejects.toThrow("queue down");
  });

  it("queues a sign-in, and the queue writes it to Activity and forgets no device", async () => {
    const { run, queued, cleared, signedIn } = setUp();
    const event = fromSignIn("PostAuthentication_Authentication", SUB);
    expect(await run(event)).toBe(event);
    expect(queued).toEqual([`sign_in:${SUB}`]);
    await run({ Records: [{ body: JSON.stringify({ userSub: SUB, kind: "sign_in" }) }, { body: JSON.stringify({ userSub: SUB, kind: "other" }) }] });
    expect(signedIn).toEqual([SUB]);
    expect(cleared).toEqual([]);
  });

  it("lets the person in when a sign-in cannot be queued, and logs the alarm word with no person in it", async () => {
    const warned: string[] = [];
    const run = createSignInEventHandler({
      enqueue: async () => {
        throw new Error(`queue down for ${SUB}`);
      },
      store: { clearTrustedDevices: async () => {}, recordSignIn: async () => {}, pruneAuditEvents: async () => 0 },
      warn: (line) => void warned.push(line),
    });
    const event = fromSignIn("PostAuthentication_Authentication", SUB);
    expect(await run(event)).toBe(event);
    expect(warned).toEqual([SIGN_IN_NOT_QUEUED]);
  });

  it("removes old Activity when the daily schedule calls, and touches nothing else", async () => {
    const { run, queued, cleared, signedIn, pruned } = setUp();
    await run({ prune: true as const });
    expect(pruned()).toBe(1);
    expect([queued, cleared, signedIn]).toEqual([[], [], []]);
  });
});
