import type { OrgBillingRecord, PapaStore } from "./store/repository.js";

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
 * Removes for good each workspace closed for more than 30 days: its plan ends, then its files, its search
 * entries, then its records (with the plan checked once more in that step). The records go last: they name the files, so a fault before them leaves the workspace on the
 * list and the next day does all of it again. After its 30 days a workspace cannot be restored, so no
 * Owner can open one whose files are gone. A fault stops the run with an error, so the function's alarm tells us.
 */
export async function removeExpiredOrgs(deps: OrgRemovalDeps): Promise<number> {
  let removed = 0;
  for (const orgId of await deps.store.listOrgsPastKeep()) {
    const endPlan = deps.endPlan;
    const plan = endPlan ? ({ billing }: { billing: OrgBillingRecord | null }) => endPlan(orgId, billing) : undefined;
    // First, so a fault at Stripe, or with the files or the search after it, leaves no plan that charges: no plan outlives its workspace.
    if (plan && !(await deps.store.endExpiredOrgPlan(orgId, plan))) continue;
    const mediaKeys = deps.deleteMediaKeys ? await deps.store.collectOrgMediaKeys(orgId) : [];
    if (mediaKeys.length > 0) await deps.deleteMediaKeys!(mediaKeys);
    await deps.purgeSearch?.(orgId);
    // Again in the same step as the records go: a plan that came in the meantime ends too. A fault at Stripe keeps the records for the next day.
    if (await deps.store.removeExpiredOrg(orgId, plan)) removed += 1;
  }
  return removed;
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
    const mediaKeys = deps.deleteMediaKeys ? await deps.store.collectDeletedItemMediaKeys(orgId, deletedId) : [];
    if (mediaKeys.length > 0) await deps.deleteMediaKeys!(mediaKeys);
    if (await deps.store.removeExpiredDeletedItem(orgId, deletedId)) removed += 1;
  }
  return removed;
}
