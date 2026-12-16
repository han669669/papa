import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { parseArgs, dataApi, run } from "./orphan-workspaces.mjs";
import { checkPool, scanPage } from "../services/api/src/orphan-scan.ts";
import { withStore } from "../services/api/src/db/test-store.ts";
import { orphanRemovalId, removeDueOrg } from "../services/api/src/org-removal.ts";

it("defaults to dev dry-run and requires an explicit production grant even to list", () => {
  expect(parseArgs([], {})).toEqual({ stack: "PapaDevStack", apply: false });
  const prod = ["--stack", "PapaProdStack"];
  expect(() => parseArgs(prod, {})).toThrow("PAPA_ALLOW_PROD");
  expect(() => parseArgs([...prod, "--apply"], { PAPA_ALLOW_PROD: "true" })).toThrow("PAPA_ALLOW_PROD");
  expect(parseArgs(["--apply", ...prod], { PAPA_ALLOW_PROD: "yes" })).toEqual({ stack: "PapaProdStack", apply: true });
  for (const args of [["--stack"], ["--stack", "test"], [...prod, ...prod], ["--apply", "--apply"], ["--dry"]]) {
    expect(() => parseArgs(args, { PAPA_ALLOW_PROD: "yes" })).toThrow();
  }
});

it("treats only a missing Cognito user as absent, including disabled users as present", async () => {
  const send = vi.fn().mockResolvedValueOnce({ Enabled: false })
    .mockRejectedValueOnce(Object.assign(new Error(), { name: "UserNotFoundException" }))
    .mockRejectedValueOnce(Object.assign(new Error(), { name: "ResourceNotFoundException" }));
  const hasUser = checkPool("chosen", { send });
  const sub = randomUUID();
  expect(await hasUser(sub)).toBe(true);
  expect(send.mock.calls[0][0].input).toEqual({ UserPoolId: "chosen", Username: sub });
  expect(await hasUser(sub)).toBe(false);
  await expect(hasUser(sub)).rejects.toMatchObject({ name: "ResourceNotFoundException" });
  await expect(hasUser("invalid")).rejects.toThrow();
});

it("prints only operational fields across pages and never invokes removal on a dry run", async () => {
  const org = { org_id: randomUUID(), created: "2026-01-01", members: 1, brands: 2, briefs: 3 };
  const page = vi.fn().mockResolvedValueOnce({ after: org.org_id, orphans: [] })
    .mockResolvedValueOnce({ after: null, orphans: [{ ...org, name: "private", email: "private" }] });
  const remove = vi.fn();
  const print = vi.fn();
  await run(parseArgs([]), page, remove, print);
  expect(page).toHaveBeenLastCalledWith({ after: org.org_id, apply: false });
  expect(remove).not.toHaveBeenCalled();
  expect(print).toHaveBeenCalledExactlyOnceWith(JSON.stringify(org));
});

it("continues after daily removal wins a race and reports only the workspace it removed", async () => {
  const first = { org_id: randomUUID(), created: "2026-01-01", members: 1, brands: 0, briefs: 0 };
  const second = { ...first, org_id: randomUUID() };
  const remove = vi.fn().mockResolvedValueOnce({ statusCode: 409, body: "skipped" })
    .mockResolvedValueOnce({ statusCode: 200, body: "removed" });
  const print = vi.fn();
  await run({ apply: true }, async () => ({ after: null, orphans: [first, second] }), remove, print);
  expect(remove).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenNthCalledWith(1, first.org_id);
  expect(remove).toHaveBeenNthCalledWith(2, second.org_id);
  expect(print).toHaveBeenCalledExactlyOnceWith(JSON.stringify(second));
});

it("binds the owner secret and rolls back an incomplete Data API read", async () => {
  const send = vi.fn().mockResolvedValueOnce({ transactionId: "transaction" })
    .mockResolvedValueOnce({ records: [[{ stringValue: "active" }]], columnMetadata: [{ name: "status" }] })
    .mockResolvedValueOnce({}).mockResolvedValueOnce({});
  const transaction = dataApi({ DbClusterArn: "cluster", DbAdminSecretArn: "admin", DbSecretArn: "app" }, { send });
  await expect(transaction(async (query) => {
    expect(await query("SELECT status FROM org_memberships WHERE org_id = $1::uuid", randomUUID())).toEqual([{ status: "active" }]);
    await query("SELECT 1");
  })).rejects.toThrow("Incomplete");
  for (const [command] of send.mock.calls) expect(command.input.secretArn).toBe("admin");
  expect(send.mock.calls.at(-1)[0].constructor.name).toBe("RollbackTransactionCommand");
});

