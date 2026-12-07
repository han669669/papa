import { describe, expect, it } from "vitest";
import { createPasswordResetHandler } from "./password-reset.js";

const SUB = "3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b";

function setUp(clear?: (sub: string) => Promise<void>) {
  const queued: string[] = [];
  const cleared: string[] = [];
  const run = createPasswordResetHandler({
    enqueue: async (sub) => void queued.push(sub),
    store: { clearTrustedDevices: clear ?? (async (sub) => void cleared.push(sub)) },
  });
  return { run, queued, cleared };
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
    expect(queued).toEqual([SUB]);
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
    const run = createPasswordResetHandler({
      enqueue: async () => {
        throw new Error("queue down");
      },
      store: { clearTrustedDevices: async () => {} },
    });
    await expect(run(fromSignIn("PostConfirmation_ConfirmForgotPassword", SUB))).rejects.toThrow("queue down");
  });
});
