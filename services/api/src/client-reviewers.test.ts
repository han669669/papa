import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { canChangeRole, canManageRole } from "@papa/domain";
import { createApp } from "./app.js";
import { withStore } from "./db/test-store.js";
import { renderReviewMail, type ReviewMail } from "./providers/mail.js";
import { sendReviewMail, type ReviewNotice } from "./review-mail.js";
import { createTestEnvelopeVault } from "./security/kms-vault.js";
import { imageVersion, MemoryPapaStore, selectedBrands, type CreatedBatch, type PapaStore, type RenderJobRecord } from "./store/repository.js";

it("requires explicit reviewer assignments even on legacy memberships", () => {
  const member = { role: "client_reviewer", status: "active", orgId: "org", userSub: "client", email: "", allBrands: true } as const;
  expect(selectedBrands(member)).toEqual([]);
  expect(selectedBrands({ ...member, allBrands: false, brandIds: ["one"] })).toEqual(["one"]);
  expect(canManageRole("admin", member.role)).toBe(true);
  expect(canManageRole("member", member.role)).toBe(false);
  expect(canChangeRole("admin", member.role, "member")).toBe(false);
  expect(canChangeRole("owner", member.role, "member")).toBe(true);
});

const key = (id: string) => `obj/${id}.png`;
const approve = (id: string) => ({ decision: "approved", imageVersion: imageVersion(key(id)) } as const);
const changes = (id: string) => ({
  ...approve(id), decision: "changes_requested" as const, note: "Use softer light", changes: [{ category: "lighting" as const }],
});

