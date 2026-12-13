import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createApp } from "./app.js";
import { withStore } from "./db/test-store.js";
import { createTestEnvelopeVault } from "./security/kms-vault.js";
import { MemoryPapaStore, selectedBrands, type CreatedBatch, type PapaStore } from "./store/repository.js";

it("defaults to all brands, ignores stale manager restrictions and grants nothing for an empty selection", () => {
  const member = { orgId: "org", userSub: "sub", email: "person@example.test", role: "member", status: "active" } as const;
  expect(selectedBrands(member)).toBeUndefined();
  expect(selectedBrands({ ...member, allBrands: false })).toEqual([]);
  expect(selectedBrands({ ...member, allBrands: false, brandIds: ["one"] })).toEqual(["one"]);
  for (const role of ["owner", "admin"] as const) {
    expect(selectedBrands({ ...member, role, allBrands: false, brandIds: [] })).toBeUndefined();
  }
});

async function sample(store: PapaStore, orgId: string, name: string) {
  const brand = await store.createBrand(orgId, "owner", { name, slug: name });
  const brandId = brand.id;
  const product = (await store.createProduct(orgId, "owner", { brandId, name, slug: name, summary: name }))!;
  const productId = product.id;
  const campaign = await store.createCampaign(orgId, "owner", { brandId, productId, name, targetMarket: "SG" });
  if (!campaign || typeof campaign === "string") throw new Error("Missing campaign");
  const fact = (await store.addFact(orgId, "owner", { brandId, productId, claim: name, verified: false }))!;
  const logo = (await store.createVisualReference(orgId, "owner", { brandId, kind: "logo", label: name, contentType: "image/png" }))!;
  const { batch, draft } = await store.createBatch(orgId, "owner", {
    brandId, productId, campaignId: campaign.id, treatment: "wild", title: name, prompt: "A bottle on stone", verifiedFactIds: [],
  }) as CreatedBatch;
  await store.setCreativeApproval(orgId, "owner", draft.id, { approvalState: "changes_requested", changes: [{ category: "colour" }] });
  const [change] = await store.listChangeRequests(orgId, { creativeId: draft.id });
  const link = await store.createShareLink(orgId, "owner", { batchId: batch.id, label: name, canApprove: true, expiresInHours: 24 });
  return { brandId, productId, campaignId: campaign.id, batchId: batch.id, creativeId: draft.id, refId: logo.id,
    changeRequestId: change!.id, shareId: link!.share.id, factId: fact.id };
}

async function fixture(store: PapaStore) {
  const { id: orgId } = await store.createOrg("owner", "owner@example.test", { name: "Studio", slug: "studio" });
  const other = await store.createOrg("owner", "owner@example.test", { name: "Other", slug: "other" });
  const foreign = await store.createBrand(other.id, "owner", { name: "Foreign", slug: "foreign" });
  for (const role of ["member", "admin"] as const) {
    const email = role + "@example.test";
    const invite = await store.createInvite(orgId, "owner", { role, email });
    if (!invite || typeof invite === "string") throw new Error("Missing invite");
    await store.acceptInvite(invite.rawToken, role, email);
  }
  const shown = await sample(store, orgId, "visible");
  const hidden = await sample(store, orgId, "private");
  const clientId = "https://agent.example.test/client.json";
  await store.createAgentGrant(orgId, "owner", { clientIdUrl: clientId, scopeMode: "owner_equivalent" });
  const app = createApp({ stage: "test", region: "ap-southeast-2", store,
    verifyToken: async (sub) => ({ sub, scope: "papa/org", clientId }),
  });
  const call = (method: string, path: string, body?: object, sub = "member") =>
    app.request("https://api.example.test" + (path === "/mcp" ? path : `/v1/orgs/${orgId}/${path}`), {
      method, headers: { authorization: "Bearer " + sub, "content-type": "application/json" }, body: JSON.stringify(body),
    });
  async function tool(name: string, args: object = {}, sub = "member") {
    const res = await call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, sub);
    expect(res.status, name).toBe(200);
    const { result } = await res.json() as { result: { isError?: boolean; structuredContent?: { error: string }; content: { text: string }[] } };
    return result.isError ? result.structuredContent : JSON.parse(result.content[0]!.text);
  }
  const assign = (body: object, actor = "owner", target = "member") => call("PUT", `members/${target}/brands`, body, actor);
  return { orgId, other, foreign, shown, hidden, call, tool, assign };
}

