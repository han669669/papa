export type DemoTab = "studio" | "brands" | "shares" | "settings";

export type DemoAdStatus = "to_review" | "approved" | "final" | "needs_changes" | "rejected";

export type DemoStudioFilter = "all" | DemoAdStatus;

export type DemoTreatment = "wild" | "headline";

export interface DemoQaCheck {
  label: string;
  detail: string;
  passed: boolean;
}

export interface DemoAd {
  id: string;
  brandId: string;
  productId: string;
  title: string;
  briefName: string;
  treatment: DemoTreatment;
  status: DemoAdStatus;
  image480: string;
  image800: string;
  imageAlt: string;
  headline?: string;
  subline?: string;
  dimensions: string;
  apcaScore: number;
  qaPassed: boolean;
  qaChecks: DemoQaCheck[];
  factIds: string[];
  version: number;
  changeNote?: string;
  changeTags?: string[];
  createdAtLabel: string;
}

export interface DemoProduct {
  id: string;
  brandId: string;
  name: string;
  category: string;
  packSize: string;
}

export interface DemoFact {
  id: string;
  brandId: string;
  claim: string;
  sourceUrl: string;
  verified: boolean;
}

export interface DemoPhoto {
  id: string;
  brandId: string;
  productId: string;
  label: string;
  image480: string;
  image800: string;
  dimensions: string;
}

export interface DemoBrandRules {
  voice: string;
  doNotClaim: string[];
  skipLogoOverlay: boolean;
}

export interface DemoBrand {
  id: string;
  name: string;
  slug: string;
  niche: string;
  tagline: string;
  rules: DemoBrandRules;
}

export interface DemoShareLink {
  id: string;
  brandId: string;
  title: string;
  slug: string;
  active: boolean;
  adCount: number;
  createdAtLabel: string;
}

export interface DemoExport {
  id: string;
  brandId: string;
  title: string;
  fileCount: number;
  sizeLabel: string;
  createdAtLabel: string;
}

export interface DemoActivity {
  id: string;
  brandId: string;
  actor: string;
  summary: string;
  at: string;
}

export interface DemoMember {
  id: string;
  name: string;
  email: string;
  role: "Owner" | "Admin" | "Member";
}

export interface DemoState {
  activeBrandId: string;
  activeTab: DemoTab;
  studioFilter: DemoStudioFilter;
  brands: DemoBrand[];
  products: DemoProduct[];
  facts: DemoFact[];
  photos: DemoPhoto[];
  ads: DemoAd[];
  shares: DemoShareLink[];
  exports: DemoExport[];
  activities: DemoActivity[];
  members: DemoMember[];
  edited: boolean;
  nextSeq: number;
}