async function fixture(store: PapaStore = new MemoryPapaStore(createTestEnvelopeVault())) {
  const { id: orgId } = await store.createOrg("owner", "owner@example.test", { name: "Studio", slug: "studio" });
  const prefix = "/v1/orgs/" + orgId;
  const clientId = "https://agent.example.test/client.json";
  await store.createAgentGrant(orgId, "owner", { clientIdUrl: clientId, scopeMode: "owner_equivalent" });
  const signed = vi.fn(async () => "https://image.example.test/ad.png");
  const sent: ReviewMail[] = [];
  const link = "https://app.example.test";
  const enqueue = vi.fn(async (notice: ReviewNotice) => sendReviewMail(notice, store, async (mail) => {
    sent.push(mail);
    return true;
  }, link, () => 25_000));
  const inviteMail = vi.fn(async () => true);
  const app = createApp({
    store, stage: "test", region: "ap-southeast-2", webAppUrl: link, webClientId: "web",
    verifyToken: async (token) => token === "agent"
      ? { sub: "client", scope: "papa/org", clientId }
      : { sub: token, scope: "papa/org", clientId: "web" },
    resolveVerifiedEmail: async (sub) => sub + "@example.test",
    exportStorage: { presignDownload: signed, writeArtifact: async () => {}, deleteMediaKeys: async () => {} },
    enqueueReviewMail: enqueue, sendInviteMail: inviteMail, billingLock: true,
    billing: { stripe: {
      createCustomer: async () => "cus_1", closeCheckoutSession: async () => "expired",
      createCheckoutSession: async ({ expiresAt }) => ({ id: "cs_1", url: link, expiresAt }),
      createPortalSession: async () => link,
    } },
  });
  const call = (method: string, path: string, body?: object, sub = "client") =>
    app.request("https://api.example.test" + path, {
      method, headers: { authorization: "Bearer " + sub, "content-type": "application/json" }, body: JSON.stringify(body),
    });
  const plan = (status: "active" | "canceled" | "incomplete") => store.updateOrgBilling(orgId, { id: randomUUID(), type: "test" }, async () => ({
    stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1", plan: "team", status, extraBrands: 0, trialEnd: null,
    currentPeriodEnd: new Date(Date.now() + 86400000).toISOString(), cancelAtPeriodEnd: false,
  }));
  await plan("active");
  for (const [sub, role, actor] of [
    ["admin", "admin", "owner"], ["staff", "member", "owner"], ["client", "client_reviewer", "admin"], ["second", "client_reviewer", "owner"],
  ] as const) {
    const res = await call("POST", prefix + "/invites", { role, email: sub + "@example.test" }, actor);
    expect(res.status).toBe(201);
    const { token } = await res.json() as { token: string };
    expect(await (await call("POST", "/v1/invites/accept", { token }, sub)).json()).toEqual({ orgId, role });
  }
  expect(inviteMail).toHaveBeenLastCalledWith(expect.objectContaining({ roleLabel: "a Client reviewer" }));
  const visible = await store.createBrand(orgId, "owner", { name: "Visible", slug: "visible" });
  const hidden = await store.createBrand(orgId, "owner", { name: "Private", slug: "private" });
  async function ad(brandId = visible.id, state: "final" | "approved" | "pending" | "rejected" = "final") {
    const product = (await store.createProduct(orgId, "owner", { name: "Cola", slug: randomUUID(), brandId, summary: "" }))!;
    const { batch, draft } = await store.createBatch(orgId, "owner", {
      brandId, productId: product.id, title: "Summer", treatment: "wild", prompt: "Private instructions", verifiedFactIds: [],
    }) as CreatedBatch;
    async function render(id: string) {
      const job = await store.queueRenderJob(orgId, "owner", id) as RenderJobRecord;
      await store.claimRenderJob(orgId, job.id);
      await store.completeRenderJob(orgId, job.id, id, key(id), [], "pass");
      if (state !== "pending") await store.setCreativeApproval(orgId, "owner", id, {
        approvalState: state === "rejected" ? state : "approved", reviewedMediaKey: key(id),
      });
    }
    await render(draft.id);
    if (state !== "final") return { id: draft.id, batchId: batch.id, draftId: draft.id };
    const final = await store.promoteToFinal(orgId, "owner", draft.id);
    if (!final.ok) throw new Error(final.reason);
    await render(final.finalCreative.id);
    return { id: final.finalCreative.id, batchId: batch.id, draftId: draft.id };
  }
  const assign = (brandIds: string[], sub = "client", actor = "admin") =>
    call("PUT", prefix + "/members/" + sub + "/brands", { allBrands: false, brandIds }, actor);
  const review = async () => (await call("GET", prefix + "/review")).json();
  const decide = (id: string, body: object, sub?: string) => call("POST", prefix + "/review/" + id + "/decision", body, sub);
  return { app, store, orgId, prefix, call, assign, review, decide, ad, visible, hidden, sent, enqueue, signed, plan };
}

it("returns 403 on every internal workspace route, including reads and direct links", async () => {
  const t = await fixture();
  await t.assign([t.visible.id]);
  const routes = t.app.routes.filter((r) => r.path.startsWith("/v1/orgs/:orgId") && !["ALL", "OPTIONS"].includes(r.method));
  expect(routes.length).toBeGreaterThan(50);
  for (const { method, path } of routes) {
    const url = path.replace("/v1/orgs/:orgId", t.prefix);
    if (method === "GET" && [t.prefix + "/brands", t.prefix + "/review"].includes(url)) continue;
    if (method === "POST" && url === t.prefix + "/review/:creativeId/decision") continue;
    const res = await t.call(method, url.replace(/:[a-zA-Z]+/g, t.visible.id), method === "GET" ? undefined : {});
    expect(res.status, method + " " + path).toBe(403);
  }
  expect(t.signed).not.toHaveBeenCalled();
});