const memory = () => new MemoryPapaStore(createTestEnvelopeVault());

it("only managers can change an active Member, with one Activity entry per successful save", async () => {
  const store = memory();
  const { orgId, shown, hidden, foreign, call, tool, assign } = await fixture(store);
  const selection = { allBrands: false, brandIds: [shown.brandId] };
  expect(await (await call("GET", "brands")).json()).toMatchObject({ allBrands: true, brands: expect.arrayContaining([
    expect.objectContaining({ id: shown.brandId }), expect.objectContaining({ id: hidden.brandId }),
  ]) });
  expect((await assign(selection, "member")).status).toBe(403);
  for (const target of ["admin", "owner", "unknown"]) expect((await assign(selection, "owner", target)).status).toBe(404);
  expect((await assign({ allBrands: "false" })).status).toBe(400);
  expect((await assign({ allBrands: true, brandIds: [foreign.id] })).status).toBe(404);
  const saved = await assign({ allBrands: false, brandIds: [shown.brandId, shown.brandId.toUpperCase()] }, "admin");
  expect(await saved.json()).toMatchObject({ member: selection });
  for (const role of ["admin", "owner"]) {
    expect((await tool("brands_list", {}, role)).brands).toHaveLength(2);
    expect(await (await call("GET", "members", undefined, role)).json()).toMatchObject({
      members: expect.arrayContaining([expect.objectContaining(selection)]),
    });
  }
  expect(await (await call("GET", "members")).text()).not.toContain("brandIds");
  expect((await assign({ allBrands: false, brandIds: [hidden.brandId, foreign.id] })).status).toBe(404);
  expect(await store.getMembership(orgId, "member")).toMatchObject(selection);
  const events = (await store.listAuditEvents(orgId)).filter((e) => e.action === "member.brands");
  expect(events).toMatchObject([{ targetId: "member", metadata: { actorSub: "admin", ...selection } }]);
  expect((await assign({ allBrands: false })).status).toBe(200);
  expect(await tool("brands_list")).toEqual({ brands: [] });
  expect(await (await call("GET", "brands")).json()).toEqual({ allBrands: false, brands: [] });
  expect((await assign({ allBrands: true })).status).toBe(200);
  expect((await tool("brands_list")).brands).toHaveLength(2);
  await assign(selection);
  await store.setMemberRole(orgId, "owner", "member", "admin");
  expect((await tool("brands_list")).brands).toHaveLength(2);
  await store.setMemberRole(orgId, "owner", "member", "member");
  expect((await tool("brands_list")).brands).toHaveLength(2);
});

it("clears assignments on removal and starts a new invitation with all brands", async () => {
  const store = memory();
  const { orgId, shown, assign, tool } = await fixture(store);
  expect((await assign({ allBrands: false, brandIds: [shown.brandId] })).status).toBe(200);
  await store.removeMember(orgId, "owner", "member");
  expect((await assign({ allBrands: true })).status).toBe(404);
  const email = "member@example.test";
  const invite = await store.createInvite(orgId, "owner", { role: "member", email });
  if (!invite || typeof invite === "string") throw new Error("Missing new invitation");
  await store.acceptInvite(invite.rawToken, "member", email);
  expect(await store.getMembership(orgId, "member")).toMatchObject({ allBrands: true, brandIds: [] });
  expect((await tool("brands_list")).brands).toHaveLength(2);
});

