import { z } from "zod";
import type { EnvironmentKind } from "../model/control-plane";
import { projectRoleAssignmentSchema, type ProjectRoleInput } from "../model/project-roles";
import { call, env, project, send } from "./http";

export const testRecipientSchema = z.object({
  recipient: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
});
export type TestRecipient = z.infer<typeof testRecipientSchema>;

export const projectSettings = {
  roles: (organizationId: string, projectId: string) => call(z.array(projectRoleAssignmentSchema), `${project(organizationId, projectId)}/roles`),
  setRole: (organizationId: string, projectId: string, input: ProjectRoleInput) =>
    call(projectRoleAssignmentSchema, `${project(organizationId, projectId)}/roles`, send("PUT", input)),
  removeRole: (organizationId: string, projectId: string, assignmentId: string) =>
    call(z.unknown(), `${project(organizationId, projectId)}/roles/${encodeURIComponent(assignmentId)}`, send("DELETE")),

  setEnvironmentStatus: (organizationId: string, projectId: string, kind: EnvironmentKind, status: "active" | "suspended") =>
    call(z.unknown(), `${env(organizationId, projectId, kind)}/status`, send("PUT", { status })),

  testRecipients: (organizationId: string, projectId: string) =>
    call(z.array(testRecipientSchema), `${project(organizationId, projectId)}/test-recipients`),
  addTestRecipient: (organizationId: string, projectId: string, recipient: string) =>
    call(testRecipientSchema, `${project(organizationId, projectId)}/test-recipients`, send("POST", { recipient })),
  removeTestRecipient: (organizationId: string, projectId: string, recipient: string) =>
    call(z.unknown(), `${project(organizationId, projectId)}/test-recipients/${encodeURIComponent(recipient)}`, send("DELETE")),
};