it("rechecks all active members under lock and removes only the orphan, retaining records on a storage fault", async () => {
  await withStore(async (store, pg) => {
    const gone = randomUUID();
    const existing = randomUUID();
    const { id } = await store.createOrg(gone, "gone@example.test", { name: "Gone", slug: "gone" });
    const { id: retained } = await store.createOrg(existing, "kept@example.test", { name: "Kept", slug: "kept" });
    const brand = await store.createBrand(id, gone, { name: "Tea", slug: "tea" });
    const product = await store.createProduct(id, gone, { brandId: brand.id, name: "Tea", slug: "tea", summary: "Tea" });
    const { draft } = await store.createBatch(id, gone, {
      brandId: brand.id, productId: product.id, treatment: "wild", title: "Tea", prompt: "A carton", verifiedFactIds: [],
    });
    const job = await store.queueRenderJob(id, gone, draft.id);
    await store.completeRenderJob(id, job.id, draft.id, "image.png", [], "pass");
    await pg.exec("SET app.orphan_scan = 'on'");
    expect((await pg.query("SELECT id FROM organisations")).rows).toHaveLength(0);
    await pg.exec("RESET app.orphan_scan; RESET ROLE");
    const transaction = (work) => pg.transaction((tx) =>
      work(async (sql, value) => (await tx.query(sql, value === undefined ? [] : [value])).rows));
    const scan = (apply, exists = async (sub) => sub === existing) => scanPage({ after: null, apply }, transaction, exists);
    expect((await scan(false)).orphans).toEqual([{ org_id: id, created: expect.any(String), members: 1, brands: 1, briefs: 1 }]);
    await expect(scan(true, async () => { throw new Error("Cognito offline"); })).rejects.toThrow("Cognito offline");
    await pg.query("INSERT INTO org_memberships (org_id,user_sub,email) VALUES ($1,$2,'other@example.test')", [id, existing]);
    expect((await scan(true)).orphans).toEqual([]);
    await pg.query("UPDATE org_memberships SET status = 'removed' WHERE org_id = $1 AND user_sub = $2", [id, existing]);
    await pg.query("UPDATE org_memberships SET status = 'removed' WHERE org_id = $1", [id]);
    expect((await scan(true)).orphans).toEqual([]);
    await pg.query("UPDATE org_memberships SET status = 'active' WHERE org_id = $1 AND user_sub = $2", [id, gone]);
    const remove = vi.fn().mockResolvedValue({ statusCode: 200, body: "removed" });
    await run({ apply: true }, ({ apply }) => scan(apply), remove, vi.fn());
    expect(remove).toHaveBeenCalledExactlyOnceWith(id);
    expect(orphanRemovalId({ removeOrphanId: id })).toBe(id);
    expect(orphanRemovalId({ removeOrphanId: id, requestContext: {} })).toBeUndefined();
    await pg.exec("SET ROLE papa_app");
    const deleteMediaKeys = vi.fn().mockRejectedValueOnce(new Error("storage down")).mockResolvedValue(undefined);
    const deps = { store, deleteMediaKeys };
    expect(await removeDueOrg(deps, retained)).toBe(false);
    expect(deleteMediaKeys).not.toHaveBeenCalled();
    await expect(removeDueOrg(deps, id)).rejects.toThrow("storage down");
    expect(await store.listOrgsPastKeep()).toEqual([id]);
    expect(await removeDueOrg(deps, id)).toBe(true);
    expect(deleteMediaKeys).toHaveBeenCalledWith(["image.png"]);
    expect(await removeDueOrg(deps, id)).toBe(false);
    await pg.exec("RESET ROLE");
    expect((await pg.query("SELECT id FROM organisations")).rows).toEqual([{ id: retained }]);
    expect((await pg.query("SELECT id FROM creative_batches")).rows).toEqual([]);
  });
}, 20000);