async function checkLists(store: PapaStore) {
  const f = await fixture(store);
  const { shown, hidden, assign, call, tool, orgId } = f;
  expect((await assign({ allBrands: false, brandIds: [shown.brandId] })).status).toBe(200);
  const lists: [string, string, string, object?][] = [
    ["brands", "brands_list", shown.brandId],
    ["products", "products_list", shown.productId],
    ["campaigns", "campaign_list", shown.campaignId],
    ["batches", "batches_list", shown.batchId],
    ["creatives", "creatives_list", shown.creativeId],
    ["change-requests", "change_requests_list", shown.changeRequestId],
    ["shares", "share_links_list", shown.shareId],
    [`brands/${shown.brandId}/facts`, "brand_facts_list", shown.factId, { brandId: shown.brandId }],
    [`brands/${shown.brandId}/references`, "visual_references_list", shown.refId],
    ["search?q=visible", "workspace_search", shown.brandId, { q: "visible" }],
  ];
  for (const [path, name, expected, args] of lists) {
    const res = await call("GET", path);
    expect(res.status, path).toBe(200);
    for (const output of [await res.text(), JSON.stringify(await tool(name, args))]) {
      expect(output, name).toContain(expected);
      for (const id of Object.values(hidden)) expect(output, name).not.toContain(id);
      expect(output, name).not.toContain("private");
    }
  }
  for (const [path, name, args, key] of [
    [`brands/${hidden.brandId}/facts`, "brand_facts_list", { brandId: hidden.brandId }, "facts"],
    [`brands/${hidden.brandId}/references`, "visual_references_list", { brandId: hidden.brandId }, "references"],
    [`products?brandId=${hidden.brandId}`, "products_list", { brandId: hidden.brandId }, "products"],
    [`creatives?batchId=${hidden.batchId}`, "creatives_list", { batchId: hidden.batchId }, "creatives"],
    ["search?q=private", "workspace_search", { q: "private" }, "hits"],
  ] as const) {
    expect(await (await call("GET", path)).json()).toMatchObject({ [key]: [] });
    expect(await tool(name, args)).toMatchObject({ [key]: [] });
  }
  for (const [batchId, allowed] of [[shown.batchId, true], [hidden.batchId, false], [undefined, false]] as const) {
    const team = await store.getReviewMailTeam(orgId, batchId);
    expect(team?.recipients.includes("member@example.test")).toBe(allowed);
    expect(team?.recipients).toContain("owner@example.test");
  }
  return f;
}

it("filters lists, search and mail and checks every referenced resource on REST and MCP", async () => {
  const { call, tool, hidden, shown } = await checkLists(memory());
  const { brandId, productId, campaignId, batchId, creativeId, shareId, refId, changeRequestId } = hidden;
  const exportId = randomUUID();
  const actions: [string, string, string, object][] = [
    ["POST", "brands", "brand_create", { name: "Other", slug: "other", brandId: shown.brandId }],
    ["PATCH", `brands/${brandId}`, "brand_update", { brandId, noLogo: true }],
    ["POST", "products", "product_create", { brandId, name: "Tea", slug: "tea" }],
    ["PATCH", `products/${productId}`, "product_update", { productId, brandId: shown.brandId }],
    ["POST", `brands/${brandId}/facts`, "brand_fact_add", { brandId, claim: "New claim" }],
    ["POST", "research", "research_search", { brandId, query: "Tea prices" }],
    ["POST", `brands/${brandId}/references`, "visual_reference_create", { brandId, kind: "logo" }],
    ["POST", `brands/${shown.brandId}/references/${refId}/verify`, "visual_reference_verify", { refId }],
    ["DELETE", `brands/${shown.brandId}/references/${refId}`, "visual_reference_delete", { refId }],
    ["POST", "campaigns", "campaign_create", { brandId, productId }],
    ["PATCH", `campaigns/${campaignId}`, "campaign_update", { campaignId }],
    ["POST", "batches", "batch_create", { brandId: shown.brandId, productId: shown.productId, campaignId }],
    ["POST", "batches", "batch_create", { brandId: shown.brandId, verifiedFactIds: [hidden.factId] }],
    ["GET", `creatives/${creativeId}/media`, "creative_media_url", { creativeId }],
    ["POST", `creatives/${creativeId}/render`, "creative_render", { creativeId }],
    ["POST", `creatives/${creativeId}/refine`, "creative_refine", { creativeId }],
    ["POST", `creatives/${shown.creativeId}/refine`, "creative_refine", { creativeId: shown.creativeId, changeRequestIds: [changeRequestId] }],
    ["POST", `creatives/${creativeId}/qa`, "creative_record_qa", { creativeId }],
    ["POST", `creatives/${creativeId}/approval`, "creative_set_approval", { creativeId, approvalState: "approved" }],
    ["POST", `creatives/${creativeId}/promote-final`, "creative_promote_final", { creativeId }],
    ["PATCH", `change-requests/${changeRequestId}`, "change_request_resolve", { changeRequestId, status: "done" }],
    ["POST", "shares", "share_link_create", { batchId }],
    ["POST", `shares/${shareId}/revoke`, "share_link_revoke", { shareId }],
    ["POST", "exports", "export_create", { batchId }],
    ["GET", "exports", "exports_list", {}],
    ["GET", `exports/${exportId}/download`, "export_download_url", { exportId }],
  ];
  for (const [method, path, name, args] of actions) {
    const res = await call(method, path, method === "GET" ? undefined : args);
    expect(res.status, path).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(await tool(name, args), name).toMatchObject({ error: "forbidden" });
  }
  expect(await tool("visual_reference_import", { brandId: shown.brandId, productId })).toMatchObject({ error: "forbidden" });
  expect((await call("GET", `shares/${shareId}/link`)).status).toBe(403);
  for (const path of [`brands/${brandId}`, `products/${productId}`, `creatives/${creativeId}`]) {
    expect((await call("DELETE", path)).status).toBe(403);
  }
  expect((await call("PATCH", `brands/${shown.brandId}`, { noLogo: true })).status).toBe(200);
  expect(await tool("brand_update", { brandId: shown.brandId, noLogo: false })).toMatchObject({ brand: { noLogo: false } });
});

