import { createHash, randomUUID } from "node:crypto";
import { LambdaClient, type InvokeCommand } from "@aws-sdk/client-lambda";
import { SESv2Client, type SendEmailCommand } from "@aws-sdk/client-sesv2";
import { RDSDataClient, type ExecuteStatementCommand } from "@aws-sdk/client-rds-data";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createDataApiDb, type PapaDb } from "./db/rls.js";
import { createSesReviewMailer, renderReviewMail, type ReviewMail } from "./providers/mail.js";
import { createReviewQueue, reviewMailEvent, sendReviewMail, type ReviewNotice } from "./review-mail.js";
import { createTestEnvelopeVault } from "./security/kms-vault.js";
import { MemoryPapaStore, PgPapaStore, type CreatedBatch, type RenderJobRecord } from "./store/repository.js";

const region = "ap-southeast-2";
const link = "https://app.example.test";
const remaining = () => 25_000;
const notice = { orgId: randomUUID(), briefTitle: "Summer launch", shareLabel: "Retail team", decision: "approved" } satisfies ReviewNotice;
const ses = { region, fromAddress: "han@heypapa.pro", configurationSet: "mail" };

afterEach(() => vi.restoreAllMocks());

async function fixture(label = notice.shareLabel, canApprove = true) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const { id: orgId } = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const brand = await store.createBrand(orgId, "owner", { name: "Summer", slug: "summer" });
  const product = (await store.createProduct(orgId, "owner", { brandId: brand.id, name: "Cola", slug: "cola", summary: "" }))!;
  const { draft, batch } = await store.createBatch(orgId, "owner", {
    brandId: brand.id, productId: product.id, treatment: "wild", title: notice.briefTitle, prompt: "A bottle on stone", verifiedFactIds: [],
  }) as CreatedBatch;
  const job = await store.queueRenderJob(orgId, "owner", draft.id) as RenderJobRecord;
  const key = `obj/${draft.id}.png`;
  await store.completeRenderJob(orgId, job.id, draft.id, key, [], "pass");
  const imageVersion = createHash("sha256").update(key).digest("hex").slice(0, 32);
  const { share, rawToken } = (await store.createShareLink(orgId, "owner", { batchId: batch.id, label, canApprove, expiresInHours: 1 }))!;
  const path = `/r/${rawToken}/creatives/${draft.id}/decision`;
  const sent: ReviewMail[] = [];
  const queue = vi.fn(async (mail: ReviewNotice) => {
    await sendReviewMail(mail, store, async (message) => {
      sent.push(message);
      return true;
    }, link, remaining);
  });
  function post(body: object, enqueueReviewMail?: (mail: ReviewNotice) => Promise<void>, db: MemoryPapaStore | PgPapaStore = store) {
    const app = createApp({ stage: "test", region, store: db, enqueueReviewMail });
    return app.request(path, { method: "POST", body: JSON.stringify({ decision: "approved", imageVersion, ...body }) });
  }
  return { store, orgId, draft, rawToken, share, sent, queue, post };
}

