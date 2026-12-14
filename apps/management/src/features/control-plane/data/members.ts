import type { ProjectRole } from "../model/access";
import { z } from "zod";
import { memberChangeSchema } from "../model/organizations";
import { call, org, send } from "./http";

export const members = {
  set: (organizationId: string, email: string, role: string, projects?: { projectId: string; role: ProjectRole }[]) =>
    call(memberChangeSchema, `${org(organizationId)}/members/${encodeURIComponent(email)}`, send("PUT", { role, ...(projects?.length ? { projects } : {}) })),
  resendInvite: (organizationId: string, email: string) =>
    call(memberChangeSchema, `${org(organizationId)}/members/${encodeURIComponent(email)}/invite`, send("POST")),
  setStatus: (organizationId: string, email: string, status: "active" | "suspended") =>
    call(z.unknown(), `${org(organizationId)}/members/${encodeURIComponent(email)}/status`, send("PUT", { status })),
};