it("keeps a restricted campaign retry specific to the assigned product, even with another campaign's id", async () => {
  const { assign, shown, hidden, call, tool } = await fixture(memory());
  await assign({ allBrands: false, brandIds: [shown.brandId] });
  const input = { id: hidden.campaignId, brandId: shown.brandId, productId: shown.productId, name: "Winter", targetMarket: "SG" };
  const first = await call("POST", "campaigns", input);
  expect(first.status).toBe(201);
  const { campaign } = await first.json() as { campaign: { id: string } };
  expect(campaign.id).not.toBe(hidden.campaignId);
  expect(await tool("campaign_create", input)).toMatchObject({ campaign: { id: campaign.id, name: "Winter" } });
});

it("applies the same filters in PostgreSQL, including direct checks, deleted ads and ownership transfer", () =>
  withStore(async (store) => {
    const { orgId, shown, hidden, call, assign, tool } = await checkLists(store);
    const ids = [shown.brandId];
    expect(await store.allowsBrandRefs(orgId, ids, { ...shown, verifiedFactIds: [shown.factId] })).toBe(true);
    for (const [key, id] of Object.entries(hidden)) {
      const ref = key === "factId" ? { verifiedFactIds: [id] } : { [key]: id };
      expect(await store.allowsBrandRefs(orgId, ids, { ...shown, ...ref }), key).toBe(false);
    }
    const visible = await store.deleteItem(orgId, "member", "creative", shown.creativeId);
    const other = await store.deleteItem(orgId, "owner", "creative", hidden.creativeId);
    if (!visible.ok || !other.ok) throw new Error("Missing deleted drafts");
    expect(await (await call("GET", "deleted")).json()).toMatchObject({ deleted: [{ id: visible.deleted.id }] });
    expect((await call("POST", `deleted/${other.deleted.id}/restore`)).status).toBe(403);
    expect((await call("POST", `deleted/${visible.deleted.id}/restore`)).status).toBe(200);
    await store.setMemberRole(orgId, "owner", "member", "admin");
    expect(await store.getMembership(orgId, "member")).toMatchObject({ allBrands: true, brandIds: [] });
    await store.setMemberRole(orgId, "owner", "member", "member");
    expect((await assign({ allBrands: false })).status).toBe(200);
    expect((await tool("creatives_list")).creatives).toEqual([]);
    await store.transferOwnership(orgId, "owner", "member");
    expect(await store.getMembership(orgId, "member")).toMatchObject({ role: "owner", allBrands: true, brandIds: [] });
  }), 20000);

