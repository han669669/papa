/** The three steps of a workspace that has made no ad yet: a fal.ai key, a brand, the first drafts. */
export type FirstStep = { id: "key" | "brand" | "drafts"; label: string; done: boolean };

/**
 * Answers the steps, or null once the workspace has an ad: the steps are for the start only.
 * `hasKey` is null for a person who cannot read keys (a Member); the key is then not their step.
 */
export function firstSteps(state: { hasKey: boolean | null; brands: number; ads: number }): FirstStep[] | null {
  if (state.ads > 0) return null;
  return [
    ...(state.hasKey === null ? [] : [{ id: "key" as const, label: "Add your fal.ai key", done: state.hasKey }]),
    { id: "brand", label: "Add a brand", done: state.brands > 0 },
    { id: "drafts", label: "Make your first drafts", done: false },
  ];
}
