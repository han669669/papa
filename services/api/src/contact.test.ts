import { SESv2Client, type SendEmailCommand } from "@aws-sdk/client-sesv2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiApp } from "./app.js";
import { withStore } from "./db/test-store.js";
import { createSesContactMailer } from "./providers/mail.js";
import { createTestEnvelopeVault } from "./security/kms-vault.js";
import { MemoryPapaStore } from "./store/repository.js";

const inbox = "han@heypapa.pro";
const region = "ap-southeast-2";
const path = "/public/contact";
const message = {
  name: "  Alex Smith  ",
  email: "alex@example.test",
  topic: "agency-scale",
  message: "  We have 30 brands.\nCan you help?  ",
};

function fixture(configured = true) {
  const send = vi.spyOn(SESv2Client.prototype, "send").mockImplementation(async () => ({}));
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const app = createApiApp({
    region, stage: "dev", store,
    sendContactMail: configured ? createSesContactMailer({ region, fromAddress: inbox, configurationSet: "dev" }) : undefined,
  });
  const post = (data: unknown, sourceIp = "192.0.2.1", forwarded = sourceIp) => app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": forwarded },
    body: typeof data === "string" ? data : JSON.stringify(data),
  }, { requestContext: { http: { sourceIp } } });
  return { app, post, send, store };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("public contact", () => {
  it("sends plain text from and to Papa. with the visitor as Reply-To on a stage without a web domain", async () => {
    const { post, send } = fixture();
    const result = await post({ ...message, website: " example.test ", companyFax: "" });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true });
    expect(send).toHaveBeenCalledOnce();
    const input = (send.mock.calls[0]![0] as SendEmailCommand).input;
    expect(input).toEqual({
      FromEmailAddress: `Papa. <${inbox}>`,
      Destination: { ToAddresses: [inbox] },
      ReplyToAddresses: [message.email],
      ConfigurationSetName: "dev",
      Content: { Simple: {
        Subject: { Data: "[Papa. Contact - Agency Scale] Alex Smith", Charset: "UTF-8" },
        Body: { Text: {
          Data: "Name: Alex Smith\nWork email: alex@example.test\nTopic: Agency Scale\nWebsite: example.test\n\nMessage:\nWe have 30 brands.\nCan you help?",
          Charset: "UTF-8",
        } },
      } },
    });
  });

  it("marks Security in the subject, removes control characters and omits a blank website", async () => {
    const { post, send } = fixture();
    const result = await post({ ...message, topic: "privacy-security", name: "Alex\u202E\tSmith", website: "   " });
    expect(result.status).toBe(200);
    const mail = (send.mock.calls[0]![0] as SendEmailCommand).input.Content!.Simple!;
    expect(mail.Subject!.Data).toBe("[Papa. Contact - Privacy or Security] Alex Smith");
    expect(mail.Body!.Text!.Data).not.toContain("Website:");
  });

  it("silently accepts a filled honeypot before validation or the IP limit", async () => {
    const { post, send, store } = fixture();
    const reserve = vi.spyOn(store, "allowContactAttempt");
    for (const data of [{ ...message, companyFax: "fax" }, { companyFax: " " }]) {
      const result = await post(data);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ ok: true });
    }
    expect(send).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON, unknown fields, line breaks and out-of-range values before sending", async () => {
    const { post, send } = fixture();
    expect((await post("{")).status).toBe(400);
    for (const fields of [
      { name: "  " }, { name: "a".repeat(121) }, { name: "\rAlex" }, { name: "Alex\n" },
      { email: "alex" }, { email: "a".repeat(243) + "@example.test" }, { email: "a@example.test\n" },
      { email: "a@example.test\rBcc: b@example.test" }, { topic: "sales" }, { topic: null },
      { website: "x".repeat(201) }, { website: "x\r\ny" }, { website: 1 },
      { message: " 123456789 " }, { message: "x".repeat(4001) }, { message: null },
      { companyFax: false }, { to: "b@example.test" },
    ]) {
      expect((await post({ ...message, ...fields })).status).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("limits the gateway IP to five messages per rolling 15 minutes regardless of forwarded headers", async () => {
    const { post, send } = fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    for (let i = 0; i < 5; i++) expect((await post(message)).status).toBe(200);
    clock.mockReturnValue(now + 899_999);
    const blocked = await post(message, "192.0.2.1", "192.0.2.2");
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ message: expect.stringContaining("15 minutes") });
    expect(send).toHaveBeenCalledTimes(5);
    expect((await post(message, "192.0.2.2")).status).toBe(200);
    clock.mockReturnValue(now + 900_001);
    expect((await post(message)).status).toBe(200);
  });

  it("serialises concurrent reservations in PostgreSQL and keeps the recovery window separate", () =>
    withStore(async (store) => {
      const tries = await Promise.all(Array.from({ length: 6 }, () => store.allowContactAttempt("hash")));
      expect(tries.filter(Boolean)).toHaveLength(5);
      for (let i = 0; i < 5; i++) expect(await store.allowMfaRecoveryAttempt("hash")).toBe(true);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
      expect(await store.allowContactAttempt("hash")).toBe(true);
      expect(await store.allowMfaRecoveryAttempt("hash")).toBe(false);
    }), 20_000);

  it("returns a safe error when mail is unavailable or SES refuses the message", async () => {
    const missing = fixture(false);
    expect((await missing.post(message)).status).toBe(503);
    expect(missing.send).not.toHaveBeenCalled();
    const { post, send } = fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error(message.email));
    const response = await post(message);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(message.email);
    expect(log).toHaveBeenCalledWith("contact_mail_failed", "Error");
  });

  it("answers the marketing preflight without sign-in or mail", async () => {
    const { app, send } = fixture();
    const result = await app.request(path, {
      method: "OPTIONS",
      headers: { Origin: "https://heypapa.pro", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
    });
    expect(result.status).toBe(204);
    expect(send).not.toHaveBeenCalled();
  });
});
