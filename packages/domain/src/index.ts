import { z } from "zod";

export const OrgRoleSchema = z.enum(["owner", "admin", "member", "client_reviewer"]);
export type OrgRole = z.infer<typeof OrgRoleSchema>;

export const TreatmentSchema = z.enum(["wild", "headline"]);
export type Treatment = z.infer<typeof TreatmentSchema>;

export const ProductionStateSchema = z.enum([
  "validated",
  "reserved",
  "queued",
  "generating",
  "pixel_processing",
  "qa",
  "review_ready",
  "completed",
  "partial",
  "failed",
  "cancelled",
]);
export type ProductionState = z.infer<typeof ProductionStateSchema>;

export const ApprovalStateSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "changes_requested",
]);
export type ApprovalState = z.infer<typeof ApprovalStateSchema>;

export const QaStatusSchema = z.enum(["pending", "pass", "fail"]);
export type QaStatus = z.infer<typeof QaStatusSchema>;

export const AssetStageSchema = z.enum(["draft", "final", "repair"]);
export type AssetStage = z.infer<typeof AssetStageSchema>;

export const AgentScopeModeSchema = z.enum(["owner_equivalent", "restricted"]);
export type AgentScopeMode = z.infer<typeof AgentScopeModeSchema>;

export const ActorSchema = z.object({
  orgId: z.string().uuid(),
  userId: z.string().uuid().optional(),
  agentGrantId: z.string().uuid().optional(),
  role: OrgRoleSchema,
  agentScope: AgentScopeModeSchema.optional(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const OUTPUT_TARGETS = {
  draft: { width: 1024, height: 1280, aspectRatio: "4:5" },
  final: { width: 1536, height: 1920, aspectRatio: "4:5" },
} as const;

export function canPromoteToFinal(params: {
  productionState: ProductionState;
  qaStatus: QaStatus;
  approvalState: ApprovalState;
}): boolean {
  return (
    (params.productionState === "review_ready" || params.productionState === "completed") &&
    params.qaStatus === "pass" &&
    params.approvalState === "approved"
  );
}
