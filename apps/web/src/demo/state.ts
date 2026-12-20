import { createInitialDemoState, makeQaChecks } from "./seed.js";
import type {
  DemoActivity,
  DemoAd,
  DemoAdStatus,
  DemoState,
  DemoStudioFilter,
  DemoTab,
  DemoTreatment,
} from "./types.js";

export type DemoAction =
  | { type: "SELECT_BRAND"; brandId: string }
  | { type: "SELECT_TAB"; tab: DemoTab }
  | { type: "SELECT_FILTER"; filter: DemoStudioFilter }
  | { type: "APPROVE_AD"; adId: string; actor?: string }
  | { type: "REQUEST_CHANGES"; adId: string; tags: string[]; note: string; actor?: string }
  | { type: "REJECT_AD"; adId: string }
  | { type: "PROMOTE_TO_FINAL"; adId: string }
  | { type: "REFINE_AD"; adId: string }
  | { type: "TOGGLE_QA_FAILURE"; adId: string }
  | {
      type: "CREATE_BRIEF";
      briefName: string;
      productId: string;
      treatment: DemoTreatment;
      count: 2 | 4;
      factId?: string;
    }
  | { type: "ADD_PRODUCT"; name: string; category: string; packSize: string }
  | { type: "ADD_FACT"; claim: string; sourceUrl: string }
  | { type: "CREATE_SHARE_LINK"; title: string }
  | { type: "TOGGLE_SHARE_LINK"; shareId: string }
  | { type: "CREATE_EXPORT" }
  | { type: "RESET_DEMO" };

export function isValidHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && Boolean(u.hostname);
  } catch {
    return false;
  }
}

export function getBrandAds(state: DemoState, brandId = state.activeBrandId): DemoAd[] {
  return state.ads.filter((ad) => ad.brandId === brandId);
}

export function filterAds(ads: DemoAd[], filter: DemoStudioFilter): DemoAd[] {
  if (filter === "all") return ads;
  return ads.filter((ad) => ad.status === filter);
}

export function countAdsByFilter(ads: DemoAd[]): Record<DemoStudioFilter, number> {
  const counts: Record<DemoStudioFilter, number> = {
    all: ads.length,
    to_review: 0,
    approved: 0,
    final: 0,
    needs_changes: 0,
    rejected: 0,
  };
  for (const ad of ads) {
    counts[ad.status] += 1;
  }
  return counts;
}

export function statusLabel(status: DemoAdStatus): string {
  switch (status) {
    case "to_review":
      return "To review";
    case "approved":
      return "Approved";
    case "final":
      return "Final";
    case "needs_changes":
      return "Changes";
    case "rejected":
      return "Rejected";
  }
}

export function treatmentLabel(treatment: DemoTreatment): string {
  return treatment === "wild" ? "Image only" : "Image with headline";
}

function prependActivity(state: DemoState, actor: string, summary: string, brandId = state.activeBrandId): DemoActivity[] {
  const entry: DemoActivity = {
    id: `act-${state.nextSeq}`,
    brandId,
    actor,
    summary,
    at: "Just now",
  };
  return [entry, ...state.activities];
}