describe("client review mail", () => {
  it("sends a private copy to each active team address in this workspace only", async () => {
    const { store, orgId, sent, queue, draft, post } = await fixture();
    await store.createOrg("other", "other@example.test", { name: "Other", slug: "other" });
    for (const [role, status, email] of [
      ["admin", "active", "admin@example.test"], ["member", "active", "member@example.test"],
      ["member", "active", " OWNER@example.test "], ["owner", "closed", "closed@example.test"],
      ["member", "inactive", "gone@example.test"], ["client_reviewer", "active", "client@example.test"],
      ["member", "active", ""],
    ] as const) {
      await store.addMembershipForTest({ orgId, userSub: randomUUID(), role, status, email });
    }
    const response = await post({ orgId: randomUUID(), to: "outside@example.test", note: "not for mail" }, queue);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ creative: { id: draft.id, approvalState: "approved" } });
    expect(queue).toHaveBeenCalledOnce();
    expect(sent.map((mail) => mail.to)).toEqual(["owner@example.test", "admin@example.test", "member@example.test"]);
    expect(renderReviewMail(sent[0]!)).toMatchObject({
      subject: "A client approved an ad on Papa.",
      text: `A client approved an ad in the brief “Summer launch”.\nThey used the review link “Retail team” in Fizz.\n\n${link}`,
    });
    expect(renderReviewMail(sent[0]!).html).toContain(`href="${link}"`);
  });

  it("checks selected brands at delivery, even if the assignment changed after the client replied", async () => {
    const { store, orgId, post, sent, queue } = await fixture();
    const [brand] = await store.listBrands(orgId);
    const other = await store.createBrand(orgId, "owner", { name: "Other", slug: "other" });
    await store.addMembershipForTest({ orgId, userSub: "member", email: "member@example.test", role: "member", status: "active" });
    const collect = vi.fn(async (_event: ReviewNotice) => {});
    expect((await post({}, collect)).status).toBe(200);
    const event = collect.mock.calls[0]![0];
    await store.setMemberBrands(orgId, "owner", "member", { allBrands: false, brandIds: [other.id] });
    await queue(event);
    expect(sent.map((mail) => mail.to)).toEqual(["owner@example.test"]);
    sent.length = 0;
    await store.setMemberBrands(orgId, "owner", "member", { allBrands: false, brandIds: [brand!.id] });
    await queue(event);
    expect(sent.map((mail) => mail.to)).toEqual(["owner@example.test", "member@example.test"]);
  });

  it("escapes client text, keeps distinct points and prints a shared note once", async () => {
    const { post, queue, sent, rawToken, store, orgId } = await fixture('<img src="x"> & \'Retail\'\r\n\u202e');
    const note = '<script>alert("hello")</script>\n& more';
    const changes = [
      { category: "lighting", note }, { category: "colour", note },
      { category: "brand_fit", note: `<b>Closer</b> https://example.test/private obj/private.png ${rawToken}` },
    ];
    const response = await post({ decision: "changes_requested", changes, note }, queue);
    expect(response.status).toBe(200);
    expect(await store.listChangeRequests(orgId)).toHaveLength(3);
    const { subject, text, html } = renderReviewMail(sent[0]!);
    expect(subject).toBe("A client asked for changes on Papa.");
    expect(html).toContain("&lt;img src=&quot;x&quot;&gt; &amp; &#39;Retail&#39;");
    expect(html).toContain("&lt;script&gt;alert(&quot;hello&quot;)&lt;/script&gt; &amp; more");
    expect(html).toContain("Brand fit · “&lt;b&gt;Closer&lt;/b&gt;");
    expect(html.match(/alert/g)).toHaveLength(1);
    expect(text).toContain("Lighting\nColour");
    for (const part of [html, text]) {
      expect(part).not.toMatch(/<script|<img|<b>|obj\/|private|\u202e/);
      expect(part).not.toContain(rawToken);
    }
    expect(html.match(/href=/g)).toHaveLength(1);
    const plain = renderReviewMail({ ...sent[0]!, workspaceName: "<svg>", briefTitle: "<title>", changes: [] });
    expect(plain.html).toContain("&lt;svg&gt;");
    expect(plain.html).toContain("&lt;title&gt;");
    expect(plain.text).toContain("alert");
  });

  it("queues nothing on an invalid, stale, view-only, missing or revoked decision, including a refusal at commit", async () => {
    const view = await fixture("View", false);
    expect((await view.post({}, view.queue)).status).toBe(403);
    expect(view.queue).not.toHaveBeenCalled();
    const { store, orgId, share, post, queue } = await fixture();
    expect((await post({ decision: "rejected" }, queue)).status).toBe(400);
    expect((await post({ imageVersion: "0".repeat(32) }, queue)).status).toBe(409);
    vi.spyOn(store, "setCreativeApprovalByShare").mockResolvedValueOnce("stale").mockResolvedValueOnce("view_only").mockResolvedValueOnce(null);
    for (const status of [409, 403, 404]) expect((await post({}, queue)).status).toBe(status);
    await store.revokeShareLink(orgId, "owner", share.id);
    expect((await post({}, queue)).status).toBe(404);
    expect(queue).not.toHaveBeenCalled();
  });

  it("returns the saved decision when mail is absent, the queue fails or SES refuses it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { post, draft, store, rawToken } = await fixture();
    const fault = new Error("private@example.test");
    fault.name = rawToken;
    vi.spyOn(SESv2Client.prototype, "send").mockRejectedValue(fault);
    for (const enqueue of [
      undefined,
      async () => { throw fault; },
      (mail: ReviewNotice) => sendReviewMail(mail, store, createSesReviewMailer(ses), link, remaining),
    ]) {
      const response = await post({ decision: "changes_requested", note: "Private text" }, enqueue);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ creative: { id: draft.id, approvalState: "changes_requested" } });
      expect((await store.getPublicShareView(rawToken))!.creatives[0]!.approvalState).toBe("changes_requested");
    }
    expect(log.mock.calls).toEqual(["unconfigured", "queue", "delivery"].map((reason) =>
      [JSON.stringify({ event: "review_mail_failed", reason })],
    ));
  });

  it("hands off only the decision context and sends through Papa. with the configured mail set", async () => {
    const invoke = vi.spyOn(LambdaClient.prototype, "send").mockImplementation(async () => ({ StatusCode: 202 }));
    const send = vi.spyOn(SESv2Client.prototype, "send").mockImplementation(async () => ({}));
    const { post, store, orgId } = await fixture();
    await post({}, createReviewQueue(region, "api"));
    const input = (invoke.mock.calls[0]![0] as InvokeCommand).input;
    expect(input).toMatchObject({ FunctionName: "api", InvocationType: "Event" });
    const event = JSON.parse(Buffer.from(input.Payload as Uint8Array).toString());
    expect(event).toEqual({ reviewMail: { ...notice, orgId, batchId: (await store.listBatches(orgId))[0]!.id } });
    expect(reviewMailEvent({ ...event, requestContext: {} })).toBeNull();
    await sendReviewMail(reviewMailEvent(event)!, store, createSesReviewMailer(ses), link, remaining);
    const email = (send.mock.calls[0]![0] as SendEmailCommand).input;
    expect(email).toMatchObject({
      FromEmailAddress: "Papa. <han@heypapa.pro>", ConfigurationSetName: "mail",
      Destination: { ToAddresses: ["owner@example.test"] },
    });
    expect(email.Content?.Simple?.Body?.Html?.Data).toContain(link);
  });

  it("checks memberships on delivery, isolates failed sends and stops before a worker timeout", async () => {
    const { store, orgId, post, queue, sent } = await fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn(async () => true).mockRejectedValueOnce(new Error("private"));
    for (let i = 0; i < 6; i++) {
      await store.addMembershipForTest({ orgId, userSub: randomUUID(), email: `member${i}@example.test`, role: "member", status: "active" });
    }
    await post({}, async (mail) => {
      await sendReviewMail(mail, store, send, link, vi.fn(remaining).mockReturnValueOnce(25_000).mockReturnValueOnce(5_000));
    });
    expect(send).toHaveBeenCalledTimes(5);
    expect(log.mock.calls).toHaveLength(2);
    await store.closeOrg(orgId, "owner", "fizz");
    await queue({ ...notice, orgId });
    expect(sent).toEqual([]);
  });

  it("looks up the PostgreSQL team under tenant RLS with active membership and workspace filters", async () => {
    const sql: ExecuteStatementCommand["input"][] = [];
    vi.spyOn(RDSDataClient.prototype, "send").mockImplementation(async (command) => {
      const input = (command as ExecuteStatementCommand).input;
      if (!input.sql) return { transactionId: "tx" };
      sql.push(input);
      if (input.sql.includes("set_config")) return {};
      const records = [
        ["Fizz", "owner@example.test", "owner"], ["Fizz", "OWNER@example.test", "admin"],
        ["Fizz", "client@example.test", "client_reviewer"], ["Fizz", "member@example.test", "member"],
      ].map((row) => row.map((stringValue) => ({ stringValue })));
      return { records };
    });
    const db = createDataApiDb({ region, resourceArn: "test", secretArn: "test", database: "test" });
    const store = new PgPapaStore(db, createTestEnvelopeVault());
    expect(await store.getReviewMailTeam(notice.orgId)).toEqual({
      workspaceName: "Fizz", recipients: ["owner@example.test", "member@example.test"],
    });
    expect(sql[0]!.sql).toContain("set_config('app.org_id'");
    expect(sql[0]!.parameters![0]!.value?.stringValue).toBe(notice.orgId);
    expect(sql[1]!.transactionId).toBe("tx");
    expect(sql[1]!.sql).toContain('"org_memberships"."status" =');
    expect(sql[1]!.sql).toContain('"organisations"."status" =');
    expect(sql[1]!.parameters!.map((p) => p.value?.stringValue)).toEqual([notice.orgId, "active", "active"]);
  });

  it("queues only after the PostgreSQL transaction commits, including the audit write", async () => {
    const { store, orgId, share, draft, post, rawToken } = await fixture();
    const steps: string[] = [];
    const rows = [{ ...share, expiresAt: new Date(share.expiresAt) }, { status: "active" }];
    const tx = {
      execute: async () => {},
      select: () => ({ from: () => ({ where: () => ({
        limit: () => [rows.shift()], for: () => [{ id: share.id }],
      }) }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: () => [
        { ...draft, approvalState: "approved", createdAt: new Date(), updatedAt: new Date() },
      ] }) }) }),
      insert: () => ({ values: () => steps.push("audit") }),
    };
    const db = { transaction: async (work: (t: typeof tx) => Promise<unknown>) => {
      const answer = await work(tx);
      steps.push("commit");
      return answer;
    } } as unknown as PapaDb;
    const pg = new PgPapaStore(db, createTestEnvelopeVault());
    vi.spyOn(pg, "getShareOrgId").mockResolvedValue(orgId);
    vi.spyOn(pg, "getPublicShareView").mockResolvedValue(await store.getPublicShareView(rawToken));
    const queued = vi.fn(async () => { steps.push("queue"); });
    expect((await post({}, queued, pg)).status).toBe(200);
    expect(steps).toEqual(["audit", "commit", "queue"]);
    expect(queued).toHaveBeenCalledWith({ ...notice, orgId, batchId: draft.batchId });
  });
});