async function checkPausedReferences(store: PapaStore) {
  const { orgId, shown, hidden, call, tool, assign } = await fixture(store);
  await store.updateOrgBilling(orgId, null, async () => ({
    stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1", status: "active", plan: "solo",
    extraBrands: 0, trialEnd: null, currentPeriodEnd: new Date(Date.now() + 30 * 86400_000).toISOString(), cancelAtPeriodEnd: false,
  }));
  expect(await store.setOpenBrands(orgId, "owner", [shown.brandId])).toMatchObject({ ok: true, paused: 1 });
  const open = { brandId: shown.brandId, verifiedFactIds: [shown.factId], changeRequestId: shown.changeRequestId, shareId: shown.shareId };
  expect(await store.brandHold(orgId, open)).toBeNull();
  for (const ref of [
    { verifiedFactIds: [shown.factId, hidden.factId] },
    { changeRequestIds: [shown.changeRequestId, hidden.changeRequestId] },
    { changeRequestId: hidden.changeRequestId },
    { shareId: hidden.shareId },
  ]) {
    expect(await store.brandHold(orgId, { ...open, ...ref })).toBe("paused");
  }
  const input = { brandId: shown.brandId, verifiedFactIds: [shown.factId, hidden.factId] };
  expect(await (await call("POST", "batches", input)).json()).toMatchObject({ error: "brand_paused" });
  expect(await tool("batch_create", input)).toMatchObject({ error: "refused" });
  await assign({ allBrands: false, brandIds: [shown.brandId] });
  expect((await call("POST", "batches", input)).status).toBe(403);
  expect(await tool("batch_create", input)).toMatchObject({ error: "forbidden" });
}

it("checks paused references after brand access in memory", () => checkPausedReferences(memory()));

it("checks paused references with the app role and migration privileges", () =>
  withStore(async (store, pg) => {
    const privileges = await pg.query(`
      SELECT has_table_privilege('org_house_plan', 'SELECT') AS read_plan,
             has_table_privilege('org_house_plan', 'INSERT, UPDATE, DELETE') AS write_plan,
             has_table_privilege('plan_mail', 'DELETE') AS delete_mail
    `);
    expect(privileges.rows).toEqual([{ read_plan: true, write_plan: false, delete_mail: false }]);
    await checkPausedReferences(store);
  }), 20000);

it("forces tenant RLS, rolls back failed Activity and clears grants on soft and hard brand deletion", () =>
  withStore(async (store, pg) => {
    const { orgId, shown, other, foreign, assign } = await fixture(store);
    const select = { allBrands: false, brandIds: [shown.brandId] };
    expect(await store.getMembership(orgId, "member")).toMatchObject({ allBrands: true, brandIds: [] });
    expect((await assign(select)).status).toBe(200);
    expect((await assign({ allBrands: false, brandIds: [foreign.id] })).status).toBe(404);
    const table = await pg.query("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'member_brand_access'");
    expect(table.rows).toEqual([{ relforcerowsecurity: true }]);
    const inOrg = (id: string, sql: string, params: string[] = []) => pg.transaction(async (tx) => {
      await tx.query("SELECT set_config('app.org_id', $1, true)", [id]);
      return (await tx.query(sql, params)).rows;
    });
    const read = "SELECT brand_id FROM member_brand_access";
    expect(await inOrg(orgId, read)).toEqual([{ brand_id: shown.brandId }]);
    expect(await inOrg(other.id, read)).toEqual([]);
    const insert = "INSERT INTO member_brand_access (org_id, user_sub, brand_id) VALUES ($1, 'member', $2)";
    await expect(inOrg(other.id, insert, [orgId, shown.brandId])).rejects.toMatchObject({ code: "42501" });
    await expect(inOrg(orgId, insert, [orgId, foreign.id])).rejects.toMatchObject({ code: "23503" });
    await pg.exec("RESET ROLE; REVOKE INSERT ON audit_events FROM papa_app; SET ROLE papa_app");
    await expect(store.setMemberBrands(orgId, "owner", "member", { allBrands: true, brandIds: [] })).rejects.toMatchObject({
      code: "42501", message: "permission denied for table audit_events",
    });
    expect(await store.getMembership(orgId, "member")).toMatchObject(select);
    await pg.exec("RESET ROLE; GRANT INSERT ON audit_events TO papa_app; SET ROLE papa_app");
    expect(await store.deleteItem(orgId, "owner", "brand", shown.brandId)).toMatchObject({ ok: true });
    expect(await inOrg(orgId, read)).toEqual([]);
    expect((await assign(select)).status).toBe(404);
    const fresh = await store.createBrand(orgId, "owner", { name: "New", slug: "new" });
    expect((await assign({ allBrands: false, brandIds: [fresh.id] })).status).toBe(200);
    await inOrg(orgId, "DELETE FROM brands WHERE id = $1", [fresh.id]);
    expect(await store.getMembership(orgId, "member")).toMatchObject({ allBrands: false, brandIds: [] });
  }), 20000);
