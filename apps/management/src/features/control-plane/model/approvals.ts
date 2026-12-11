import { z } from "zod";
import { projectHref } from "@/lib/app-navigation";
import { environmentKindSchema } from "./control-plane";
import { featureKeySchema } from "./features";

const base = {
  id: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  summary: z.string(),
  requestedBy: z.string(),
  requestedAt: z.string(),
  requestedByYou: z.boolean(),
  decision: z
    .object({
      status: z.enum(["approved", "rejected", "applied", "cancelled"]),
      by: z.string().nullable(),
      at: z.string(),
      reason: z.string().optional(),
    })
    .optional(),
};

export const DECISION_LABEL: Record<"approved" | "rejected" | "applied" | "cancelled", string> = {
  approved: "Approved",
  applied: "Activated",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

export const approvalItemSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("live_activation"), reason: z.string() }),
  z.object({ ...base, kind: z.literal("feature"), feature: featureKeySchema, title: z.string(),
    change: z.record(z.string(), z.unknown()), reason: z.string(), environmentKind: environmentKindSchema,
    decidedBy: z.literal("platform"), ageHours: z.number().int().nonnegative() }),
  z.object({
    ...base,
    kind: z.literal("api_access"),
    apiId: z.string(),
    apiName: z.string(),
    action: z.string(),
    environmentKind: environmentKindSchema,
    consumerProjectId: z.string(),
    consumerProjectName: z.string(),
    consumerApplicationId: z.string(),
    consumerApplicationName: z.string(),
  }),
]);
export type ApprovalItem = z.infer<typeof approvalItemSchema>;

export function approvalHref(item: ApprovalItem): string {
  if (item.kind === "feature") return projectHref(item.projectId, item.environmentKind);
  return item.kind === "live_activation"
    ? projectHref(item.projectId, "live")
    : projectHref(item.projectId, item.environmentKind, `/apis/${encodeURIComponent(item.apiId)}`);
}

export function awaitingYou(items: ApprovalItem[] | undefined, platform = false): number {
  return (items ?? []).filter((item) => !item.requestedByYou && (item.kind !== "feature" || platform)).length;
}

export const APPROVAL_KIND_LABEL: Record<ApprovalItem["kind"], string> = {
  live_activation: "Live activation",
  api_access: "API access",
  feature: "Feature access",
};
