import { createdOrganizationSchema, organizationSchema, organizationSummarySchema } from "../model/organizations";
import { call, callAll, org, send } from "./http";

/** Platform-operator routes: every organization, and creating, renaming and suspending them. */
export const organizationsAdmin = {
  /** Every organization, read page by page (the gateway pages this list). */
  list: () => callAll(organizationSummarySchema, "organizations?limit=200"),
  create: (input: { name: string; slug: string; ownerEmail?: string }) => call(createdOrganizationSchema, "organizations", send("POST", input)),
  rename: (organizationId: string, input: { name: string; slug: string }) => call(organizationSchema, org(organizationId), send("PUT", input)),
  /** Renames an organization, keeping its slug; its owners may do this as well as platform operators. */
  renameName: (organizationId: string, name: string) => call(organizationSchema, org(organizationId), send("PUT", { name })),
  setStatus: (organizationId: string, status: "active" | "suspended") => call(organizationSchema, `${org(organizationId)}/status`, send("PUT", { status })),
};