async function decisions(t: Awaited<ReturnType<typeof fixture>>) {
  const { orgId, store, visible, hidden, call, prefix, decide, review, assign, signed, sent } = t;
  const ad = await t.ad();
  const other = await t.ad(hidden.id);
  expect(await review()).toEqual({ brands: [], creatives: [] });
  expect((await call("PUT", prefix + "/members/client/brands", { allBrands: true }, "owner")).status).toBe(403);
  expect((await assign([visible.id])).status).toBe(200);
  expect((await assign([hidden.id], "staff", "owner")).status).toBe(200);
  const brands = [{ id: visible.id, name: visible.name }];
  expect(await (await call("GET", prefix + "/brands")).json()).toEqual({ allBrands: false, brands });
  expect(await review()).toEqual({ brands, creatives: [{
    id: ad.id, stage: "final", batchId: ad.batchId, briefTitle: "Summer", brandId: visible.id,
    approvalState: "approved", canApprove: true, imageVersion: approve(ad.id).imageVersion, imageUrl: "https://image.example.test/ad.png",
  }] });
  expect(signed).toHaveBeenCalledExactlyOnceWith(key(ad.id), 60);
  for (const id of [other.id, ad.draftId, randomUUID()]) expect((await decide(id, approve(id))).status).toBe(404);
  expect((await decide(ad.id, approve(ad.id), "owner")).status).toBe(403);
  expect((await decide(ad.id, approve(ad.id), "agent")).status).toBe(401);
  expect((await decide(ad.id, approve(other.id))).status).toBe(409);
  expect((await decide(ad.id, { ...approve(ad.id), decision: "rejected" })).status).toBe(400);
  expect((await decide(ad.id, { ...approve(ad.id), decision: "changes_requested" })).status).toBe(400);
  expect(sent).toHaveLength(0);
  expect((await decide(ad.id, changes(ad.id))).status).toBe(200);
  expect(await store.listChangeRequests(orgId, { creativeId: ad.id })).toMatchObject([{ category: "lighting", source: "workspace" }]);
  expect(sent.map((m) => m.to).sort()).toEqual(["admin@example.test", "owner@example.test"]);
  expect(renderReviewMail(sent[0]!).text).toContain("signed in");
  expect(sent[0]).toMatchObject({ decision: "changes_requested", note: "Use softer light" });
  await assign([visible.id], "staff");
  expect((await decide(ad.id, approve(ad.id))).status).toBe(200);
  expect(sent.slice(2).map((m) => m.to).sort()).toEqual(["admin@example.test", "owner@example.test", "staff@example.test"]);
  const audit = (await store.listAuditEvents(orgId)).filter((e) => e.action === "creative.approval" && e.metadata.actorSub === "client");
  expect(audit.map((e) => e.outcome).sort()).toEqual(["approved", "changes_requested"]);
  expect(audit.every((e) => e.targetId === ad.id)).toBe(true);
  return ad;
}

it("checks assignments and image versions, then attributes each decision and emails just the assigned team", async () => {
  const t = await fixture();
  const ad = await decisions(t);
  t.enqueue.mockRejectedValueOnce(new Error("queue offline"));
  expect((await t.decide(ad.id, changes(ad.id))).status).toBe(200);
  expect(await t.review()).toMatchObject({ creatives: [{ approvalState: "changes_requested" }] });
  await t.assign([]);
  expect((await t.decide(ad.id, approve(ad.id))).status).toBe(404);
});

it("uses only live shares for approved drafts and honours view-only links and revocation", async () => {
  const t = await fixture();
  await t.assign([t.visible.id]);
  const share = (batchId: string, canApprove: boolean) => t.store.createShareLink(t.orgId, "owner", {
    batchId, canApprove, label: "Client", expiresInHours: 1,
  });
  for (const state of ["pending", "rejected"] as const) await share((await t.ad(t.visible.id, state)).batchId, true);
  const ad = await t.ad(t.visible.id, "approved");
  expect(await t.review()).toMatchObject({ creatives: [] });
  const read = await share(ad.batchId, false);
  expect(await t.review()).toMatchObject({ creatives: [{ id: ad.id, canApprove: false }] });
  expect((await t.decide(ad.id, approve(ad.id))).status).toBe(403);
  const write = await share(ad.batchId, true);
  expect((await t.decide(ad.id, approve(ad.id))).status).toBe(200);
  for (const link of [read, write]) await t.store.revokeShareLink(t.orgId, "owner", link!.share.id);
  expect((await t.decide(ad.id, approve(ad.id))).status).toBe(404);
  expect(await t.review()).toMatchObject({ creatives: [] });
  await share(ad.batchId, true);
  expect((await t.decide(ad.id, changes(ad.id))).status).toBe(200);
  expect(await t.review()).toMatchObject({ creatives: [] });
});

