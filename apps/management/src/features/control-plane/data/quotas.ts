import { z } from "zod";
import { quotaPolicySchema, type QuotaPolicyBody, type SharedQuotaPolicyBody } from "../model/quotas";
import type { QuotaPolicyChange } from "../model/quota-edit";
import { call, org, project, send } from "./http";

export const quotas = {
  projectPolicies: (organizationId: string, projectId: string) => call(z.array(quotaPolicySchema), `${project(organizationId, projectId)}/quota-policies`),
  createProjectPolicy: (organizationId: string, projectId: string, body: QuotaPolicyBody) =>
    call(quotaPolicySchema, `${project(organizationId, projectId)}/quota-policies`, send("POST", body)),
  organizationPolicies: (organizationId: string) => call(z.array(quotaPolicySchema), `${org(organizationId)}/quota-policies`),
  createSharedPolicy: (organizationId: string, body: SharedQuotaPolicyBody) =>
    call(quotaPolicySchema, `${org(organizationId)}/quota-policies`, send("POST", body)),
  setStatus: (organizationId: string, policyId: string, status: "active" | "disabled") =>
    call(quotaPolicySchema, `${org(organizationId)}/quota-policies/${encodeURIComponent(policyId)}/status`, send("PUT", { status })),
  update: (organizationId: string, policyId: string, change: QuotaPolicyChange) =>
    call(quotaPolicySchema, `${org(organizationId)}/quota-policies/${encodeURIComponent(policyId)}`, send("PUT", change)),
  remove: (organizationId: string, policyId: string) =>
    call(z.object({ id: z.string(), deleted: z.literal(true) }), `${org(organizationId)}/quota-policies/${encodeURIComponent(policyId)}`, send("DELETE")),
};
