import type { PapaStore } from "./store/repository.js";

export interface OrgRemovalDeps {
  store: Pick<PapaStore, "listOrgsPastKeep" | "collectOrgMediaKeys" | "removeExpiredOrg">;
  deleteMediaKeys?: (keys: string[]) => Promise<void>;
  purgeSearch?: (orgId: string) => Promise<void>;
}

/** The daily schedule sends this event to the API function. A web request cannot have this shape. */
export function isRemovalEvent(event: unknown): boolean {
  const e = event as { removeClosedOrgs?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.removeClosedOrgs === true && e.requestContext === undefined);
}

/**
 * Removes for good each workspace closed for more than 30 days: its files, its search entries, then its
 * records. The records go last: they name the files, so a fault before them leaves the workspace on the
 * list and the next day does all of it again. After its 30 days a workspace cannot be restored, so no
 * Owner can open one whose files are gone. A fault stops the run with an error, so the function's alarm tells us.
 */
export async function removeExpiredOrgs(deps: OrgRemovalDeps): Promise<number> {
  let removed = 0;
  for (const orgId of await deps.store.listOrgsPastKeep()) {
    const mediaKeys = deps.deleteMediaKeys ? await deps.store.collectOrgMediaKeys(orgId) : [];
    if (mediaKeys.length > 0) await deps.deleteMediaKeys!(mediaKeys);
    await deps.purgeSearch?.(orgId);
    if (await deps.store.removeExpiredOrg(orgId)) removed += 1;
  }
  return removed;
}