it("limits even an owner-equivalent MCP grant to current reviewer reads", async () => {
  const t = await fixture();
  const ad = await t.ad();
  const hidden = await t.ad(t.hidden.id);
  await t.assign([t.visible.id]);
  async function rpc(method: string, params: object) {
    const res = await t.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method, params }, "agent");
    expect(res.status).toBe(200);
    return (await res.json() as { result: { tools: { name: string }[]; isError?: boolean; content: { text: string }[] } }).result;
  }
  const tool = (name: string, args = {}) => rpc("tools/call", { name, arguments: args });
  for (const { name } of (await rpc("tools/list", {})).tools) {
    if (["workspace_ping", "workspaces_list", "rules_get", "brands_list", "creatives_list", "creative_media_url"].includes(name)) continue;
    expect((await tool(name)).isError, name).toBe(true);
  }
  expect(JSON.parse((await tool("brands_list")).content[0]!.text)).toEqual({ brands: [{ id: t.visible.id, name: "Visible" }] });
  expect(JSON.parse((await tool("creatives_list")).content[0]!.text)).toMatchObject({ creatives: [{ id: ad.id }] });
  const media = await tool("creative_media_url", { creativeId: ad.id });
  expect(JSON.parse(media.content[0]!.text)).toEqual({
    url: "https://image.example.test/ad.png", mediaKey: key(ad.id), expiresInSeconds: 300,
  });
  for (const creativeId of [ad.draftId, hidden.id]) expect((await tool("creative_media_url", { creativeId })).isError).toBe(true);
  expect((await tool("creative_media_url", { creativeId: ad.id, version: "previous" })).isError).toBe(true);
  await t.assign([]);
  expect((await tool("creative_media_url", { creativeId: ad.id })).isError).toBe(true);
  expect(t.signed).toHaveBeenCalledExactlyOnceWith(key(ad.id), 300);
});

it.each(["incomplete", "canceled", "disputed"] as const)("keeps %s workspaces view-only in both the API and the transaction", async (status) => {
  const t = await fixture();
  const { id } = await t.ad();
  await t.assign([t.visible.id]);
  if (status === "disputed") {
    await t.store.setOrgDispute(t.orgId, { id: randomUUID(), type: "test" }, async () => ({ id: "dispute", open: true }));
  } else await t.plan(status);
  expect(await t.review()).toMatchObject({ creatives: [{ id, canApprove: false }] });
  expect((await t.decide(id, changes(id))).status).toBe(403);
  expect(await t.store.decideReview(t.orgId, "client", id, approve(id), true)).toBe("view_only");
  expect(t.sent).toHaveLength(0);
});

it("applies reviewer invitations, tenant isolation and transactional rollback in PostgreSQL", () =>
  withStore(async (store, pg) => {
    const t = await fixture(store);
    const ad = await decisions(t);
    const other = await store.createOrg("owner", "owner@example.test", { name: "Other", slug: "other" });
    expect(await store.listReviewAds(other.id, [t.visible.id])).toEqual([]);
    expect(await store.decideReview(other.id, "client", ad.id, approve(ad.id), true)).toBeNull();
    await pg.exec("RESET ROLE; REVOKE INSERT ON audit_events FROM papa_app; SET ROLE papa_app");
    await expect(store.decideReview(t.orgId, "client", ad.id, changes(ad.id), true)).rejects.toThrow(/audit_events/);
    expect(await t.review()).toMatchObject({ creatives: [{ approvalState: "approved" }] });
    expect(await store.listChangeRequests(t.orgId, { creativeId: ad.id })).toHaveLength(1);
  }), 30000);
