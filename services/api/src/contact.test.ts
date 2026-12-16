import { createHash } from "node:crypto";
import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SESv2Client, type SendEmailCommand } from "@aws-sdk/client-sesv2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiApp } from "./app.js";
import { createContactRateLimiter } from "./contact-rate-limit.js";
import { createSesContactMailer } from "./providers/mail.js";

const inbox = "han@heypapa.pro";
const region = "ap-southeast-2";
const path = "/public/contact";
const message = {
  name: "  Alex Smith  ",
  email: "alex@example.test",
  topic: "agency-scale",
  message: "  We have 30 brands.\nCan you help?  ",
};

function fixture({ mail = true, table = true } = {}) {
  const send = vi.spyOn(SESv2Client.prototype, "send").mockImplementation(async () => ({}));
  const update = vi.spyOn(DynamoDBClient.prototype, "send").mockImplementation(async () => ({}));
  // No Aurora store. The public endpoint needs only DynamoDB and SES.
  const app = createApiApp({
    region, stage: "dev",
    contactRateLimiter: table ? createContactRateLimiter(region, "contact-test") : undefined,
    sendContactMail: mail ? createSesContactMailer({ region, fromAddress: inbox, configurationSet: "dev" }) : undefined,
  });
  const post = (data: unknown, sourceIp = "192.0.2.1", forwarded = sourceIp) => app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": forwarded },
    body: typeof data === "string" ? data : JSON.stringify(data),
  }, { requestContext: { http: { sourceIp } } });
  return { app, post, send, update };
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
    const { post, send, update } = fixture();
    for (const data of [{ ...message, companyFax: "fax" }, { companyFax: " " }]) {
      const result = await post(data);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ ok: true });
    }
    expect(send).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON, unknown fields, line breaks and out-of-range values before sending", async () => {
    const { post, send, update } = fixture();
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
    expect(update).not.toHaveBeenCalled();
  });

  it("reserves one of five slots atomically by gateway IP and rotates the key before TTL deletion", async () => {
    const { post, update } = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_799_999);
    const hash = createHash("sha256").update("192.0.2.1").digest("hex");
    expect((await post(message, "192.0.2.1", "192.0.2.2")).status).toBe(200);
    expect(update).toHaveBeenCalledOnce();
    const first = update.mock.calls[0]![0] as UpdateItemCommand;
    expect(first).toBeInstanceOf(UpdateItemCommand);
    expect(first.input).toEqual({
      TableName: "contact-test",
      Key: { pk: { S: `contact#${hash}#1` } },
      UpdateExpression: "SET expiresAt = :ttl ADD #attempts :one",
      ConditionExpression: "attribute_not_exists(#attempts) OR #attempts < :limit",
      ExpressionAttributeNames: { "#attempts": "attempts" },
      ExpressionAttributeValues: { ":one": { N: "1" }, ":limit": { N: "5" }, ":ttl": { N: "2700" } },
    });
    clock.mockReturnValue(1_800_000);
    expect((await post(message)).status).toBe(200);
    const next = update.mock.calls[1]![0] as UpdateItemCommand;
    expect(next.input.Key).toEqual({ pk: { S: `contact#${hash}#2` } });
    expect(next.input.ExpressionAttributeValues?.[":ttl"]).toEqual({ N: "3600" });
  });

  it("sends only five of six concurrent requests for the same gateway IP", async () => {
    const { post, send, update } = fixture();
    vi.spyOn(Date, "now").mockReturnValue(1_799_999);
    // Simulate DynamoDB's conditional increment as one synchronous operation per key.
    const attempts = new Map<string, number>();
    update.mockImplementation(async (command) => {
      const { Key, ExpressionAttributeValues } = (command as UpdateItemCommand).input;
      const key = Key!.pk!.S!;
      const count = attempts.get(key) ?? 0;
      if (count >= Number(ExpressionAttributeValues![":limit"]!.N)) {
        throw new ConditionalCheckFailedException({ $metadata: {}, message: "limit" });
      }
      attempts.set(key, count + Number(ExpressionAttributeValues![":one"]!.N));
      return {};
    });

    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      post(message, "192.0.2.1", `192.0.2.${i + 2}`)));
    expect(results.map((response) => response.status).sort()).toEqual([200, 200, 200, 200, 200, 429]);
    const blocked = results.find((response) => response.status === 429)!;
    expect(await blocked.json()).toEqual({
      error: "rate_limited", message: "Please wait 15 minutes before you send another message.",
    });
    expect(update).toHaveBeenCalledTimes(6);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("fails closed when DynamoDB is unavailable and logs only the fault name", async () => {
    const { post, send, update } = fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    update.mockRejectedValueOnce(new Error("private details"));
    const response = await post(message);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private details");
    expect(log.mock.calls).toEqual([["contact_unavailable", "Error"]]);
    expect(send).not.toHaveBeenCalled();
  });

  it("requires a table and gateway address even with a forwarded IP", async () => {
    const missing = fixture({ table: false });
    expect((await missing.post(message)).status).toBe(503);
    const { post, update, send } = fixture();
    expect((await post(message, "", "192.0.2.1")).status).toBe(503);
    expect(update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("returns a safe error when mail is unavailable or SES refuses the message", async () => {
    const missing = fixture({ mail: false });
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