export function demoReducer(state: DemoState, action: DemoAction): DemoState {
  switch (action.type) {
    case "SELECT_BRAND": {
      if (!state.brands.some((b) => b.id === action.brandId)) return state;
      return {
        ...state,
        activeBrandId: action.brandId,
        studioFilter: "all",
      };
    }

    case "SELECT_TAB":
      return { ...state, activeTab: action.tab };

    case "SELECT_FILTER":
      return { ...state, studioFilter: action.filter };

    case "APPROVE_AD": {
      const target = state.ads.find((a) => a.id === action.adId);
      if (!target) return state;
      const actor = action.actor ?? "You";
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        ads: state.ads.map((ad) =>
          ad.id === action.adId
            ? { ...ad, status: "approved", changeNote: undefined, changeTags: undefined }
            : ad,
        ),
        activities: prependActivity(state, actor, `Approved ${target.title}`, target.brandId),
      };
    }

    case "REQUEST_CHANGES": {
      const target = state.ads.find((a) => a.id === action.adId);
      if (!target) return state;
      const actor = action.actor ?? "You";
      const note = action.note.trim();
      const tags = action.tags.filter(Boolean);
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        ads: state.ads.map((ad) =>
          ad.id === action.adId
            ? {
                ...ad,
                status: "needs_changes",
                changeTags: tags.length > 0 ? tags : undefined,
                changeNote: note || undefined,
              }
            : ad,
        ),
        activities: prependActivity(state, actor, `Asked for changes on ${target.title}`, target.brandId),
      };
    }

    case "REJECT_AD": {
      const target = state.ads.find((a) => a.id === action.adId);
      if (!target) return state;
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        ads: state.ads.map((ad) => (ad.id === action.adId ? { ...ad, status: "rejected" } : ad)),
        activities: prependActivity(state, "You", `Rejected ${target.title}`, target.brandId),
      };
    }

    case "PROMOTE_TO_FINAL": {
      const target = state.ads.find((a) => a.id === action.adId);
      // Papa. blocks promotion to final when QA checks fail or draft is not approved.
      if (!target || !target.qaPassed || target.status !== "approved") return state;
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        ads: state.ads.map((ad) => (ad.id === action.adId ? { ...ad, status: "final" } : ad)),
        activities: prependActivity(state, "You", `Promoted ${target.title} to final`, target.brandId),
      };
    }

    case "REFINE_AD": {
      const target = state.ads.find((a) => a.id === action.adId);
      if (!target) return state;
      const nextVersion = target.version + 1;
      const refinedScore = Math.min(92, Math.max(78, target.apcaScore + 2));
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        ads: state.ads.map((ad) =>
          ad.id === action.adId
            ? {
                ...ad,
                version: nextVersion,
                status: "to_review",
                qaPassed: true,
                apcaScore: refinedScore,
                qaChecks: makeQaChecks(refinedScore, true),
                changeNote: undefined,
                changeTags: undefined,
                createdAtLabel: "Just now",
              }
            : ad,
        ),
        activities: prependActivity(state, "You", `Refined ${target.title} to v${nextVersion}`, target.brandId),
      };
    }

    case "TOGGLE_QA_FAILURE": {
      const target = state.ads.find((a) => a.id === action.adId);
      if (!target) return state;
      const nextPassed = !target.qaPassed;
      return {
        ...state,
        edited: true,
        ads: state.ads.map((ad) =>
          ad.id === action.adId
            ? {
                ...ad,
                qaPassed: nextPassed,
                qaChecks: makeQaChecks(ad.apcaScore, nextPassed),
              }
            : ad,
        ),
      };
    }

    case "CREATE_BRIEF": {
      const briefName = action.briefName.trim();
      if (!briefName) return state;
      const product = state.products.find((p) => p.id === action.productId && p.brandId === state.activeBrandId);
      if (!product) return state;
      const brandPhotos = state.photos.filter((p) => p.brandId === state.activeBrandId);
      const matchingPhoto =
        brandPhotos.find((p) => p.productId === product.id) ?? brandPhotos[0];
      const image480 = matchingPhoto?.image480 ?? "/samples/coldbrew-480.webp";
      const image800 = matchingPhoto?.image800 ?? "/samples/coldbrew-800.webp";
      const fact = action.factId
        ? state.facts.find((f) => f.id === action.factId && f.brandId === state.activeBrandId)
        : undefined;

      const angles = ["Hero frame", "Close-up", "Tabletop", "Clean crop"];
      const created: DemoAd[] = Array.from({ length: action.count }, (_, idx) => {
        const score = 78 + ((idx * 3) % 9);
        return {
          id: `ad-demo-${state.nextSeq + idx}`,
          brandId: state.activeBrandId,
          productId: product.id,
          title: `${briefName} · ${angles[idx % angles.length]}`,
          briefName,
          treatment: action.treatment,
          status: "to_review",
          image480,
          image800,
          imageAlt: `${product.name} static ad draft for ${briefName}`,
          headline: action.treatment === "headline" ? `${briefName}. Made for ${product.name}.` : undefined,
          subline:
            action.treatment === "headline"
              ? (fact?.claim ?? `${product.packSize} · ${product.category}`)
              : undefined,
          dimensions: "1817 x 2272",
          apcaScore: score,
          qaPassed: true,
          qaChecks: makeQaChecks(score, true),
          factIds: fact ? [fact.id] : [],
          version: 1,
          createdAtLabel: "Just now",
        };
      });

      return {
        ...state,
        edited: true,
        activeTab: "studio",
        studioFilter: "all",
        nextSeq: state.nextSeq + action.count + 1,
        ads: [...created, ...state.ads],
        activities: prependActivity(
          state,
          "You",
          `Created ${action.count} drafts for ${briefName}`,
        ),
      };
    }

    case "ADD_PRODUCT": {
      const name = action.name.trim();
      const category = action.category.trim() || "Packaged product";
      const packSize = action.packSize.trim() || "Standard pack";
      if (!name) return state;
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        products: [
          ...state.products,
          {
            id: `prod-demo-${state.nextSeq}`,
            brandId: state.activeBrandId,
            name,
            category,
            packSize,
          },
        ],
        activities: prependActivity(state, "You", `Added product ${name}`),
      };
    }

    case "ADD_FACT": {
      const claim = action.claim.trim();
      const sourceUrl = action.sourceUrl.trim();
      if (!claim || !isValidHttpsUrl(sourceUrl)) return state;
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        facts: [
          {
            id: `fact-demo-${state.nextSeq}`,
            brandId: state.activeBrandId,
            claim,
            sourceUrl,
            verified: true,
          },
          ...state.facts,
        ],
        activities: prependActivity(state, "You", "Added sourced brand fact"),
      };
    }

    case "CREATE_SHARE_LINK": {
      const title = action.title.trim();
      if (!title) return state;
      const slugBase = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 28) || "review";
      const reviewableCount = state.ads.filter(
        (ad) => ad.brandId === state.activeBrandId && ad.status !== "rejected",
      ).length;
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        shares: [
          {
            id: `share-demo-${state.nextSeq}`,
            brandId: state.activeBrandId,
            title,
            slug: `${slugBase}-${state.nextSeq}`,
            active: true,
            adCount: Math.max(1, reviewableCount),
            createdAtLabel: "Just now",
          },
          ...state.shares,
        ],
        activities: prependActivity(state, "You", `Created review link "${title}"`),
      };
    }

    case "TOGGLE_SHARE_LINK": {
      const target = state.shares.find((s) => s.id === action.shareId);
      if (!target) return state;
      const nextActive = !target.active;
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        shares: state.shares.map((s) =>
          s.id === action.shareId ? { ...s, active: nextActive } : s,
        ),
        activities: prependActivity(
          state,
          "You",
          `${nextActive ? "Turned on" : "Turned off"} link "${target.title}"`,
          target.brandId,
        ),
      };
    }

    case "CREATE_EXPORT": {
      const brand = state.brands.find((b) => b.id === state.activeBrandId);
      const readyCount = state.ads.filter(
        (ad) =>
          ad.brandId === state.activeBrandId &&
          (ad.status === "final" || ad.status === "approved"),
      ).length;
      const count = Math.max(1, readyCount);
      return {
        ...state,
        edited: true,
        nextSeq: state.nextSeq + 1,
        exports: [
          {
            id: `exp-demo-${state.nextSeq}`,
            brandId: state.activeBrandId,
            title: `${brand?.name ?? "Brand"} · Export #${state.nextSeq}`,
            fileCount: count,
            sizeLabel: `${(count * 4.6).toFixed(1)} MB ZIP`,
            createdAtLabel: "Just now",
          },
          ...state.exports,
        ],
        activities: prependActivity(state, "You", `Prepared ZIP export (${count} files)`),
      };
    }

    case "RESET_DEMO":
      return createInitialDemoState();
  }
}
