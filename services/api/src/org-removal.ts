import { subscriptionEnded } from "./billing/closed.js";
import type { OrgBillingRecord, OrgPlanStep, PapaStore } from "./store/repository.js";

export interface OrgRemovalDeps {
  store: Pick<PapaStore, "listOrgsPastKeep" | "collectOrgMediaKeys" | "removeExpiredOrg" | "endExpiredOrgPlan">;
  deleteMediaKeys?: (keys: string[]) => Promise<void>;
  purgeSearch?: (orgId: string) => Promise<void>;
  /** Ends the workspace's plan at Stripe at once. The store runs it under the workspace's lock, just before the records go. It throws when Stripe cannot be reached. */
  endPlan?: (orgId: string, billing: OrgBillingRecord | null) => Promise<void>;
}

/** The daily schedule sends this event to the API function. A web request cannot have this shape. */
export function isRemovalEvent(event: unknown): boolean {
  const e = event as { removeClosedOrgs?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.removeClosedOrgs === true && e.requestContext === undefined);
}

/**
 * Removes each workspace past its 30 days or marked for early removal: its plan ends, then its files, its search
 * entries, then its records (with the plan checked once more in that step). The records go last: they name the files, so a fault before them leaves the workspace on the
 * list and the next day does all of it again. Neither expired nor early removals can be restored, so no
 * Owner can open one whose files are gone. A fault stops the run with an error, so the function's alarm tells us.
 */
export async function removeExpiredOrgs(deps: OrgRemovalDeps): Promise<number> {
  let removed = 0;
  for (const orgId of await deps.store.listOrgsPastKeep()) {
    if (await removeDueOrg(deps, orgId)) removed += 1;
  }
  return removed;
}

export function removalPlanStep(deps: OrgRemovalDeps, orgId: string): OrgPlanStep<void> {
  return async ({ billing }) => {
    if (deps.endPlan) await deps.endPlan(orgId, billing);
    else if (billing && !subscriptionEnded(billing.status)) throw new Error("Plan service unavailable.");
  };
}

/** The operator can target a single committed removal. Check eligibility before touching its files. */
export async function removeDueOrg(deps: OrgRemovalDeps, orgId: string): Promise<boolean> {
  const eligible = await deps.store.endExpiredOrgPlan(orgId, removalPlanStep(deps, orgId));
  return eligible && await finishOrgRemoval(deps, orgId) !== null;
}

export function orphanRemovalId(event: unknown): string | undefined {
  if (!event || typeof event !== "object" || Object.keys(event).length !== 1 || !("removeOrphanId" in event)) return;
  const id = event.removeOrphanId;
  return typeof id === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id : undefined;
}

async function deleteFiles(keys: string[], remove: OrgRemovalDeps["deleteMediaKeys"]) {
  if (keys.length === 0) return;
  if (!remove) throw new Error("media_storage_unavailable");
  await remove(keys);
}

/** Only after expiry or a committed Owner decision, when restoration is impossible. */
export async function finishOrgRemoval(deps: OrgRemovalDeps, orgId: string): Promise<number | null> {
  const mediaKeys = await deps.store.collectOrgMediaKeys(orgId);
  await deleteFiles(mediaKeys, deps.deleteMediaKeys);
  await deps.purgeSearch?.(orgId);
  // A plan that came in during cleanup must end under the lock before the records go.
  const removed = await deps.store.removeExpiredOrg(orgId, removalPlanStep(deps, orgId));
  return removed ? mediaKeys.length : null;
}

export interface DeletedItemRemovalDeps {
  store: Pick<PapaStore, "listDeletedItemsPastKeep" | "collectDeletedItemMediaKeys" | "removeExpiredDeletedItem">;
  deleteMediaKeys?: (keys: string[]) => Promise<void>;
}

/**
 * Removes for good each brand, product or ad deleted more than 30 days ago: its files, then its records.
 * The records go last for the same reason as for a workspace. Its search entries went when it was deleted.
 * The oldest goes first, so an ad deleted before its brand is gone before the brand takes its records.
 */
export async function removeExpiredDeletedItems(deps: DeletedItemRemovalDeps): Promise<number> {
  let removed = 0;
  for (const { orgId, deletedId } of await deps.store.listDeletedItemsPastKeep()) {
    const mediaKeys = await deps.store.collectDeletedItemMediaKeys(orgId, deletedId);
    await deleteFiles(mediaKeys, deps.deleteMediaKeys);
    if (await deps.store.removeExpiredDeletedItem(orgId, deletedId)) removed += 1;
  }
  return removed;
}
