import { createdOrganizationSchema, organizationSchema, organizationSummarySchema } from "../model/organizations";
import { call, callAll, org, send } from "./http";

export const organizationsAdmin = {
  list: () => callAll(organizationSummarySchema, "organizations?limit=200"),
  create: (input: { name: string; slug: string; ownerEmail?: string }) => call(createdOrganizationSchema, "organizations", send("POST", input)),
  rename: (organizationId: string, input: { name: string; slug: string }) => call(organizationSchema, org(organizationId), send("PUT", input)),
  renameName: (organizationId: string, name: string) => call(organizationSchema, org(organizationId), send("PUT", { name })),
  setStatus: (organizationId: string, status: "active" | "suspended") => call(organizationSchema, `${org(organizationId)}/status`, send("PUT", { status })),
};
