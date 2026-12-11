import { z } from "zod";
import { approvalItemSchema } from "../model/approvals";
import { call, org } from "./http";

export type ApprovalsState = "pending" | "decided";

const query = (state: ApprovalsState) => (state === "decided" ? "?state=decided" : "");

export const approvals = {
  all: (state: ApprovalsState = "pending") => call(z.array(approvalItemSchema), `approvals${query(state)}`),
  forOrganization: (organizationId: string, state: ApprovalsState = "pending") =>
    call(z.array(approvalItemSchema), `${org(organizationId)}/approvals${query(state)}`),
};
